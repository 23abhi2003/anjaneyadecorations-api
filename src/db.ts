import type { Customer, Investment, BusinessBorrow, Order, StaffBorrow, StaffMember, AutoRide, AutoDieselEntry, AutoDriverPayout, AutoDriverBorrow, AutoDriver } from "./types";
import { uniqueSlug } from "./ids";

// ---------- orders ----------

export interface OrderStaffSummary {
  id: string;
  program?: Order["program"];
  serviceType?: string;
  customer?: { name?: string };
  eventDate?: string | null;
  createdAt?: string;
  staffAssigned?: Order["staffAssigned"];
}

export async function listOrders(db: D1Database): Promise<Order[]> {
  const { results } = await db
    .prepare(
      `SELECT CASE
         WHEN json_type(data, '$.program.images') IS NOT NULL
         THEN json_remove(json_set(data, '$.program.images', json('[]')), '$.decoration.flowerReceiptImage')
         ELSE json_remove(data, '$.decoration.flowerReceiptImage')
       END AS data
       FROM orders
       ORDER BY inserted_at DESC, rowid DESC`
    )
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as Order);
}

export async function listOrderStaffSummaries(db: D1Database): Promise<OrderStaffSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT id,
              json_extract(data, '$.staffAssigned') AS staffAssignedJson,
              json_extract(data, '$.program.type') AS programType,
              json_extract(data, '$.program.name') AS programName,
              json_extract(data, '$.serviceType') AS serviceType,
              json_extract(data, '$.customer.name') AS customerName,
              event_date AS eventDate,
              created_at AS createdAt
       FROM orders
       ORDER BY inserted_at DESC, rowid DESC`
    )
    .all<{
      id: string;
      staffAssignedJson: string | null;
      programType: string | null;
      programName: string | null;
      serviceType: string | null;
      customerName: string | null;
      eventDate: string | null;
      createdAt: string | null;
    }>();

  return results.map((r) => ({
    id: r.id,
    staffAssigned: r.staffAssignedJson ? (JSON.parse(r.staffAssignedJson) as Order["staffAssigned"]) : undefined,
    program:
      r.programType || r.programName
        ? { type: r.programType || undefined, name: r.programName || undefined }
        : undefined,
    serviceType: r.serviceType || undefined,
    customer: r.customerName ? { name: r.customerName } : undefined,
    eventDate: r.eventDate,
    createdAt: r.createdAt || undefined,
  }));
}

export async function getOrder(db: D1Database, id: string): Promise<Order | null> {
  const row = await db.prepare("SELECT data FROM orders WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as Order) : null;
}

export async function maxOrderSeq(db: D1Database): Promise<number | null> {
  const row = await db.prepare("SELECT MAX(seq) as maxSeq FROM orders").first<{ maxSeq: number | null }>();
  return row?.maxSeq ?? null;
}

export async function insertOrder(db: D1Database, order: Order, seq: number): Promise<void> {
  const customer = (order.customer ?? {}) as { name?: string; phone?: string };
  await db
    .prepare(
      `INSERT INTO orders (id, customer_name, customer_phone, event_date, status, created_at, seq, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      order.id,
      customer.name ?? "",
      customer.phone ?? "",
      order.eventDate ?? null,
      order.status ?? "pending",
      order.createdAt ?? new Date().toISOString().slice(0, 10),
      seq,
      JSON.stringify(order)
    )
    .run();
}

export async function updateOrder(db: D1Database, id: string, patch: Partial<Order>): Promise<Order | null> {
  const existing = await getOrder(db, id);
  if (!existing) return null;
  const merged: Order = { ...existing, ...patch, id: existing.id };
  const customer = (merged.customer ?? {}) as { name?: string; phone?: string };
  await db
    .prepare(
      `UPDATE orders SET customer_name = ?, customer_phone = ?, event_date = ?, status = ?, data = ? WHERE id = ?`
    )
    .bind(customer.name ?? "", customer.phone ?? "", merged.eventDate ?? null, merged.status ?? "pending", JSON.stringify(merged), id)
    .run();
  return merged;
}

