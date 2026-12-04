import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Bindings, Customer, Investment, InvestmentCategory, BusinessBorrow, BusinessBorrowStatus, Order, StaffMember, CompletionStatus, StaffPayment, StaffPaymentStatus, StaffBorrow, StaffBorrowStatus, AutoRide, AutoDieselEntry, AutoDriverPayout, AutoDriverBorrow, AutoDriver } from "./types";
import { nextOrderId, nextRideId, uniqueSlug } from "./ids";
import {
  cleanDate,
  cleanMode,
  cleanNote,
  cleanReason,
  coerceStatus,
  money,
  settleIfCovered,
  sumPayments,
  toAmount,
  withServerOwnedPayFields,
} from "./staffPay";
import * as db from "./db";

export type Role = "owner" | "staff" | "driver";

/**
 * No more signed tokens. The login endpoint just checks phone+PIN and hands
 * back a `user` object; the frontend keeps that in localStorage and resends
 * the role/staffId as plain headers on every request. This is intentionally
 * NOT cryptographically secure (anyone could set these headers by hand) —
 * that trade-off was a deliberate choice to drop the bearer-token machinery
 * that kept causing 401s. The role checks below (owner-only delete, etc.)
 * are business-logic conveniences for the normal app UI, not a security
 * boundary.
 */
interface CallerInfo {
  role: Role;
  staffId?: string;
  driverId?: string;
  userName?: string;
}

const app = new Hono<{ Bindings: Bindings; Variables: { auth: CallerInfo } }>();

const DEFAULT_OWNER_PHONE = "9704452180";
const DEFAULT_OWNER_PIN = "1982";

app.use("*", async (c, next) => {
  const allowed = (c.env.ALLOWED_ORIGINS ?? "*").split(",").map((s) => s.trim());
  const corsMiddleware = cors({
    origin: allowed.includes("*") ? "*" : allowed,
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-User-Role", "X-User-Staff-Id", "X-User-Driver-Id", "X-User-Name"],
  });
  return corsMiddleware(c, next);
});

app.get("/", (c) => c.json({ ok: true, service: "anjaneya-backend" }));

// ---------------- auth ----------------
// Login just validates credentials and returns who you are. No token, no
// session — the frontend remembers `user` itself and resends it via headers.
// Owner credentials are fixed (env-overridable); staff credentials are
// looked up by phone in the `staff` table.

app.post("/api/auth/login", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { phone?: string; pin?: string };
  const phone = (body.phone || "").toString().trim();
  const pin = (body.pin || "").toString().trim();

  if (!phone || !pin) {
    return c.json({ error: "Phone number and PIN are required." }, 400);
  }

  // Role is no longer something the caller declares — it's determined by
  // whose phone number this is. This removes an entire class of "picked the
  // wrong tab" login failures: whoever's phone matches gets signed in as
  // the right role automatically, with no ambiguity.
  const ownerPhone = c.env.OWNER_PHONE || DEFAULT_OWNER_PHONE;
  const ownerPin = c.env.OWNER_PIN || DEFAULT_OWNER_PIN;
  if (phone === ownerPhone) {
    if (pin !== ownerPin) {
      return c.json({ error: "Invalid phone number or PIN." }, 401);
    }
    return c.json({ user: { role: "owner", phone: ownerPhone, name: "Owner" } });
  }

  const staff = await db.getStaffByPhone(c.env.DB, phone);
  if (staff && staff.pin && staff.pin === pin) {
    return c.json({ user: { role: "staff", phone: staff.phone, name: staff.name, staffId: staff.id } });
  }

  const driver = await db.getDriverByPhone(c.env.DB, phone);
  if (driver && driver.pin && driver.pin === pin) {
    return c.json({ user: { role: "driver", phone: driver.phone, name: driver.name, driverId: driver.id } });
  }

  return c.json({ error: "Invalid phone number or PIN." }, 401);
});

// Every other /api/* route reads the caller's role/staffId off plain headers
// (sent by lib/api.ts on every request). No header present -> treated as
// "owner" so direct API testing (curl, Postman) still sees full data by
// default, matching the old no-auth behavior of this API.
app.use("/api/*", async (c, next) => {
  const headerRole = c.req.header("X-User-Role");
  const role: Role = headerRole === "staff" ? "staff" : headerRole === "driver" ? "driver" : "owner";
  const staffId = c.req.header("X-User-Staff-Id") || undefined;
  const driverId = c.req.header("X-User-Driver-Id") || undefined;
  const userName = c.req.header("X-User-Name") || undefined;
  c.set("auth", { role, staffId, driverId, userName });
  return next();
});

/** Strip financial fields from an order before sending it to a staff user. */
function redactInvoiceForStaff(order: Order): Order {
  const { invoice, ...rest } = order;
  void invoice;
  return { ...rest, invoice: { totalAmount: "", advancePaid: "", dueAmount: "", paymentType: "" } } as Order;
}

/** Recomputes the overall order status from the two completion flags, when present. */
function computeOverallStatus(order: Order): Order["status"] {
  const orderDone = order.orderCompletionStatus === "completed";
  const paymentDone = order.paymentCompletionStatus === "completed";
  if (orderDone && paymentDone) return "completed";
  if (order.orderCompletionStatus || order.paymentCompletionStatus || order.status === "confirmed") {
    return order.status === "completed" ? "confirmed" : order.status || "confirmed";
  }
  return order.status || "pending";
}

// ---------------- orders ----------------

app.get("/api/orders", async (c) => {
  const auth = c.get("auth");
  const orders = await db.listOrders(c.env.DB);
  return c.json(auth.role === "staff" ? orders.map(redactInvoiceForStaff) : orders);
});

app.post("/api/orders", async (c) => {
  const auth = c.get("auth");
  const body = (await c.req.json().catch(() => ({}))) as Partial<Order>;

  // Previously rejected with 400 if customer.name was missing. Now the order
  // still saves — customer name (and every other section) is optional at
  // save time and can be filled in later via PUT. `ensureCustomerFromOrder`
  // already no-ops on an empty name, so this doesn't create a blank customer.
  const customerBody = body.customer ?? {};

  const maxSeq = await db.maxOrderSeq(c.env.DB);
  const { id, seq } = nextOrderId(maxSeq);

  const orderCompletionStatus: CompletionStatus = body.orderCompletionStatus === "completed" ? "completed" : "pending";
  const paymentCompletionStatus: CompletionStatus = body.paymentCompletionStatus === "completed" ? "completed" : "pending";

  const order: Order = {
    id,
    customer: {
      name: customerBody.name ?? "",
      phone: customerBody.phone ?? "",
      type: customerBody.type ?? "new",
      address: customerBody.address ?? "",
      locationName: customerBody.locationName ?? "",
      location: customerBody.location ?? null,
      referredBy: typeof customerBody.referredBy === "string" ? customerBody.referredBy.trim() : "",
      referredPhone: typeof customerBody.referredPhone === "string" ? customerBody.referredPhone.trim() : "",
    },
    serviceType: body.serviceType ?? "tenthouse",
    program: body.program ?? { type: "", name: "", imageUrl: "" },
    eventDate: body.eventDate ?? null,
    eventTime: body.eventTime ?? null,
    orderCompletionStatus,
    paymentCompletionStatus,
    status: "pending",
    createdAt: new Date().toISOString().slice(0, 10),
    tenthouse: body.tenthouse ?? null,
    decoration: body.decoration ?? null,
    // Staff can assign people to a job but can never set/charge an amount for
    // them — that's owner-only, enforced server-side (not just hidden in the
    // UI) so a direct API call can't sneak an amount in either.
    // Payment status + advances are server-owned: a new assignment always starts "due" with no payments.
    staffAssigned: withServerOwnedPayFields(
      (body.staffAssigned ?? []).map((a) => ({
        ...a,
        amount: auth.role === "staff" ? "" : a.amount,
      })),
      undefined
    ),
    invoice: body.invoice ?? { totalAmount: "", advancePaid: "", paymentType: "" },
    notes: body.notes ?? "",
  } as Order;
  order.status = computeOverallStatus(order);

  await db.insertOrder(c.env.DB, order, seq);
  await db.syncStaffAssignmentsForOrder(c.env.DB, order);
  // Requirement: when an order is placed, auto-add the name/phone to Customers too.
  // Safe to call even with an empty name — it just no-ops in that case.
  await db.ensureCustomerFromOrder(c.env.DB, order.customer);

  return c.json(order, 201);
});

