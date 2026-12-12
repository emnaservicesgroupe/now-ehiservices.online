import { z } from "zod";
import { normalizeDigits, parseFlexibleDate } from "@globe-bridge/normalize";

// What a public application must contain, per route. ONE place: the API checks it when the applicant submits, and the website form
// reads the same list from GET /api/v1/public/application-requirements, so the screen and the server can never disagree.
// Limits, said plainly: the lists are fixed defaults. An administrator-managed checklist per job and country is not built yet, and
// videos (work / introduction) are not collected here because video upload does not exist yet.

export const APPLICATION_ROUTES = ["albania_inside", "albania_abroad", "romania", "canada_job_search", "tourist_visa"] as const;
export type ApplicationRoute = (typeof APPLICATION_ROUTES)[number];

export const DOC_KINDS = ["passport_scan", "cv", "photo", "birth_certificate", "diploma", "experience_certificate", "professional_certificate", "residence_permit"] as const;
export type DocKind = (typeof DOC_KINDS)[number];

/** What each kind accepts (decided from the file's bytes, never its name). A passport is a scanned PDF only (owner's rule). */
export const DOC_ACCEPTS: Record<DocKind, readonly ("pdf" | "jpg" | "png")[]> = {
  passport_scan: ["pdf"], photo: ["jpg", "png"],
  cv: ["pdf", "jpg", "png"], birth_certificate: ["pdf", "jpg", "png"], diploma: ["pdf", "jpg", "png"],
  experience_certificate: ["pdf", "jpg", "png"], professional_certificate: ["pdf", "jpg", "png"], residence_permit: ["pdf", "jpg", "png"],
};
const TYPE_EXT = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" } as const;
export const typeAllowedFor = (kind: DocKind, contentType: keyof typeof TYPE_EXT): boolean => (DOC_ACCEPTS[kind] as readonly string[]).includes(TYPE_EXT[contentType]);

const BASE_FIELDS = ["givenNames", "familyName", "dateOfBirth", "nationality", "residenceCountry", "phone", "email"] as const;
const REQUIRED_FIELDS: Record<ApplicationRoute, readonly string[]> = {
  albania_inside: [...BASE_FIELDS, "profession", "fatherGivenNames", "motherGivenNames"],
  albania_abroad: [...BASE_FIELDS, "profession", "fatherGivenNames", "motherGivenNames"],
  romania: [...BASE_FIELDS, "profession"],
  canada_job_search: [...BASE_FIELDS, "profession", "cvLanguage"],
  tourist_visa: [...BASE_FIELDS, "destinationCountry"],
};
const OPTIONAL_FIELDS = ["sex", "yearsExperience", "message", "profession", "fatherGivenNames", "motherGivenNames", "destinationCountry", "cvLanguage"] as const;
const REQUIRED_DOCS: Record<ApplicationRoute, readonly DocKind[]> = {
  albania_inside: ["passport_scan", "cv", "photo"],
  albania_abroad: ["passport_scan", "cv", "photo"],
  romania: ["passport_scan", "cv"],
  canada_job_search: ["cv"], // a first job-search request does not need immigration papers
  tourist_visa: ["passport_scan"],
};

export function requirementsFor(route: ApplicationRoute) {
  const req = REQUIRED_FIELDS[route];
  const docs = REQUIRED_DOCS[route];
  return {
    route,
    fields: [
      ...req.map((name) => ({ name, required: true })),
      ...OPTIONAL_FIELDS.filter((n) => !req.includes(n)).map((name) => ({ name, required: false })),
    ],
    documents: DOC_KINDS.map((kind) => ({ kind, required: docs.includes(kind), accepts: DOC_ACCEPTS[kind] })),
  };
}

// ── the answers themselves ───────────────────────────────────────────────────────────────────────────────────────────────────
const blank = <T extends z.ZodType>(s: T) => s.optional().or(z.literal(""));
const iso2 = z.string().trim().regex(/^[A-Z]{2}$/, "use a two-letter country code");
const isRealDate = (v: string) => { const d = new Date(`${v}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; };
const name = z.string().trim().min(1).max(80);

/** What a draft may hold. Every field is optional while drafting; completeness is checked at submit. Unknown fields are refused. */
export const draftData = z.strictObject({
  givenNames: blank(name), familyName: blank(name),
  dateOfBirth: blank(z.preprocess((v) => (typeof v === "string" ? parseFlexibleDate(v) ?? v : v), z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDate, "must be a real date"))),
  sex: blank(z.enum(["male", "female"])),
  nationality: blank(iso2), residenceCountry: blank(iso2), destinationCountry: blank(iso2),
  phone: blank(z.preprocess((v) => (typeof v === "string" ? normalizeDigits(v) : v), z.string().trim().regex(/^\+?[0-9 ()-]{6,24}$/, "invalid phone"))),
  email: blank(z.string().trim().max(254).pipe(z.email())),
  profession: blank(z.string().trim().min(1).max(120)),
  yearsExperience: z.number().int().min(0).max(60).optional(),
  fatherGivenNames: blank(name), motherGivenNames: blank(name),
  cvLanguage: blank(z.enum(["en", "fr"])),
  message: blank(z.string().trim().max(700)),
});
export type DraftData = z.infer<typeof draftData>;

/** Drop empty answers so "not filled in" is always the same thing: the key is absent. */
export const cleanData = (d: DraftData): Record<string, string | number> =>
  Object.fromEntries(Object.entries(d).filter(([, v]) => v !== "" && v !== undefined)) as Record<string, string | number>;

const ageYears = (dob: string, today: string): number => {
  const [y, m, d] = dob.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = today.split("-").map(Number) as [number, number, number];
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
};

export type Missing = { fields: string[]; documents: string[]; invalid: string[] };
export const isComplete = (m: Missing) => m.fields.length === 0 && m.documents.length === 0 && m.invalid.length === 0;

/** What is still missing or wrong, for the applicant's list and for the final server check. `today` is a YYYY-MM-DD in the business time zone. */
export function missingFor(route: ApplicationRoute, data: Record<string, unknown>, docKinds: readonly string[], today: string): Missing {
  const present = (k: string) => data[k] !== undefined && data[k] !== null && data[k] !== "";
  const fields = REQUIRED_FIELDS[route].filter((k) => !present(k));
  const documents = REQUIRED_DOCS[route].filter((k) => !docKinds.includes(k));
  const invalid: string[] = [];
  const dob = data["dateOfBirth"];
  if (typeof dob === "string" && isRealDate(dob)) {
    const age = ageYears(dob, today);
    if (age < 16 || age > 80) invalid.push("dateOfBirth"); // outside the working-age range this service handles
  }
  return { fields: [...fields], documents: [...documents], invalid };
}
