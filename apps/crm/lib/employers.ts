export type EmployerStatus = "prospect" | "active" | "inactive";
export type Contact = {
  id: string; employerId: string; fullName: string; roleTitle: string | null; email: string | null; phone: string | null;
  isPrimary: boolean; verified: boolean; archivedAt: string | null; createdAt: string; updatedAt: string; version: number;
};
export type Employer = {
  id: string; legalEntityId: string; name: string; country: string; city: string | null; industry: string | null;
  website: string | null; registrationNo: string | null; notes: string | null; status: EmployerStatus;
  creatorUserId: string; ownerUserId: string | null; assigneeUserId: string | null;
  archivedAt: string | null; createdAt: string; updatedAt: string; version: number; contactCount?: number;
};
export type EmployerDetail = Employer & { contacts: Contact[] };
export type EmployerPage = { items: Employer[]; total: number; nextCursor: string | null };

/** Countries offered in the picker (where we recruit from or for). The API accepts any ISO 3166-1 alpha-2 code. */
export const COUNTRIES = [
  "AL", "AT", "BE", "BG", "CA", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GB", "GR", "HR", "HU", "IE", "IT",
  "LT", "LU", "LV", "MT", "NL", "NO", "PL", "PT", "RO", "RS", "SE", "SI", "SK", "AE", "QA", "SA", "TN", "DZ", "MA", "EG", "LY", "TR", "US",
] as const;

export function countryName(code: string, locale: string): string {
  try { return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code; } catch { return code; }
}
export const sortedCountries = (locale: string) =>
  [...COUNTRIES].map((c) => ({ code: c, name: countryName(c, locale) })).sort((a, b) => a.name.localeCompare(b.name, locale));

export const statusTone = (s: EmployerStatus) => (s === "active" ? "success" : s === "inactive" ? "neutral" : "info") as "success" | "neutral" | "info";
