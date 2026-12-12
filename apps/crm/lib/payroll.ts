// Commissions, advances, payroll and the people report (Phase G). Amounts are decimal strings from the server and are never added
// across currencies.

export type Rule = {
  id: string; name: string; method: "percent" | "fixed"; basis: "sale_price" | "collected" | "margin" | null; percent: string | null;
  fixedAmount: string | null; fixedCurrency: string | null; userId: string | null; userName: string | null; serviceId: string | null; serviceName: string | null;
  triggerEvent: string; note: string | null; retired: boolean; createdAt: string;
};
export type CommissionStatus = "pending" | "approved" | "paid" | "cancelled";
export type Commission = {
  id: string; orderId: string; orderNumber: string; user: { id: string; name: string }; ruleName: string; method: "percent" | "fixed";
  basis: "sale_price" | "collected" | "margin" | null; percent: string | null; basisAmount: string | null; costAmount: string | null; currency: string;
  amount: string; status: CommissionStatus; payrollMonth: string | null; note: string | null; cancelReason: string | null; orderCancelled: boolean;
  createdAt: string; approvedAt: string | null; paidAt: string | null; version: number;
};
export type Repayment = { id: string; amount: string; method: "payroll" | "cash"; payrollMonth: string | null; repaidOn: string; note: string | null };
export type Advance = {
  id: string; user: { id: string; name: string }; amount: string; currency: string; givenOn: string; reason: string; expenseId: string | null;
  cancelled: boolean; cancelReason: string | null; balance: string; version: number; repayments: Repayment[];
};
export type PayrollLine = {
  userId: string; name: string; currency: string; base: string; commissions: string; deductions: string; net: string; paid: string; pending: string;
  remaining: string; commissionCount: number; advanceBalance: string;
};
export type OrderOption = {
  id: string; number: string; fileNo: string; price: string; currency: string; serviceId: string; serviceName: string;
  responsible: { id: string; name: string }; liveCommissions: number;
};
export type PeopleRow = {
  departmentId: string | null; department: string | null; userId: string; name: string; currency: string; orders: number;
  saleTotal: string; collected: string; commissions: string; collectedLessCommissions: string;
};
export type DepartmentRow = {
  departmentId: string | null; department: string | null; currency: string; orders: number; saleTotal: string; collected: string;
  commissions: string; collectedLessCommissions: string;
};
export type PeopleReport = { from: string; to: string; people: PeopleRow[]; departments: DepartmentRow[]; note: string };

export const CURRENCIES = ["EUR", "TND", "ALL", "CAD", "USD"] as const;
