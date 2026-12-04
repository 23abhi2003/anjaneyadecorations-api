// Mirrors the frontend's lib/types.ts. Kept as `any`-friendly JSON blobs on
// purpose — the Worker's job is to persist/retrieve these records, not to
// re-validate every nested field. Basic shape checks happen in index.ts.

export interface HasId {
  id: string;
  [key: string]: unknown;
}

export type Role = "owner" | "staff" | "driver";

export type CompletionStatus = "pending" | "completed";

/** Has the owner fully settled what this staff member is owed for one job? */
export type StaffPaymentStatus = "due" | "paid";

/** One advance the owner handed to a staff member before the final settlement. */
export interface StaffPayment {
  id: string;
  /** Rupees, as a string (like every other amount in the app). */
  amount: string;
  /** YYYY-MM-DD */
  date: string;
  /** "UPI" | "Cash" | "Other" */
  mode: string;
  note: string;
  createdAt?: string;
}

/**
 * Money a staff member borrowed from the owner. Unlike `StaffPayment` (an
 * advance against ONE order), a borrow belongs to the staff member as a whole:
 * it is deducted from the total of ALL their assigned orders.
 * remaining = sum(assignment amounts) - sum(borrows)
 */
export type StaffBorrowStatus = "due" | "paid" | "settled";

export interface StaffBorrow {
  id: string;
  /** Rupees, as a string (like every other amount in the app). */
  amount: string;
  /** YYYY-MM-DD — the day the money was handed over. */
  date: string;
  /** Why they borrowed it. */
  reason: string;
  paymentStatus?: StaffBorrowStatus;
  settlementNumber?: number;
  settledAt?: string;
  createdAt?: string;
}

/** One entry of `order.staffAssigned[]`. */
export interface StaffAssigned {
  staffId: string;
  name: string;
  amount: string;
  /** Server-owned. Missing on older orders -> treated as "due". */
  paymentStatus?: StaffPaymentStatus;
  /** Server-owned advance ledger. Missing on older orders -> []. */
  payments?: StaffPayment[];
  settlementNumber?: number;
  settledAt?: string;
}

export type Order = HasId & {
  customer?: { name?: string; phone?: string; [k: string]: unknown };
  eventDate?: string | null;
  status?: "pending" | "confirmed" | "completed";
  /** Has the physical order (tent/decoration work) been completed? */
  orderCompletionStatus?: CompletionStatus;
  /** Has the invoice been paid in full? Owner-managed. */
  paymentCompletionStatus?: CompletionStatus;
  createdAt?: string;
  staffAssigned?: StaffAssigned[];
  program?: { type?: string; name?: string; imageUrl?: string };
  serviceType?: string;
  invoice?: { totalAmount?: string; advancePaid?: string; dueAmount?: string; paymentType?: string };
};

export type Customer = HasId & {
  name?: string;
  phone?: string;
  type?: "new" | "older";
  /** Who referred this customer (free text). */
  referredBy?: string;
};

export type StaffMember = HasId & {
  name?: string;
  phone?: string;
  /** 4-digit login PIN. Never echoed back in list/get responses. */
  pin?: string;
  /** Server-owned borrow ledger. Missing on older staff records -> []. */
  lastSettlement?: number;
  borrows?: StaffBorrow[];
  assignments?: Array<{
    orderId: string;
    program: string;
    customerName: string;
    amount: string;
    date?: string;
    paymentStatus?: StaffPaymentStatus;
    payments?: StaffPayment[];
    settlementNumber?: number;
    settledAt?: string;
  }>;
};

/** What an investment was made toward. */
export type InvestmentCategory = "decoration" | "tenthouse" | "lighting" | "dj" | "food" | "flowers" | "others";

export type Investment = HasId & {
  /** Free-text description of what was invested in, e.g. "New DJ speakers". */
  name?: string;
  category?: InvestmentCategory;
  /** Rupees, as a string (like every other amount in the app). */
  amount?: string;
  /** YYYY-MM-DD — the day the money was spent. */
  date?: string;
  createdAt?: string;
};

export type BusinessBorrowStatus = "due" | "paid" | "completed";

export type BusinessBorrow = HasId & {
  /** Borrow item name, e.g. "LED lights" or "Cash". */
  itemName?: string;
  /** Person name involved in the borrow. */
  personName?: string;
  /** Mobile number of the person involved. */
  personPhone?: string;
  category?: InvestmentCategory;
  /** Rupees, as a string (optional). */
  amount?: string;
  /** YYYY-MM-DD — the day of the borrow. */
  date?: string;
  /** Whether the borrow is due, paid, or completed. */
  status?: BusinessBorrowStatus;
  createdAt?: string;
};

export type Bindings = {
  DB: D1Database;
  ALLOWED_ORIGINS?: string;
  /** Owner login credentials (phone + 4-digit PIN). Set via `wrangler secret put` in production. */
  OWNER_PHONE?: string;
  OWNER_PIN?: string;
};

export type AutoRideStatus = "completed" | "scheduled" | "cancelled";
export type AutoRidePaymentStatus = "paid" | "due";

export type AutoRide = HasId & {
  customerName?: string;
  customerPhone?: string;
  driverAssigned?: string;
  date?: string;
  pickupLocation?: string;
  dropLocation?: string;
  totalAmount?: string;
  advancePaid?: string;
  dueAmount?: string;
  driverPay?: string;
  status?: AutoRideStatus;
  paymentStatus?: AutoRidePaymentStatus;
  reason?: string;
  dieselId?: string;
  notes?: string;
  createdAt?: string;
};

export type AutoDieselEntry = HasId & {
  date?: string;
  type?: "diesel" | "repair";
  litres?: string;
  totalAmount?: string;
  filledByDriver?: string;
  stationOrVehicle?: string;
  repairItem?: string;
  reason?: string;
  rideIds?: string[];
  notes?: string;
  createdAt?: string;
};

export type AutoDriverPayout = HasId & {
  driverName?: string;
  amount?: string;
  date?: string;
  mode?: string;
  note?: string;
  createdAt?: string;
};

export interface AutoDriverBorrow {
  id: string;
  driverName: string;
  amount: string;
  date: string;
  reason: string;
  paymentStatus: StaffPaymentStatus;
  createdAt?: string;
}

export interface AutoDriver {
  id: string;
  name: string;
  phone: string;
  pin?: string;
  createdAt?: string;
}