app.get("/api/orders/:id", async (c) => {
  const auth = c.get("auth");
  const order = await db.getOrder(c.env.DB, c.req.param("id"));
  if (!order) return c.json({ error: "Not found." }, 404);
  return c.json(auth.role === "staff" ? redactInvoiceForStaff(order) : order);
});

app.put("/api/orders/:id", async (c) => {
  const auth = c.get("auth");
  const body = (await c.req.json().catch(() => ({}))) as Partial<Order>;

  const existing = await db.getOrder(c.env.DB, c.req.param("id"));
  if (!existing) return c.json({ error: "Not found." }, 404);

  // Staff cannot see or change invoice/amount data, or the payment-completion
  // flag — enforced here as well as in the UI. Staff also cannot change who's
  // assigned to an order once it exists (add, remove, or re-charge) — only
  // the owner can edit staffAssigned on an update; whatever a staff caller
  // sends for it is dropped and the existing list is kept as-is.
  if (auth.role === "staff") {
    delete (body as Partial<Order>).invoice;
    delete (body as Partial<Order>).paymentCompletionStatus;
    delete (body as Partial<Order>).staffAssigned;
  }

  // Tidy the "referred by" text if the customer block was sent.
  if (body.customer && typeof body.customer.referredBy === "string") {
    body.customer = { ...body.customer, referredBy: body.customer.referredBy.trim() };
  }
  // Owner edited the staff list: keep the stored paid/due status + advances for people who are still on it.
  if (Array.isArray(body.staffAssigned)) {
    body.staffAssigned = withServerOwnedPayFields(body.staffAssigned, existing.staffAssigned);
  }

  const merged: Order = { ...existing, ...body, id: existing.id };
  merged.status = computeOverallStatus(merged);

  const order = await db.updateOrder(c.env.DB, c.req.param("id"), merged);
  if (!order) return c.json({ error: "Not found." }, 404);
  await db.syncStaffAssignmentsForOrder(c.env.DB, order);
  await db.ensureCustomerFromOrder(c.env.DB, order.customer);

  return c.json(auth.role === "staff" ? redactInvoiceForStaff(order) : order);
});

app.delete("/api/orders/:id", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can delete orders." }, 403);
  const id = c.req.param("id");
  const ok = await db.deleteOrder(c.env.DB, id);
  if (!ok) return c.json({ error: "Not found." }, 404);
  await db.removeOrderFromAllStaffAssignments(c.env.DB, id);
  return c.json({ success: true });
});

// ---------------- customers ----------------

app.get("/api/customers", async (c) => {
  const customers = await db.listCustomers(c.env.DB);
  return c.json(customers);
});

app.post("/api/customers", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Partial<Customer>;
  if (!body.name?.toString().trim()) {
    return c.json({ error: "Name is required." }, 400);
  }
  const existingIds = await db.listCustomerIds(c.env.DB);
  const id = uniqueSlug(body.name, existingIds);
  const customer: Customer = {
    id,
    name: body.name,
    phone: body.phone ?? "",
    type: body.type ?? "new",
    address: body.address ?? "",
    location: body.location ?? null,
    referredBy: typeof body.referredBy === "string" ? body.referredBy.trim() : "",
  } as Customer;
  await db.insertCustomer(c.env.DB, customer);
  return c.json(customer, 201);
});

/**
 * Owner-only: delete a customer.
 *
 * Steps the endpoint enforces (the UI mirrors them):
 *  1. Staff callers are rejected outright (403).
 *  2. Unknown id -> 404.
 *  3. If the customer still has orders and the caller did NOT pass
 *     `?withOrders=true`, nothing is deleted — 409 comes back with the order
 *     count so the UI can ask "also delete their N orders?".
 *  4. With `?withOrders=true`, every order of theirs is deleted first and
 *     stripped from staff assignments, then the customer row goes.
 *
 * Step 3 matters because orders auto-create customers
 * (`ensureCustomerFromOrder`), so deleting a customer while leaving their
 * orders would just bring them back on the next order save.
 */
app.delete("/api/customers/:id", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") {
    return c.json({ error: "Only the owner can delete customers." }, 403);
  }

  const id = c.req.param("id");
  const customer = await db.getCustomer(c.env.DB, id);
  if (!customer) return c.json({ error: "Not found." }, 404);

  const withOrdersParam = (c.req.query("withOrders") || "").toLowerCase();
  const withOrders = withOrdersParam === "true" || withOrdersParam === "1" || withOrdersParam === "yes";

  const orders = await db.listOrdersForCustomer(c.env.DB, customer);
  if (orders.length > 0 && !withOrders) {
    return c.json(
      {
        error: `This customer has ${orders.length} order${orders.length === 1 ? "" : "s"}. Delete the orders too, or keep the customer.`,
        orderCount: orders.length,
        requiresWithOrders: true,
      },
      409
    );
  }

  let deletedOrders = 0;
  if (withOrders && orders.length > 0) {
    deletedOrders = await db.deleteOrdersForCustomer(c.env.DB, customer);
  }

  const ok = await db.deleteCustomer(c.env.DB, id);
  if (!ok) return c.json({ error: "Not found." }, 404);

  return c.json({ success: true, deletedOrders });
});

app.get("/api/customers/:id/orders", async (c) => {
  const auth = c.get("auth");
  const customer = await db.getCustomer(c.env.DB, c.req.param("id"));
  if (!customer) return c.json({ error: "Not found." }, 404);
  const orders = await db.listOrdersForCustomer(c.env.DB, customer);
  return c.json(auth.role === "staff" ? orders.map(redactInvoiceForStaff) : orders);
});

// ---------------- investments ----------------
// Owner-only in both directions: this is business spending data, not
// something staff logins need to see or edit (mirrors the Invoices page).

const INVESTMENT_CATEGORIES: InvestmentCategory[] = [
  "decoration",
  "tenthouse",
  "lighting",
  "dj",
  "food",
  "flowers",
  "others",
];

function cleanInvestmentCategory(v: unknown): InvestmentCategory {
  return INVESTMENT_CATEGORIES.includes(v as InvestmentCategory) ? (v as InvestmentCategory) : "others";
}

app.get("/api/investments", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can view investments." }, 403);
  const investments = await db.listInvestments(c.env.DB);
  return c.json(investments);
});