export async function deleteOrder(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM orders WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

/** Orders belonging to a given customer, matched by phone (preferred) or exact name. */
export async function listOrdersForCustomer(db: D1Database, customer: Customer): Promise<Order[]> {
  const all = await listOrders(db);
  const phone = (customer.phone || "").trim();
  const name = (customer.name || "").trim().toLowerCase();
  return all.filter((o) => {
    const oc = (o.customer ?? {}) as { name?: string; phone?: string };
    if (phone && oc.phone && oc.phone.trim() === phone) return true;
    if (!phone && oc.name && oc.name.trim().toLowerCase() === name) return true;
    return false;
  });
}

// ---------- customers ----------

export async function listCustomers(db: D1Database): Promise<Customer[]> {
  const { results } = await db.prepare("SELECT data FROM customers ORDER BY inserted_at DESC, rowid DESC").all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as Customer);
}

export async function listCustomerIds(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare("SELECT id FROM customers").all<{ id: string }>();
  return results.map((r) => r.id);
}

export async function getCustomer(db: D1Database, id: string): Promise<Customer | null> {
  const row = await db.prepare("SELECT data FROM customers WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as Customer) : null;
}

export async function insertCustomer(db: D1Database, customer: Customer): Promise<void> {
  await db
    .prepare(`INSERT INTO customers (id, name, phone, data) VALUES (?, ?, ?, ?)`)
    .bind(customer.id, customer.name ?? "", customer.phone ?? "", JSON.stringify(customer))
    .run();
}

/**
 * Called after every order create/update. Looks for an existing customer by
 * phone (preferred) or exact name; if none exists, auto-creates one from the
 * order's customer info. Keeps the Customers page in sync with orders
 * without staff having to double-enter anyone.
 */
export async function ensureCustomerFromOrder(
  db: D1Database,
  orderCustomer:
    | { name?: string; phone?: string; type?: string; address?: string; locationName?: string; location?: unknown; referredBy?: unknown; referredPhone?: unknown }
    | undefined
): Promise<void> {
  const name = (orderCustomer?.name || "").trim();
  if (!name) return;
  const phone = (orderCustomer?.phone || "").trim();
  const referredBy = typeof orderCustomer?.referredBy === "string" ? orderCustomer.referredBy.trim() : "";

  const all = await listCustomers(db);
  const existing = all.find((c) => {
    if (phone && c.phone && c.phone.trim() === phone) return true;
    if (!phone && c.name && c.name.trim().toLowerCase() === name.toLowerCase()) return true;
    return false;
  });
  if (existing) {
    // Backfill a phone number and/or "referred by" onto an older record that didn't have one yet.
    const needsPhone = !!phone && !existing.phone;
    const needsReferral = !!referredBy && !existing.referredBy;
    if (needsPhone || needsReferral) {
      const merged: Customer = {
        ...existing,
        ...(needsPhone ? { phone } : {}),
        ...(needsReferral ? { referredBy } : {}),
      };
      await db
        .prepare(`UPDATE customers SET phone = ?, data = ? WHERE id = ?`)
        .bind(merged.phone ?? "", JSON.stringify(merged), existing.id)
        .run();
    }
    return;
  }

  const existingIds = all.map((c) => c.id);
  const id = uniqueSlug(name, existingIds);
  const customer: Customer = {
    id,
    name,
    phone,
    type: (orderCustomer?.type as Customer["type"]) || "new",
    address: orderCustomer?.address as string | undefined,
    locationName: orderCustomer?.locationName as string | undefined,
    location: (orderCustomer?.location ?? null) as Customer["location"],
    referredBy,
    referredPhone: orderCustomer?.referredPhone as string | undefined,
  } as Customer;
  await insertCustomer(db, customer);
}

/** Hard-deletes a single customer row. Returns false if nothing matched. */
export async function deleteCustomer(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM customers WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Deletes every order belonging to a customer, and scrubs those orders out of
 * every staff member's `assignments` list. Returns how many orders went.
 *
 * This exists because `ensureCustomerFromOrder()` runs on every order
 * create/update: if you delete a customer but leave their orders behind, the
 * very next time one of those orders is saved the customer is silently
 * re-created. So a customer with orders can only be removed together with
 * them — that's what keeps the two pages consistent.
 */
export async function deleteOrdersForCustomer(db: D1Database, customer: Customer): Promise<number> {
  const orders = await listOrdersForCustomer(db, customer);
  for (const order of orders) {
    await deleteOrder(db, order.id);
    await removeOrderFromAllStaffAssignments(db, order.id);
  }
  return orders.length;
}

// ---------- investments ----------

export async function listInvestments(db: D1Database): Promise<Investment[]> {
  const { results } = await db
    .prepare("SELECT data FROM investments ORDER BY date DESC, inserted_at DESC, rowid DESC")
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as Investment);
}

export async function getInvestment(db: D1Database, id: string): Promise<Investment | null> {
  const row = await db.prepare("SELECT data FROM investments WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as Investment) : null;
}

export async function insertInvestment(db: D1Database, investment: Investment): Promise<void> {
  await db
    .prepare(`INSERT INTO investments (id, name, category, amount, date, data) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(
      investment.id,
      investment.name ?? "",
      investment.category ?? "others",
      investment.amount ?? "0",
      investment.date ?? "",
      JSON.stringify(investment)
    )
    .run();
}

export async function updateInvestment(db: D1Database, id: string, patch: Partial<Investment>): Promise<Investment | null> {
  const existing = await getInvestment(db, id);
  if (!existing) return null;
  const merged: Investment = { ...existing, ...patch, id: existing.id };
  await db
    .prepare(`UPDATE investments SET name = ?, category = ?, amount = ?, date = ?, data = ? WHERE id = ?`)
    .bind(merged.name ?? "", merged.category ?? "others", merged.amount ?? "0", merged.date ?? "", JSON.stringify(merged), id)
    .run();
  return merged;
}

export async function deleteInvestment(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM investments WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

// ---------- owner borrows ----------

let borrowsTableEnsured = false;

async function ensureBorrowsTable(db: D1Database): Promise<void> {
  if (borrowsTableEnsured) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS borrows (
        id          TEXT PRIMARY KEY,
        item_name   TEXT NOT NULL DEFAULT '',
        person_name TEXT NOT NULL DEFAULT '',
        category    TEXT NOT NULL DEFAULT 'others',
        amount      TEXT NOT NULL DEFAULT '0',
        date        TEXT NOT NULL DEFAULT '',
        status      TEXT NOT NULL DEFAULT 'due',
        data        TEXT NOT NULL,
        inserted_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`
    )
    .run();
  borrowsTableEnsured = true;
}

export async function listBorrows(db: D1Database): Promise<BusinessBorrow[]> {
  await ensureBorrowsTable(db);
  const { results } = await db
    .prepare("SELECT data FROM borrows ORDER BY date DESC, inserted_at DESC, rowid DESC")
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as BusinessBorrow);
}

export async function getBorrow(db: D1Database, id: string): Promise<BusinessBorrow | null> {
  await ensureBorrowsTable(db);
  const row = await db.prepare("SELECT data FROM borrows WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as BusinessBorrow) : null;
}

export async function insertBorrow(db: D1Database, borrow: BusinessBorrow): Promise<void> {
  await ensureBorrowsTable(db);
  await db
    .prepare(
      `INSERT INTO borrows (id, item_name, person_name, category, amount, date, status, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      borrow.id,
      borrow.itemName ?? "",
      borrow.personName ?? "",
      borrow.category ?? "others",
      borrow.amount ?? "0",
      borrow.date ?? "",
      borrow.status ?? "due",
      JSON.stringify(borrow)
    )
    .run();
}

export async function updateBorrow(
  db: D1Database,
  id: string,
  patch: Partial<BusinessBorrow>
): Promise<BusinessBorrow | null> {
  const existing = await getBorrow(db, id);
  if (!existing) return null;
  const merged: BusinessBorrow = { ...existing, ...patch, id: existing.id };
  await db
    .prepare(
      `UPDATE borrows SET item_name = ?, person_name = ?, category = ?, amount = ?, date = ?, status = ?, data = ? WHERE id = ?`
    )
    .bind(
      merged.itemName ?? "",
      merged.personName ?? "",
      merged.category ?? "others",
      merged.amount ?? "0",
      merged.date ?? "",
      merged.status ?? "due",
      JSON.stringify(merged),
      id
    )
    .run();
  return merged;
}

export async function deleteBorrow(db: D1Database, id: string): Promise<boolean> {
  await ensureBorrowsTable(db);
  const res = await db.prepare("DELETE FROM borrows WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

// ---------- staff ----------

export async function listStaff(db: D1Database): Promise<StaffMember[]> {
  const { results } = await db.prepare("SELECT data FROM staff ORDER BY inserted_at DESC, rowid DESC").all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as StaffMember);
}

export async function listStaffIds(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare("SELECT id FROM staff").all<{ id: string }>();
  return results.map((r) => r.id);
}

export async function getStaff(db: D1Database, id: string): Promise<StaffMember | null> {
  const row = await db.prepare("SELECT data FROM staff WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as StaffMember) : null;
}

/** Looks up a staff member by phone number, for staff login. */
export async function getStaffByPhone(db: D1Database, phone: string): Promise<StaffMember | null> {
  const normalized = (phone || "").trim();
  if (!normalized) return null;
  const row = await db
    .prepare("SELECT data FROM staff WHERE phone = ? LIMIT 1")
    .bind(normalized)
    .first<{ data: string }>();
  return row ? (JSON.parse(row.data) as StaffMember) : null;
}

export async function insertStaff(db: D1Database, staff: StaffMember): Promise<void> {
  await db
    .prepare(`INSERT INTO staff (id, name, phone, pin, data) VALUES (?, ?, ?, ?, ?)`)
    .bind(staff.id, staff.name ?? "", staff.phone ?? "", staff.pin ?? "", JSON.stringify(staff))
    .run();
}

/** Updates a staff member's own profile fields (name/phone/pin) — not their assignments. */
export async function updateStaffProfile(
  db: D1Database,
  id: string,
  patch: { name?: string; phone?: string; pin?: string }
): Promise<StaffMember | null> {
  const existing = await getStaff(db, id);
  if (!existing) return null;
  const merged: StaffMember = { ...existing, ...patch };
  await db
    .prepare(`UPDATE staff SET name = ?, phone = ?, pin = ?, data = ? WHERE id = ?`)
    .bind(merged.name ?? "", merged.phone ?? "", merged.pin ?? "", JSON.stringify(merged), id)
    .run();
  return merged;
}

/**
 * Replaces a staff member's borrow ledger and returns the updated record.
 * Everything else on the record (profile, PIN, assignments) is left untouched.
 */
export async function updateStaffBorrows(db: D1Database, id: string, borrows: StaffBorrow[]): Promise<StaffMember | null> {
  const existing = await getStaff(db, id);
  if (!existing) return null;
  const merged: StaffMember = { ...existing, borrows };
  await db.prepare(`UPDATE staff SET data = ? WHERE id = ?`).bind(JSON.stringify(merged), id).run();
  return merged;
}


export async function updateStaffLastSettlement(
  db: D1Database,
  id: string,
  lastSettlement: number
): Promise<StaffMember | null> {
  const existing = await getStaff(db, id);
  if (!existing) return null;
  const merged: StaffMember = { ...existing, lastSettlement };
  await db
    .prepare("UPDATE staff SET data = ? WHERE id = ?")
    .bind(JSON.stringify(merged), id)
    .run();
  return merged;
}

export async function updateStaffAssignments(db: D1Database, id: string, assignments: StaffMember["assignments"]): Promise<void> {
  const existing = await getStaff(db, id);
  if (!existing) return;
  const merged: StaffMember = { ...existing, assignments };
  await db.prepare(`UPDATE staff SET data = ? WHERE id = ?`).bind(JSON.stringify(merged), id).run();
}

/**
 * Keeps every staff member's `assignments` array in sync with a single order.
 *
 * For every staff member: drops any existing assignment record for this order,
 * then — if that staff member is currently assigned on the order — re-adds a
 * fresh record with the order's latest program/customer/amount/date.
 *
 * Call this after both creating AND updating an order, so re-assigning staff,
 * changing someone's amount, or removing a staff member from an order is
 * immediately reflected on the Staff page — not just at order-creation time.
 */
export async function syncStaffAssignmentsForOrder(db: D1Database, order: Order): Promise<void> {
  const allStaff = await listStaff(db);
  const assignedByStaffId = new Map((order.staffAssigned ?? []).map((a) => [a.staffId, a]));
  const customerName = (order.customer as { name?: string } | undefined)?.name ?? "";
  const program = order.program?.type || order.serviceType || "";
  const date = order.eventDate || order.createdAt;

  for (const staff of allStaff) {
    const existingAssignments = staff.assignments ?? [];
    const withoutThisOrder = existingAssignments.filter((a) => a.orderId !== order.id);
    const hadThisOrder = withoutThisOrder.length !== existingAssignments.length;
    const currentAssignment = assignedByStaffId.get(staff.id);

    // Nothing to change for this staff member: they weren't on this order before
    // and aren't on it now.
    if (!hadThisOrder && !currentAssignment) continue;

    const nextAssignments = currentAssignment
      ? [
          ...withoutThisOrder,
          {
            orderId: order.id,
            program,
            customerName,
            amount: currentAssignment.amount || "",
            date,
            // Carried over from the order so a re-sync never wipes them.
            paymentStatus: currentAssignment.paymentStatus === "paid" ? ("paid" as const) : ("due" as const),
            payments: currentAssignment.payments ?? [],
            settlementNumber: currentAssignment.settlementNumber,
            settledAt: currentAssignment.settledAt,
          },
        ]
      : withoutThisOrder;

    await updateStaffAssignments(db, staff.id, nextAssignments);
  }
}

/** Strips any assignment records referencing a deleted order, from every staff member. */
export async function removeOrderFromAllStaffAssignments(db: D1Database, orderId: string): Promise<void> {
  const allStaff = await listStaff(db);
  for (const staff of allStaff) {
    const existing = staff.assignments ?? [];
    const filtered = existing.filter((a) => a.orderId !== orderId);
    if (filtered.length !== existing.length) {
      await updateStaffAssignments(db, staff.id, filtered);
    }
  }
}
// ---------- auto rides ----------

export async function maxAutoRideSeq(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT MAX(CAST(SUBSTR(id, 7) AS INTEGER)) as maxSeq FROM auto_rides WHERE id LIKE 'VKMAR-%'")
    .first<{ maxSeq: number | null }>();
  return row?.maxSeq ?? null;
}

export async function listAutoRides(db: D1Database): Promise<AutoRide[]> {
  const { results } = await db
    .prepare("SELECT data FROM auto_rides ORDER BY date DESC, inserted_at DESC, rowid DESC")
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as AutoRide);
}

export async function getAutoRide(db: D1Database, id: string): Promise<AutoRide | null> {
  const row = await db.prepare("SELECT data FROM auto_rides WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as AutoRide) : null;
}

export async function insertAutoRide(db: D1Database, ride: AutoRide): Promise<void> {
  await db
    .prepare(
      `INSERT INTO auto_rides (id, customer_name, customer_phone, driver_assigned, date, status, payment_status, total_amount, advance_paid, due_amount, driver_pay, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      ride.id,
      ride.customerName ?? "",
      ride.customerPhone ?? "",
      ride.driverAssigned ?? "",
      ride.date ?? "",
      ride.status ?? "completed",
      ride.paymentStatus ?? "paid",
      ride.totalAmount ?? "0",
      ride.advancePaid ?? "0",
      ride.dueAmount ?? "0",
      ride.driverPay ?? "0",
      JSON.stringify(ride)
    )
    .run();
}

export async function updateAutoRide(db: D1Database, id: string, patch: Partial<AutoRide>): Promise<AutoRide | null> {
  const existing = await getAutoRide(db, id);
  if (!existing) return null;
  const merged: AutoRide = { ...existing, ...patch, id: existing.id };
  await db
    .prepare(
      `UPDATE auto_rides SET customer_name = ?, customer_phone = ?, driver_assigned = ?, date = ?, status = ?, payment_status = ?, total_amount = ?, advance_paid = ?, due_amount = ?, driver_pay = ?, data = ? WHERE id = ?`
    )
    .bind(
      merged.customerName ?? "",
      merged.customerPhone ?? "",
      merged.driverAssigned ?? "",
      merged.date ?? "",
      merged.status ?? "completed",
      merged.paymentStatus ?? "paid",
      merged.totalAmount ?? "0",
      merged.advancePaid ?? "0",
      merged.dueAmount ?? "0",
      merged.driverPay ?? "0",
      JSON.stringify(merged),
      id
    )
    .run();
  return merged;
}

export async function deleteAutoRide(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM auto_rides WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

// ---------- auto diesel ----------

export async function listAutoDiesel(db: D1Database): Promise<AutoDieselEntry[]> {
  const { results } = await db
    .prepare("SELECT data FROM auto_diesel ORDER BY date DESC, inserted_at DESC, rowid DESC")
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as AutoDieselEntry);
}

export async function getAutoDiesel(db: D1Database, id: string): Promise<AutoDieselEntry | null> {
  const row = await db.prepare("SELECT data FROM auto_diesel WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as AutoDieselEntry) : null;
}

export async function insertAutoDiesel(db: D1Database, entry: AutoDieselEntry): Promise<void> {
  await db
    .prepare(`INSERT INTO auto_diesel (id, date, total_amount, litres, filled_by_driver, data) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(
      entry.id,
      entry.date ?? "",
      entry.totalAmount ?? "0",
      entry.litres ?? "",
      entry.filledByDriver ?? "",
      JSON.stringify(entry)
    )
    .run();
}

export async function deleteAutoDiesel(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM auto_diesel WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

// ---------- auto driver payouts ----------

export async function listAutoDriverPayouts(db: D1Database): Promise<AutoDriverPayout[]> {
  const { results } = await db
    .prepare("SELECT data FROM auto_driver_payouts ORDER BY date DESC, inserted_at DESC, rowid DESC")
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as AutoDriverPayout);
}

export async function insertAutoDriverPayout(db: D1Database, payout: AutoDriverPayout): Promise<void> {
  await db
    .prepare(`INSERT INTO auto_driver_payouts (id, driver_name, amount, date, data) VALUES (?, ?, ?, ?, ?)`)
    .bind(payout.id, payout.driverName ?? "", payout.amount ?? "0", payout.date ?? "", JSON.stringify(payout))
    .run();
}

export async function deleteAutoDriverPayout(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM auto_driver_payouts WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

// ---------- auto driver borrows ----------

export async function listAutoDriverBorrows(db: D1Database): Promise<AutoDriverBorrow[]> {
  const { results } = await db
    .prepare("SELECT data FROM auto_driver_borrows ORDER BY date DESC, inserted_at DESC, rowid DESC")
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as AutoDriverBorrow);
}

export async function insertAutoDriverBorrow(db: D1Database, borrow: AutoDriverBorrow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO auto_driver_borrows (id, driver_name, amount, date, payment_status, reason, data) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      borrow.id,
      borrow.driverName ?? "",
      borrow.amount ?? "0",
      borrow.date ?? "",
      borrow.paymentStatus ?? "due",
      borrow.reason ?? "",
      JSON.stringify(borrow)
    )
    .run();
}

export async function updateAutoDriverBorrow(
  db: D1Database,
  id: string,
  patch: Partial<AutoDriverBorrow>
): Promise<AutoDriverBorrow | null> {
  const row = await db.prepare("SELECT data FROM auto_driver_borrows WHERE id = ?").bind(id).first<{ data: string }>();
  if (!row) return null;
  const existing = JSON.parse(row.data) as AutoDriverBorrow;
  const merged: AutoDriverBorrow = { ...existing, ...patch, id: existing.id };
  await db
    .prepare(
      `UPDATE auto_driver_borrows SET driver_name = ?, amount = ?, date = ?, payment_status = ?, reason = ?, data = ? WHERE id = ?`
    )
    .bind(
      merged.driverName ?? "",
      merged.amount ?? "0",
      merged.date ?? "",
      merged.paymentStatus ?? "due",
      merged.reason ?? "",
      JSON.stringify(merged),
      id
    )
    .run();
  return merged;
}

export async function deleteAutoDriverBorrow(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM auto_driver_borrows WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

// ---------- auto drivers ----------

export async function listAutoDrivers(db: D1Database): Promise<AutoDriver[]> {
  const { results } = await db
    .prepare("SELECT data FROM auto_drivers ORDER BY inserted_at ASC, rowid ASC")
    .all<{ data: string }>();
  return results.map((r) => JSON.parse(r.data) as AutoDriver);
}

export async function insertAutoDriver(db: D1Database, driver: AutoDriver): Promise<void> {
  await db
    .prepare(`INSERT INTO auto_drivers (id, name, phone, pin, data) VALUES (?, ?, ?, ?, ?)`)
    .bind(driver.id, driver.name ?? "", driver.phone ?? "", driver.pin ?? "", JSON.stringify(driver))
    .run();
}

export async function updateAutoDriver(
  db: D1Database,
  id: string,
  patch: Partial<AutoDriver>
): Promise<AutoDriver | null> {
  const row = await db.prepare("SELECT data FROM auto_drivers WHERE id = ?").bind(id).first<{ data: string }>();
  if (!row) return null;
  const existing = JSON.parse(row.data) as AutoDriver;
  const merged: AutoDriver = { ...existing, ...patch, id: existing.id };
  await db
    .prepare(`UPDATE auto_drivers SET name = ?, phone = ?, pin = ?, data = ? WHERE id = ?`)
    .bind(merged.name ?? "", merged.phone ?? "", merged.pin ?? "", JSON.stringify(merged), id)
    .run();
  return merged;
}

export async function deleteAutoDriver(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM auto_drivers WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function getDriverByPhone(db: D1Database, phone: string): Promise<AutoDriver | null> {
  const normalized = (phone || "").trim();
  if (!normalized) return null;
  const row = await db
    .prepare("SELECT data FROM auto_drivers WHERE phone = ? LIMIT 1")
    .bind(normalized)
    .first<{ data: string }>();
  return row ? (JSON.parse(row.data) as AutoDriver) : null;
}

export async function getDriverById(db: D1Database, id: string): Promise<AutoDriver | null> {
  const row = await db.prepare("SELECT data FROM auto_drivers WHERE id = ? LIMIT 1").bind(id).first<{ data: string }>();
  return row ? (JSON.parse(row.data) as AutoDriver) : null;
}

export async function updateAutoDiesel(
  db: D1Database,
  id: string,
  patch: Partial<AutoDieselEntry>
): Promise<AutoDieselEntry | null> {
  const row = await db.prepare("SELECT data FROM auto_diesel WHERE id = ?").bind(id).first<{ data: string }>();
  if (!row) return null;
  const existing = JSON.parse(row.data) as AutoDieselEntry;
  const merged: AutoDieselEntry = { ...existing, ...patch, id: existing.id };
  await db
    .prepare(
      "UPDATE auto_diesel SET date = ?, total_amount = ?, litres = ?, filled_by_driver = ?, data = ? WHERE id = ?"
    )
    .bind(
      merged.date ?? "",
      merged.totalAmount ?? "0",
      merged.litres ?? "",
      merged.filledByDriver ?? "",
      JSON.stringify(merged),
      id
    )
    .run();
  return merged;
}
