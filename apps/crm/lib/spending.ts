// Spending, salaries and reports (item 6). Amounts are decimal strings from the server and are never added across currencies.

export type ExpenseStatus = "recorded" | "confirmed" | "reversed" | "discarded";
export type ExpenseCategory = { id: string; name: string; accountId: string; account: string; isSalary: boolean; active: boolean };
export type Expense = {
  id: string; number: string | null; status: ExpenseStatus; spendDate: string; categoryId: string; category: string; isSalary: boolean;
  currency: string; amount: string; cashAccountId: string; cashBox: string; paidTo: string | null; description: string; reference: string | null;
  staff: { id: string; name: string } | null; salaryMonth: string | null; reason: string | null;
  createdBy: { id: string; name: string }; createdAt: string; confirmedBy: { id: string; name: string } | null; confirmedAt: string | null; version: number;
};
export type SalaryLine = { userId: string; name: string; monthlyAmount: string; currency: string; paid: string; pending: string; remaining: string };
export type SalarySheet = { month: string; items: SalaryLine[]; staff: { id: string; name: string }[] };
export type ReportPeriod = "day" | "week" | "month";
export type Report = {
  period: ReportPeriod; from: string; to: string;
  totals: { currency: string; moneyIn: string; moneyOut: string; net: string; pendingIn: string; pendingOut: string }[];
  byCategory: { category: string; currency: string; amount: string }[];
  byCashBox: { cashBox: string; currency: string; moneyIn: string; moneyOut: string }[];
  activity: { newCandidates: number; serviceRequests: number; travelled: number };
  byStaff: { name: string; candidates: number; moneyRecorded: number }[];
};

/** Tirana calendar day / month today. */
export const tiranaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tirane" }).format(new Date());
export const thisMonth = () => tiranaToday().slice(0, 7);
export const monthEnd = (m: string) => {
  const d = new Date(`${m}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
};