app.post("/api/investments", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can add investments." }, 403);

  const body = (await c.req.json().catch(() => ({}))) as Partial<Investment>;
  if (!body.name?.toString().trim()) {
    return c.json({ error: "Name is required." }, 400);
  }
  if (!body.amount?.toString().trim() || Number.isNaN(parseFloat(String(body.amount)))) {
    return c.json({ error: "A valid amount is required." }, 400);
  }

  const investment: Investment = {
    id: crypto.randomUUID(),
    name: body.name.toString().trim(),
    category: cleanInvestmentCategory(body.category),
    amount: String(body.amount).trim(),
    date: body.date?.toString().trim() || new Date().toISOString().slice(0, 10),
    createdAt: new Date().toISOString(),
  };
  await db.insertInvestment(c.env.DB, investment);
  return c.json(investment, 201);
});

app.put("/api/investments/:id", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can edit investments." }, 403);

  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as Partial<Investment>;
  const patch: Partial<Investment> = {};
  if (typeof body.name === "string") patch.name = body.name.trim();
  if (body.category !== undefined) patch.category = cleanInvestmentCategory(body.category);
  if (typeof body.amount === "string" || typeof body.amount === "number") patch.amount = String(body.amount).trim();
  if (typeof body.date === "string") patch.date = body.date.trim();

  const updated = await db.updateInvestment(c.env.DB, id, patch);
  if (!updated) return c.json({ error: "Not found." }, 404);
  return c.json(updated);
});

app.delete("/api/investments/:id", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can delete investments." }, 403);

  const ok = await db.deleteInvestment(c.env.DB, c.req.param("id"));
  if (!ok) return c.json({ error: "Not found." }, 404);
  return c.json({ success: true });
});

// ---------------- owner borrows ----------------

app.get("/api/borrows", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can view borrows." }, 403);
  const borrows = await db.listBorrows(c.env.DB);
  return c.json(borrows);
});

function cleanBusinessBorrowStatus(v: unknown): BusinessBorrowStatus {
  if (v === "paid" || v === "completed" || v === "due") return v;
  return "due";
}

app.post("/api/borrows", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can add borrows." }, 403);

  const body = (await c.req.json().catch(() => ({}))) as Partial<BusinessBorrow>;
  if (!body.itemName?.toString().trim()) {
    return c.json({ error: "Borrow item name is required." }, 400);
  }
  if (!body.personName?.toString().trim()) {
    return c.json({ error: "Person name is required." }, 400);
  }
  const rawAmount = body.amount !== undefined && body.amount !== null ? String(body.amount).trim() : "";
  if (rawAmount && Number.isNaN(parseFloat(rawAmount))) {
    return c.json({ error: "Amount must be a valid number." }, 400);
  }

  const borrow: BusinessBorrow = {
    id: crypto.randomUUID(),
    itemName: body.itemName.toString().trim(),
    personName: body.personName.toString().trim(),
    personPhone: (body.personPhone || "").toString().trim(),
    category: cleanInvestmentCategory(body.category),
    amount: rawAmount,
    date: body.date?.toString().trim() || new Date().toISOString().slice(0, 10),
    status: cleanBusinessBorrowStatus(body.status),
    createdAt: new Date().toISOString(),
  };
  await db.insertBorrow(c.env.DB, borrow);
  return c.json(borrow, 201);
});

app.put("/api/borrows/:id", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can edit borrows." }, 403);

  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as Partial<BusinessBorrow>;
  const patch: Partial<BusinessBorrow> = {};
  if (typeof body.itemName === "string") patch.itemName = body.itemName.trim();
  if (typeof body.personName === "string") patch.personName = body.personName.trim();
  if (typeof body.personPhone === "string") patch.personPhone = body.personPhone.trim();
  if (body.category !== undefined) patch.category = cleanInvestmentCategory(body.category);
  if (typeof body.amount === "string" || typeof body.amount === "number") patch.amount = String(body.amount).trim();
  if (typeof body.date === "string") patch.date = body.date.trim();
  if (body.status === "paid" || body.status === "due" || body.status === "completed") patch.status = body.status;

  const updated = await db.updateBorrow(c.env.DB, id, patch);
  if (!updated) return c.json({ error: "Not found." }, 404);
  return c.json(updated);
});

app.delete("/api/borrows/:id", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can delete borrows." }, 403);

  const ok = await db.deleteBorrow(c.env.DB, c.req.param("id"));
  if (!ok) return c.json({ error: "Not found." }, 404);
  return c.json({ success: true });
});

// ---------------- staff ----------------

/**
 * What a caller is allowed to see of a staff record: never the PIN, and a
 * staff login only sees the borrow ledger of their OWN record (a colleague's
 * loans are none of their business). The owner sees everything but the PIN.
 */
function publicStaff(staff: StaffMember, auth: CallerInfo): Omit<StaffMember, "pin"> {
  const { pin: _pin, ...rest } = staff;
  if (auth.role === "staff" && auth.staffId !== staff.id) {
    const { borrows: _borrows, ...withoutBorrows } = rest;
    return withoutBorrows;
  }
  return rest;
}

function reconcileStaffAssignmentsWithOrders(
  staffList: StaffMember[],
  orders: db.OrderStaffSummary[]
): StaffMember[] {
  const orderStaffMap = new Map<string, { settlementNumber?: number; settledAt?: string; paymentStatus?: StaffPaymentStatus }>();
  for (const o of orders) {
    for (const a of (o.staffAssigned || [])) {
      if (a.staffId) {
        orderStaffMap.set(`${a.staffId}:${o.id}`, {
          settlementNumber: a.settlementNumber,
          settledAt: a.settledAt,
          paymentStatus: a.paymentStatus,
        });
      }
    }
  }

  return staffList.map((s) => {
    const existingOrderIds = new Set((s.assignments || []).map((a) => a.orderId));
    const assignments = (s.assignments || []).map((a) => {
      const match = orderStaffMap.get(`${s.id}:${a.orderId}`);
      if (match) {
        let aCopy = a;
        if (match.settlementNumber !== undefined && match.settlementNumber !== a.settlementNumber) {
          aCopy = { ...aCopy, settlementNumber: match.settlementNumber, settledAt: match.settledAt || aCopy.settledAt };
        }
        if (match.paymentStatus && match.paymentStatus !== a.paymentStatus) {
          aCopy = { ...aCopy, paymentStatus: match.paymentStatus };
        }
        return aCopy;
      }
      return a;
    });

    for (const o of orders) {
      if (!existingOrderIds.has(o.id)) {
        const assignedItem = (o.staffAssigned || []).find((x) => x.staffId === s.id);
        if (assignedItem) {
          assignments.push({
            orderId: o.id,
            program: o.program?.name || o.program?.type || o.serviceType || "Event",
            customerName: o.customer?.name || "Customer",
            amount: assignedItem.amount || "",
            date: o.eventDate || o.createdAt?.slice(0, 10) || "",
            paymentStatus: assignedItem.paymentStatus || "due",
            payments: assignedItem.payments || [],
            settlementNumber: assignedItem.settlementNumber,
            settledAt: assignedItem.settledAt,
          });
        }
      }
    }

    const maxSettlement = Math.max(
      s.lastSettlement || 0,
      ...assignments.map((a) => a.settlementNumber || 0),
      ...(s.borrows || []).map((b) => b.settlementNumber || 0)
    );

    return {
      ...s,
      assignments,
      lastSettlement: maxSettlement > 0 ? maxSettlement : s.lastSettlement,
    };
  });
}

app.get("/api/staff", async (c) => {
  const auth = c.get("auth");
  const [staff, orders] = await Promise.all([
    db.listStaff(c.env.DB),
    db.listOrderStaffSummaries(c.env.DB),
  ]);
  const reconciled = reconcileStaffAssignmentsWithOrders(staff, orders);
  return c.json(reconciled.map((s) => publicStaff(s, auth)));
});

app.get("/api/staff/:id", async (c) => {
  const auth = c.get("auth");
  const [staff, orders] = await Promise.all([
    db.getStaff(c.env.DB, c.req.param("id")),
    db.listOrderStaffSummaries(c.env.DB),
  ]);
  if (!staff) return c.json({ error: "Not found." }, 404);
  const [reconciled] = reconcileStaffAssignmentsWithOrders([staff], orders);
  return c.json(publicStaff(reconciled, auth));
});

app.post("/api/staff", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") return c.json({ error: "Only the owner can add staff." }, 403);

  const body = (await c.req.json().catch(() => ({}))) as Partial<StaffMember>;
  if (!body.name?.toString().trim()) {
    return c.json({ error: "Name is required." }, 400);
  }
  const existingIds = await db.listStaffIds(c.env.DB);
  const id = uniqueSlug(body.name, existingIds);
  const staff: StaffMember = {
    id,
    name: body.name,
    phone: body.phone ?? "",
    pin: body.pin ?? "",
    assignments: [],
    borrows: [],
  } as StaffMember;
  await db.insertStaff(c.env.DB, staff);
  const { pin: _pin, ...rest } = staff;
  return c.json(rest, 201);
});

// Owner-only: fix up a single assignment row shown on the Staff page (the
// amount owed to that staff member for one order, or the order/customer/date
// details attached to it). Assignments are a *derived* view of the order's
// `staffAssigned` list, so this writes back through to the order itself and
// then re-runs the same sync used on order create/update — that way the
// correction sticks instead of being silently overwritten next time the
// order is saved.
app.put("/api/staff/:staffId/assignments/:orderId", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") {
    return c.json({ error: "Only the owner can edit assignment details." }, 403);
  }

  const staffId = c.req.param("staffId");
  const orderId = c.req.param("orderId");
  const body = (await c.req.json().catch(() => ({}))) as {
    amount?: string;
    date?: string;
    program?: string;
    customerName?: string;
    /** "paid" = fully settled, "due" = still owed (balance = amount - advances). */
    paymentStatus?: string;
    settlementNumber?: number | string | null;
    settledAt?: string;
  };

  const order = await db.getOrder(c.env.DB, orderId);
  if (!order) return c.json({ error: "Order not found." }, 404);

  const staffAssigned = [...(order.staffAssigned ?? [])];
  const idx = staffAssigned.findIndex((a) => a.staffId === staffId);
  if (idx === -1) {
    return c.json({ error: "This staff member is not assigned to that order." }, 404);
  }

  const amountChanged = typeof body.amount === "string" && money(toAmount(body.amount)) !== money(toAmount(staffAssigned[idx].amount));
  if (typeof body.amount === "string") {
    staffAssigned[idx] = { ...staffAssigned[idx], amount: body.amount.trim() };
  }
  if (body.paymentStatus === "paid" || body.paymentStatus === "due") {
    // An explicit choice from the owner always wins.
    staffAssigned[idx] = { ...staffAssigned[idx], paymentStatus: coerceStatus(body.paymentStatus) };
  } else if (amountChanged) {
    // Amount edited without touching the status: if advances now cover it, it's settled.
    staffAssigned[idx] = settleIfCovered(staffAssigned[idx]);
  }

  // Support directly assigning or clearing settlementNumber (e.g. typing 3 in settlement place)
  if (body.settlementNumber !== undefined) {
    const sNum = Number(body.settlementNumber);
    if (sNum > 0) {
      staffAssigned[idx] = {
        ...staffAssigned[idx],
        settlementNumber: sNum,
        settledAt: cleanDate(body.settledAt) || staffAssigned[idx].settledAt || new Date().toISOString().slice(0, 10),
        paymentStatus: "paid",
      };
    } else {
      const copy = { ...staffAssigned[idx] };
      delete copy.settlementNumber;
      delete copy.settledAt;
      staffAssigned[idx] = copy;
    }
  }

  const patch: Partial<Order> = { staffAssigned };
  if (typeof body.date === "string" && body.date.trim()) {
    patch.eventDate = body.date.trim();
  }
  if (typeof body.customerName === "string" && body.customerName.trim()) {
    patch.customer = { ...(order.customer ?? {}), name: body.customerName.trim() };
  }
  if (typeof body.program === "string" && body.program.trim()) {
    patch.program = { ...(order.program ?? {}), type: body.program.trim() };
  }

  const updated = await db.updateOrder(c.env.DB, orderId, patch);
  if (!updated) return c.json({ error: "Not found." }, 404);
  await db.syncStaffAssignmentsForOrder(c.env.DB, updated);

  const staff = await db.getStaff(c.env.DB, staffId);
  if (!staff) return c.json({ error: "Staff not found." }, 404);
  const { pin: _pin, ...rest } = staff;
  return c.json(rest);
});

// Owner-only: record an advance the owner handed to a staff member for one job
// ("before the final payment"). It is stored with its info (date, mode, note)
// on the order's staffAssigned entry and counts against that assignment's
// amount: balance = amount - sum(advances). When the advances cover the whole
// amount, the assignment flips to "paid" automatically.
app.post("/api/staff/:staffId/assignments/:orderId/payments", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") {
    return c.json({ error: "Only the owner can record payments." }, 403);
  }

  const staffId = c.req.param("staffId");
  const orderId = c.req.param("orderId");
  const body = (await c.req.json().catch(() => ({}))) as {
    amount?: unknown;
    date?: unknown;
    mode?: unknown;
    note?: unknown;
  };

  const order = await db.getOrder(c.env.DB, orderId);
  if (!order) return c.json({ error: "Order not found." }, 404);

  const staffAssigned = [...(order.staffAssigned ?? [])];
  const idx = staffAssigned.findIndex((a) => a.staffId === staffId);
  if (idx === -1) return c.json({ error: "This staff member is not assigned to that order." }, 404);
  const entry = staffAssigned[idx];

  const amount = toAmount(body.amount);
  if (!(amount > 0)) return c.json({ error: "Enter an amount greater than 0." }, 400);

  const total = toAmount(entry.amount);
  if (total <= 0) {
    return c.json({ error: "Set this staff member's amount for the order before recording payments." }, 400);
  }
  if (entry.paymentStatus === "paid") {
    return c.json({ error: "This assignment is already marked Paid. Change it back to Due first to record another payment." }, 409);
  }
  const remaining = total - sumPayments(entry.payments);
  if (amount > remaining + 0.005) {
    return c.json({ error: `That is more than the remaining due (₹${money(Math.max(remaining, 0))}).` }, 400);
  }

  const payment: StaffPayment = {
    id: crypto.randomUUID(),
    amount: money(amount),
    date: cleanDate(body.date),
    mode: cleanMode(body.mode),
    note: cleanNote(body.note),
    createdAt: new Date().toISOString(),
  };
  staffAssigned[idx] = settleIfCovered({ ...entry, payments: [...(entry.payments ?? []), payment] });

  const updated = await db.updateOrder(c.env.DB, orderId, { staffAssigned });
  if (!updated) return c.json({ error: "Not found." }, 404);
  await db.syncStaffAssignmentsForOrder(c.env.DB, updated);

  const staff = await db.getStaff(c.env.DB, staffId);
  if (!staff) return c.json({ error: "Staff not found." }, 404);
  const { pin: _pin, ...rest } = staff;
  return c.json(rest, 201);
});

// Owner-only: remove a wrongly recorded advance. The status is left as-is —
// change it on the assignment's Edit row if it should go back to Due.
app.delete("/api/staff/:staffId/assignments/:orderId/payments/:paymentId", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") {
    return c.json({ error: "Only the owner can delete payments." }, 403);
  }

  const staffId = c.req.param("staffId");
  const orderId = c.req.param("orderId");
  const paymentId = c.req.param("paymentId");

  const order = await db.getOrder(c.env.DB, orderId);
  if (!order) return c.json({ error: "Order not found." }, 404);

  const staffAssigned = [...(order.staffAssigned ?? [])];
  const idx = staffAssigned.findIndex((a) => a.staffId === staffId);
  if (idx === -1) return c.json({ error: "This staff member is not assigned to that order." }, 404);

  const before = staffAssigned[idx].payments ?? [];
  const after = before.filter((p) => p.id !== paymentId);
  if (after.length === before.length) return c.json({ error: "Payment not found." }, 404);
  staffAssigned[idx] = { ...staffAssigned[idx], payments: after };

  const updated = await db.updateOrder(c.env.DB, orderId, { staffAssigned });
  if (!updated) return c.json({ error: "Not found." }, 404);
  await db.syncStaffAssignmentsForOrder(c.env.DB, updated);

  const staff = await db.getStaff(c.env.DB, staffId);
  if (!staff) return c.json({ error: "Staff not found." }, 404);
  const { pin: _pin, ...rest } = staff;
  return c.json(rest);
});


// Owner-only: create or advance a settlement batch for a staff member.
// Moves eligible paid orders (or specified orderIds) into settlement #{settlementNumber}
// and updates the staff member's lastSettlement sequence.
app.post("/api/staff/:staffId/settlements", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") {
    return c.json({ error: "Only the owner can manage settlements." }, 403);
  }

  const staffId = c.req.param("staffId");
  const body = (await c.req.json().catch(() => ({}))) as {
    settlementNumber?: number;
    orderIds?: string[];
  };

  const staff = await db.getStaff(c.env.DB, staffId);
  if (!staff) return c.json({ error: "Staff member not found." }, 404);

  const existingMax = Math.max(
    staff.lastSettlement || 0,
    ...(staff.assignments || []).map((a) => a.settlementNumber || 0)
  );

  const targetNumber =
    body.settlementNumber && Number(body.settlementNumber) > 0
      ? Number(body.settlementNumber)
      : (existingMax === 0 ? 1 : existingMax + 1);

  const targetOrderIds =
    Array.isArray(body.orderIds) && body.orderIds.length > 0 ? new Set(body.orderIds) : null;
  const targetBorrowIds =
    Array.isArray((body as { borrowIds?: string[] }).borrowIds) && (body as { borrowIds?: string[] }).borrowIds!.length > 0
      ? new Set((body as { borrowIds?: string[] }).borrowIds)
      : null;

  const today = new Date().toISOString().slice(0, 10);

  const orders = await db.listOrderStaffSummaries(c.env.DB);
  const settledOrderIds = new Set<string>();

  for (const o of orders) {
    if (!o.staffAssigned) continue;
    let orderChanged = false;
    const updatedStaffAssigned = o.staffAssigned.map((a) => {
      if (a.staffId !== staffId) return a;
      const isTarget = targetOrderIds
        ? targetOrderIds.has(o.id)
        : a.paymentStatus === "paid" && (!a.settlementNumber || a.settlementNumber < targetNumber);

      if (isTarget) {
        orderChanged = true;
        settledOrderIds.add(o.id);
        return {
          ...a,
          paymentStatus: "paid" as const,
          settlementNumber: targetNumber,
          settledAt: a.settledAt || today,
        };
      }
      return a;
    });

    if (orderChanged) {
      await db.updateOrder(c.env.DB, o.id, { staffAssigned: updatedStaffAssigned });
    }
  }

  // Update staff assignments directly and atomically
  const updatedAssignments = (staff.assignments || []).map((a) => {
    const isTarget = targetOrderIds
      ? targetOrderIds.has(a.orderId)
      : settledOrderIds.has(a.orderId);

    if (isTarget) {
      return {
        ...a,
        paymentStatus: "paid" as const,
        settlementNumber: targetNumber,
        settledAt: a.settledAt || today,
      };
    }
    return a;
  });

  const nextLastSettlement = Math.max(
    targetNumber,
    staff.lastSettlement || 0,
    ...updatedAssignments.map((a) => a.settlementNumber || 0)
  );

  const updatedBorrows = (staff.borrows ?? []).map((b) => {
    if (targetBorrowIds && targetBorrowIds.has(b.id)) {
      return {
        ...b,
        paymentStatus: "settled" as StaffBorrowStatus,
        settlementNumber: targetNumber,
        settledAt: b.settledAt || today,
      };
    }
    return b;
  });

  const mergedStaff: StaffMember = {
    ...staff,
    assignments: updatedAssignments,
    borrows: updatedBorrows,
    lastSettlement: Math.max(
      nextLastSettlement,
      ...updatedBorrows.map((b) => b.settlementNumber || 0)
    ),
  };

  await c.env.DB.prepare("UPDATE staff SET data = ? WHERE id = ?")
    .bind(JSON.stringify(mergedStaff), staffId)
    .run();

  const { pin: _pin, ...rest } = mergedStaff;
  return c.json(rest);
});

// Owner-only: revert a settlement batch, moving its assignments back to active.
app.delete("/api/staff/:staffId/settlements/:settlementNumber", async (c) => {
  const auth = c.get("auth");
  if (auth.role !== "owner") {
    return c.json({ error: "Only the owner can revert settlements." }, 403);
  }

  const staffId = c.req.param("staffId");
  const targetNumber = Number(c.req.param("settlementNumber"));
  if (!targetNumber) return c.json({ error: "Invalid settlement number." }, 400);

  const staff = await db.getStaff(c.env.DB, staffId);
  if (!staff) return c.json({ error: "Staff not found." }, 404);

  const orders = await db.listOrderStaffSummaries(c.env.DB);
  const revertedOrderIds = new Set<string>();

  for (const o of orders) {
    if (!o.staffAssigned) continue;
    let orderChanged = false;
    const updatedStaffAssigned = o.staffAssigned.map((a) => {
      if (a.staffId === staffId && Number(a.settlementNumber) === targetNumber) {
        orderChanged = true;
        revertedOrderIds.add(o.id);
        const copy = { ...a };
        delete copy.settlementNumber;
        delete copy.settledAt;
        return copy;
      }
      return a;
    });

    if (orderChanged) {
      await db.updateOrder(c.env.DB, o.id, { staffAssigned: updatedStaffAssigned });
    }
  }

  const updatedAssignments = (staff.assignments || []).map((a) => {
    if (Number(a.settlementNumber) === targetNumber || revertedOrderIds.has(a.orderId)) {
      const copy = { ...a };
      delete copy.settlementNumber;
      delete copy.settledAt;
      return copy;
    }
    return a;
  });

  const remainingMax = Math.max(
    0,
    ...updatedAssignments.map((a) => a.settlementNumber || 0)
  );

  const updatedBorrows = (staff.borrows ?? []).map((b) => {
    if (Number(b.settlementNumber) === targetNumber) {
      const copy = { ...b, paymentStatus: "due" as StaffBorrowStatus };
      delete copy.settlementNumber;
      delete copy.settledAt;
      return copy;
    }
    return b;
  });

  const remainingMaxWithBorrows = Math.max(
    0,
    ...updatedAssignments.map((a) => a.settlementNumber || 0),
    ...updatedBorrows.map((b) => b.settlementNumber || 0)
  );

  const mergedStaff: StaffMember = {
    ...staff,
    assignments: updatedAssignments,
    borrows: updatedBorrows,
    lastSettlement: remainingMaxWithBorrows,
  };

  await c.env.DB.prepare("UPDATE staff SET data = ? WHERE id = ?")
    .bind(JSON.stringify(mergedStaff), staffId)
    .run();

  const { pin: _pin, ...rest } = mergedStaff;
  return c.json(rest);
});

// ---------------- staff borrows ----------------
  // Money a staff member borrowed from the owner (with a reason and a date).
  // It belongs to the staff member, not to one order: it is deducted from the
  // total of ALL their assigned orders — remaining = total of assignments - borrows.
  // The ledger lives on the staff record (`borrows[]`), so reading it needs no
  // extra endpoint: GET /api/staff and GET /api/staff/:id already include it.
  // A borrow can exceed what has been earned so far (staff often borrow before
  // the work is done), so the amount is deliberately NOT capped by the total.

  // Owner-only: record a borrow.
  app.post("/api/staff/:staffId/borrows", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") {
      return c.json({ error: "Only the owner can record borrows." }, 403);
    }

    const staffId = c.req.param("staffId");
    const body = (await c.req.json().catch(() => ({}))) as {
      amount?: unknown;
      date?: unknown;
      reason?: unknown;
      paymentStatus?: unknown;
      settlementNumber?: unknown;
      settledAt?: unknown;
    };

    const staff = await db.getStaff(c.env.DB, staffId);
    if (!staff) return c.json({ error: "Staff not found." }, 404);

    const amount = toAmount(body.amount);
    if (!(amount > 0)) return c.json({ error: "Enter an amount greater than 0." }, 400);

    const reason = cleanReason(body.reason);
    if (!reason) return c.json({ error: "Enter a reason for the borrow." }, 400);

    const rawStatus = String(body.paymentStatus || "").toLowerCase();
    const paymentStatus: StaffBorrowStatus =
      rawStatus === "paid" ? "paid" : rawStatus === "settled" ? "settled" : "due";

    const borrow: StaffBorrow = {
      id: crypto.randomUUID(),
      amount: money(amount),
      date: cleanDate(body.date),
      reason,
      paymentStatus,
      createdAt: new Date().toISOString(),
    };

    if (paymentStatus === "settled") {
      const num = Number(body.settlementNumber);
      borrow.settlementNumber = num > 0 ? num : (staff.lastSettlement ? staff.lastSettlement + 1 : 1);
      borrow.settledAt = cleanDate(body.settledAt) || new Date().toISOString().slice(0, 10);
    }

    const updatedBorrows = [...(staff.borrows ?? []), borrow];
    const newLast = paymentStatus === "settled" && borrow.settlementNumber
      ? Math.max(staff.lastSettlement || 0, borrow.settlementNumber)
      : staff.lastSettlement;

    const merged: StaffMember = { ...staff, borrows: updatedBorrows, lastSettlement: newLast };
    await c.env.DB.prepare("UPDATE staff SET data = ? WHERE id = ?").bind(JSON.stringify(merged), staffId).run();

    const { pin: _pin, ...rest } = merged;
    return c.json(rest, 201);
  });

  // Owner-only: update a borrow (amount, date, reason, paymentStatus, settlementNumber).
  app.put("/api/staff/:staffId/borrows/:borrowId", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") {
      return c.json({ error: "Only the owner can edit borrows." }, 403);
    }

    const staffId = c.req.param("staffId");
    const borrowId = c.req.param("borrowId");
    const body = (await c.req.json().catch(() => ({}))) as Partial<StaffBorrow>;

    const staff = await db.getStaff(c.env.DB, staffId);
    if (!staff) return c.json({ error: "Staff not found." }, 404);

    let found = false;
    const updatedBorrows = (staff.borrows ?? []).map((b) => {
      if (b.id !== borrowId) return b;
      found = true;
      const copy: StaffBorrow = { ...b };
      if (body.amount !== undefined) copy.amount = money(toAmount(body.amount));
      if (body.date !== undefined) copy.date = cleanDate(body.date);
      if (body.reason !== undefined) copy.reason = cleanReason(body.reason);
      if (body.paymentStatus !== undefined) {
        const raw = String(body.paymentStatus).toLowerCase();
        copy.paymentStatus = (raw === "paid" ? "paid" : raw === "settled" ? "settled" : "due") as StaffBorrowStatus;
        if (copy.paymentStatus === "settled") {
          const num = Number(body.settlementNumber);
          copy.settlementNumber = num > 0 ? num : (copy.settlementNumber || (staff.lastSettlement ? staff.lastSettlement + 1 : 1));
          copy.settledAt = cleanDate(body.settledAt) || copy.settledAt || new Date().toISOString().slice(0, 10);
        } else {
          delete copy.settlementNumber;
          delete copy.settledAt;
        }
      }
      return copy;
    });

    if (!found) return c.json({ error: "Borrow not found." }, 404);

    const newLast = Math.max(
      staff.lastSettlement || 0,
      ...updatedBorrows.map((b) => b.settlementNumber || 0)
    );

    const merged: StaffMember = { ...staff, borrows: updatedBorrows, lastSettlement: newLast };
    await c.env.DB.prepare("UPDATE staff SET data = ? WHERE id = ?").bind(JSON.stringify(merged), staffId).run();

    const { pin: _pin, ...rest } = merged;
    return c.json(rest);
  });

  // Owner-only: remove a wrongly recorded borrow (or one that was paid back).
  app.delete("/api/staff/:staffId/borrows/:borrowId", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") {
      return c.json({ error: "Only the owner can delete borrows." }, 403);
    }

    const staffId = c.req.param("staffId");
    const borrowId = c.req.param("borrowId");

    const staff = await db.getStaff(c.env.DB, staffId);
    if (!staff) return c.json({ error: "Staff not found." }, 404);

    const before = staff.borrows ?? [];
    const after = before.filter((b) => b.id !== borrowId);
    if (after.length === before.length) return c.json({ error: "Borrow not found." }, 404);

    const remainingMax = Math.max(
      0,
      ...(staff.assignments || []).map((a) => a.settlementNumber || 0),
      ...after.map((b) => b.settlementNumber || 0)
    );

    const merged: StaffMember = { ...staff, borrows: after, lastSettlement: remainingMax };
    await c.env.DB.prepare("UPDATE staff SET data = ? WHERE id = ?").bind(JSON.stringify(merged), staffId).run();

    const { pin: _pin, ...rest } = merged;
    return c.json(rest);
  });

  app.put("/api/staff/:id", async (c) => {
    const auth = c.get("auth");
    const id = c.req.param("id");
    // Owner can edit anyone. A staff member may only edit their own profile.
    if (auth.role !== "owner" && auth.staffId !== id) {
      return c.json({ error: "You can only edit your own profile." }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Partial<StaffMember>;
    const patch: { name?: string; phone?: string; pin?: string } = {};
    if (typeof body.name === "string") patch.name = body.name;
    if (typeof body.phone === "string") patch.phone = body.phone;
    if (typeof body.pin === "string") patch.pin = body.pin;
    const updated = await db.updateStaffProfile(c.env.DB, id, patch);
    if (!updated) return c.json({ error: "Not found." }, 404);
    const { pin: _pin, ...rest } = updated;
    return c.json(rest);
  });


  // ---------------- auto rides (Anjaneya auto rentals VKM) ----------------

  function redactRideForDriver(ride: AutoRide): AutoRide {
    return {
      ...ride,
      totalAmount: "",
      advancePaid: "",
      dueAmount: "",
    };
  }

  app.get("/api/auto-rides", async (c) => {
    const auth = c.get("auth");
    const rides = await db.listAutoRides(c.env.DB);
    if (auth.role === "driver" || auth.role === "staff") {
      const driverName = (auth.userName || "").trim().toLowerCase();
      const myRides = rides.filter(
        (r) => !driverName || (r.driverAssigned || "").trim().toLowerCase() === driverName
      );
      // Return matching rides or all rides redacted if unassigned
      const listToReturn = myRides.length > 0 ? myRides : rides;
      return c.json(listToReturn.map(redactRideForDriver));
    }
    return c.json(rides);
  });

  app.get("/api/auto-rides/:id", async (c) => {
    const auth = c.get("auth");
    const id = c.req.param("id");
    const ride = await db.getAutoRide(c.env.DB, id);
    if (!ride) return c.json({ error: "Ride not found." }, 404);

    if (auth.role === "driver" || auth.role === "staff") {
      return c.json(redactRideForDriver(ride));
    }
    return c.json(ride);
  });

  app.post("/api/auto-rides", async (c) => {
    const auth = c.get("auth");
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoRide>;
    if (!body.customerName?.toString().trim()) {
      return c.json({ error: "Customer name is required." }, 400);
    }
    if (auth.role === "owner") {
      if (!body.totalAmount?.toString().trim() || Number.isNaN(parseFloat(String(body.totalAmount)))) {
        return c.json({ error: "A valid total amount is required." }, 400);
      }
    }

    const total = parseFloat(String(body.totalAmount || "0")) || 0;
    const advance = parseFloat(String(body.advancePaid || "0")) || 0;
    const due = Math.max(total - advance, 0);

    const assignedDriver = (body.driverAssigned || ((auth.role === "driver" || auth.role === "staff") && auth.userName ? auth.userName : "Unassigned")).toString().trim();

    let rideId = body.id?.trim();
    if (!rideId || rideId.startsWith("AR-")) {
      const maxSeq = await db.maxAutoRideSeq(c.env.DB);
      const { id } = nextRideId(maxSeq);
      rideId = id;
    }

    const ride: AutoRide = {
      id: rideId,
      customerName: body.customerName.toString().trim(),
      customerPhone: (body.customerPhone || "").toString().trim(),
      driverAssigned: assignedDriver,
      pickupLocation: (body.pickupLocation || "").toString().trim(),
      dropLocation: (body.dropLocation || "").toString().trim(),
      date: body.date?.toString().trim() || new Date().toISOString().slice(0, 10),
      totalAmount: auth.role === "owner" ? String(total) : "0",
      advancePaid: auth.role === "owner" ? String(advance) : "0",
      dueAmount: auth.role === "owner" ? String(due) : "0",
      driverPay: auth.role === "owner" ? String(parseFloat(String(body.driverPay || "0")) || 0) : "0",
      status: body.status || "completed",
      paymentStatus: auth.role === "owner" ? (body.paymentStatus || (due === 0 && total > 0 ? "paid" : "due")) : "due",
      reason: (body.reason || "").toString().trim(),
      dieselId: (body.dieselId || "").toString().trim(),
      notes: (body.notes || "").toString().trim(),
      rideCount: Number(body.rideCount) || 1,
      createdAt: new Date().toISOString(),
    };

    await db.insertAutoRide(c.env.DB, ride);
    return c.json(ride, 201);
  });

  app.put("/api/auto-rides/:id", async (c) => {
    const auth = c.get("auth");
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoRide>;

    if (auth.role === "driver" || auth.role === "staff") {
      const existing = await db.getAutoRide(c.env.DB, id);
      if (!existing) return c.json({ error: "Ride not found." }, 404);
      if ((existing.driverAssigned || "").trim().toLowerCase() !== (auth.userName || "").trim().toLowerCase()) {
        return c.json({ error: "You can only update your own assigned rides." }, 403);
      }
      const patch: Partial<AutoRide> = {};
      if (body.status !== undefined) patch.status = body.status;
      const updated = await db.updateAutoRide(c.env.DB, id, patch);
      return c.json(updated ? redactRideForDriver(updated) : null);
    }

    const patch: Partial<AutoRide> = {};
    if (typeof body.customerName === "string") patch.customerName = body.customerName.trim();
    if (typeof body.customerPhone === "string") patch.customerPhone = body.customerPhone.trim();
    if (typeof body.driverAssigned === "string") patch.driverAssigned = body.driverAssigned.trim();
    if (typeof body.pickupLocation === "string") patch.pickupLocation = body.pickupLocation.trim();
    if (typeof body.dropLocation === "string") patch.dropLocation = body.dropLocation.trim();
    if (typeof body.date === "string") patch.date = body.date.trim();
    if (body.totalAmount !== undefined) patch.totalAmount = String(body.totalAmount).trim();
    if (body.advancePaid !== undefined) patch.advancePaid = String(body.advancePaid).trim();
    if (body.dueAmount !== undefined) patch.dueAmount = String(body.dueAmount).trim();
    if (body.driverPay !== undefined) patch.driverPay = String(body.driverPay).trim();
    if (body.status !== undefined) patch.status = body.status;
    if (body.paymentStatus !== undefined) patch.paymentStatus = body.paymentStatus;
    if (typeof body.reason === "string") patch.reason = body.reason.trim();
    if (typeof body.dieselId === "string") patch.dieselId = body.dieselId.trim();
    if (typeof body.notes === "string") patch.notes = body.notes.trim();
    if (body.rideCount !== undefined) patch.rideCount = Number(body.rideCount) || 1;

    const updated = await db.updateAutoRide(c.env.DB, id, patch);
    if (!updated) return c.json({ error: "Not found." }, 404);
    return c.json(updated);
  });

  app.delete("/api/auto-rides/:id", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") {
      return c.json({ error: "Only the owner can delete rides." }, 403);
    }
    const ok = await db.deleteAutoRide(c.env.DB, c.req.param("id"));
    if (!ok) return c.json({ error: "Not found." }, 404);
    return c.json({ success: true });
  });

  // ---------------- auto diesel and repair (investments) ----------------

  app.get("/api/auto-diesel", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") {
      return c.json({ error: "Only the owner can view diesel and repair expenses." }, 403);
    }
    const entries = await db.listAutoDiesel(c.env.DB);
    return c.json(entries);
  });

  app.post("/api/auto-diesel", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") {
      return c.json({ error: "Only the owner can log diesel or repair expenses." }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoDieselEntry>;
    if (!body.totalAmount?.toString().trim() || Number.isNaN(parseFloat(String(body.totalAmount)))) {
      return c.json({ error: "A valid amount is required." }, 400);
    }

    const isRepair = body.type === "repair";
    const prefix = isRepair ? "REP" : "DL";
    const entry: AutoDieselEntry = {
      id: body.id?.trim() || `${prefix}-${String(Date.now()).slice(-4)}`,
      date: body.date?.toString().trim() || new Date().toISOString().slice(0, 10),
      type: isRepair ? "repair" : "diesel",
      totalAmount: String(body.totalAmount).trim(),
      litres: (body.litres || "").toString().trim(),
      filledByDriver: (body.filledByDriver || "").toString().trim(),
      stationOrVehicle: (body.stationOrVehicle || "").toString().trim(),
      repairItem: (body.repairItem || body.reason || "").toString().trim(),
      reason: (body.reason || body.repairItem || "").toString().trim(),
      rideIds: Array.isArray(body.rideIds) ? body.rideIds : [],
      notes: (body.notes || "").toString().trim(),
      rideCount: Number(body.rideCount) || 1,
      createdAt: new Date().toISOString(),
    };

    await db.insertAutoDiesel(c.env.DB, entry);
    return c.json(entry, 201);
  });

  app.put("/api/auto-diesel/:id", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can edit expenses." }, 403);
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoDieselEntry>;
    const updated = await db.updateAutoDiesel(c.env.DB, id, body);
    if (!updated) return c.json({ error: "Entry not found." }, 404);
    return c.json(updated);
  });

  app.delete("/api/auto-diesel/:id", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") {
      return c.json({ error: "Only the owner can delete diesel or repair entries." }, 403);
    }
    const ok = await db.deleteAutoDiesel(c.env.DB, c.req.param("id"));
    if (!ok) return c.json({ error: "Not found." }, 404);
    return c.json({ success: true });
  });

  // ---------------- auto driver payouts ----------------

  app.get("/api/auto-payouts", async (c) => {
    const auth = c.get("auth");
    const payouts = await db.listAutoDriverPayouts(c.env.DB);
    if (auth.role === "driver" || auth.role === "staff") {
      const driverName = (auth.userName || "").trim().toLowerCase();
      return c.json(payouts.filter((p) => (p.driverName || "").trim().toLowerCase() === driverName));
    }
    return c.json(payouts);
  });

  app.post("/api/auto-payouts", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can record payouts." }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoDriverPayout>;
    if (!body.driverName?.toString().trim()) {
      return c.json({ error: "Driver name is required." }, 400);
    }
    if (!body.amount?.toString().trim() || Number.isNaN(parseFloat(String(body.amount)))) {
      return c.json({ error: "A valid amount is required." }, 400);
    }

    const payout: AutoDriverPayout = {
      id: body.id?.trim() || `PAY-${String(Date.now()).slice(-4)}`,
      driverName: body.driverName.toString().trim(),
      amount: String(body.amount).trim(),
      date: body.date?.toString().trim() || new Date().toISOString().slice(0, 10),
      mode: (body.mode || "Cash").toString().trim(),
      note: (body.note || "").toString().trim(),
      createdAt: new Date().toISOString(),
    };

    await db.insertAutoDriverPayout(c.env.DB, payout);
    return c.json(payout, 201);
  });

  app.delete("/api/auto-payouts/:id", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can delete payouts." }, 403);
    const ok = await db.deleteAutoDriverPayout(c.env.DB, c.req.param("id"));
    if (!ok) return c.json({ error: "Not found." }, 404);
    return c.json({ success: true });
  });

  // ---------------- Auto Driver Borrows Endpoints ----------------

  app.get("/api/auto-borrows", async (c) => {
    const auth = c.get("auth");
    const borrows = await db.listAutoDriverBorrows(c.env.DB);
    if (auth.role === "driver" || auth.role === "staff") {
      const driverName = (auth.userName || "").trim().toLowerCase();
      return c.json(borrows.filter((b) => (b.driverName || "").trim().toLowerCase() === driverName));
    }
    return c.json(borrows);
  });

  app.post("/api/auto-borrows", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can record borrows." }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoDriverBorrow>;
    if (!body.driverName || !body.amount) {
      return c.json({ error: "driverName and amount are required" }, 400);
    }
    const borrow: AutoDriverBorrow = {
      id: body.id || `BOR-${String(Date.now()).slice(-4)}`,
      driverName: body.driverName.trim(),
      amount: String(body.amount).trim(),
      date: body.date || new Date().toISOString().slice(0, 10),
      reason: body.reason || "",
      paymentStatus: body.paymentStatus === "paid" ? "paid" : "due",
      createdAt: new Date().toISOString(),
    };
    await db.insertAutoDriverBorrow(c.env.DB, borrow);
    return c.json(borrow, 201);
  });

  app.put("/api/auto-borrows/:id", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can edit borrows." }, 403);
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoDriverBorrow>;
    const updated = await db.updateAutoDriverBorrow(c.env.DB, id, body);
    if (!updated) return c.json({ error: "Borrow record not found" }, 404);
    return c.json(updated);
  });

  app.delete("/api/auto-borrows/:id", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can delete borrows." }, 403);
    const id = c.req.param("id");
    const deleted = await db.deleteAutoDriverBorrow(c.env.DB, id);
    if (!deleted) return c.json({ error: "Borrow record not found" }, 404);
    return c.json({ ok: true });
  });

  // ---------------- Auto Drivers Endpoints ----------------

  app.get("/api/auto-drivers", async (c) => {
    const auth = c.get("auth");
    const drivers = await db.listAutoDrivers(c.env.DB);
    const safeDrivers = drivers.map(({ pin: _pin, ...rest }) => rest);
    return c.json(safeDrivers);
  });

  app.post("/api/auto-drivers", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can add drivers." }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoDriver>;
    if (!body.name?.toString().trim()) {
      return c.json({ error: "name is required" }, 400);
    }
    const driver: AutoDriver = {
      id: body.id || "drv_" + Date.now(),
      name: body.name.toString().trim(),
      phone: (body.phone || "").toString().trim(),
      pin: (body.pin || "").toString().trim(),
      createdAt: new Date().toISOString(),
    };
    await db.insertAutoDriver(c.env.DB, driver);
    const { pin: _pin, ...rest } = driver;
    return c.json(rest, 201);
  });

  app.put("/api/auto-drivers/:id", async (c) => {
    const auth = c.get("auth");
    const id = c.req.param("id");
    if (auth.role !== "owner" && auth.driverId !== id) {
      return c.json({ error: "Forbidden." }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoDriver>;
    const patch: Partial<AutoDriver> = {};
    if (typeof body.name === "string") patch.name = body.name.trim();
    if (typeof body.phone === "string") patch.phone = body.phone.trim();
    if (typeof body.pin === "string") patch.pin = body.pin.trim();
    const updated = await db.updateAutoDriver(c.env.DB, id, patch);
    if (!updated) return c.json({ error: "Driver record not found" }, 404);
    const { pin: _pin, ...rest } = updated;
    return c.json(rest);
  });

  app.delete("/api/auto-drivers/:id", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "owner") return c.json({ error: "Only the owner can delete drivers." }, 403);
    const id = c.req.param("id");
    const deleted = await db.deleteAutoDriver(c.env.DB, id);
    if (!deleted) return c.json({ error: "Driver not found" }, 404);
    return c.json({ ok: true });
  });

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: "Internal server error." }, 500);
  });

  export default app;
