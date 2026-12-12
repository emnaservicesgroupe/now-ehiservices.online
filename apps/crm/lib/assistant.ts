import { normalizeDigits } from "@globe-bridge/normalize";
import { emptyDraft, type Draft, type Sex } from "./candidates";

/**
 * The candidate assistant's logic, with no screen in it: the server reads each dropped file into a `Reading`; these functions merge the
 * readings and the few things the person typed into ONE draft, decide where each file would be stored, and list the contacts to add.
 * Nothing here talks to the server, and nothing is ever created from it without the person pressing the button.
 *
 * Trust, in plain words (the same rule as the rest of the project):
 *   typed      the person's own words - they always win;
 *   checked    a passport value that a printed check digit confirmed;
 *   unverified whatever a machine read from a picture - shown with a "please check" badge, never presented as a fact.
 */

export type FileKind = "passport" | "birth_certificate" | "cv" | "photo" | "document";
export type Trust = "checked" | "unverified";
export type HintField = "givenNames" | "familyName" | "sex" | "dateOfBirth" | "nationality" | "passportNumber" | "passportExpiry" | "passportCountry" | "profession";
export type Hint = { field: HintField; value: string; trust: Trust; source: "passport_zone" | "printed_label" | "text_pattern" };
export type ContentType = "application/pdf" | "image/jpeg" | "image/png";
export type Reading = {
  file: { name: string; bytes: number; contentType: ContentType };
  kind: FileKind;
  engine: string;
  verified: boolean;
  hints: Hint[];
  parents: Array<{ who: "father" | "mother"; value: string }>;
  emails: string[];
  phones: string[];
  problems: string[];
};

/** What the person typed beside the files. */
export type Typed = { email: string; phone: string; whatsappSame: boolean; profession: string; destinationCountry: string };
export const emptyTyped = (): Typed => ({ email: "", phone: "", whatsappSame: false, profession: "", destinationCountry: "" });

export type FoundValue = { value: string; trust: Trust | "typed"; from: string };
export type Conflict = { field: keyof Draft; kept: FoundValue; other: FoundValue };
export type PassportPlan = { number: string; issuingCountry: string; expiryDate: string };
export type Note = { code: "nationality_not_listed" | "destination_not_listed"; value: string };

export type Lists = { nationalities: readonly string[]; destinations: readonly string[] };

const rank = (v: { trust: Trust | "typed"; source?: Hint["source"] }) => (v.trust === "typed" ? 4 : v.trust === "checked" ? 3 : v.source === "passport_zone" ? 2 : 1);
/** "Éléra Ben-Ali" and "ELERA BEN ALI" are the same name for the purpose of noticing a disagreement between two files. */
export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();

/** A parent's name as printed on a certificate, split into the two I-Form boxes. The family name is taken off the end ONLY when it is the
 *  candidate's own family name (the usual case, and the only one that is not a guess); otherwise the whole text goes in "given names" for the
 *  person to split. Nothing is dropped. */
export function splitParent(value: string, candidateFamily: string): { given: string; family: string } {
  const text = value.replace(/\s+/g, " ").trim();
  const tokens = text.split(" ");
  const fam = candidateFamily.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (fam.length > 0 && tokens.length > fam.length) {
    const tail = tokens.slice(-fam.length);
    if (tail.every((t, i) => fold(t) === fold(fam[i]!))) return { given: tokens.slice(0, -fam.length).join(" "), family: tail.join(" ") };
  }
  return { given: text, family: "" };
}

const FIELD_OF: Partial<Record<HintField, keyof Draft>> = {
  givenNames: "givenNames", familyName: "familyName", sex: "sex", dateOfBirth: "dateOfBirth", nationality: "nationality", passportExpiry: "passportExpiry", profession: "profession",
};

export type BuiltDraft = { draft: Draft; found: Partial<Record<keyof Draft, FoundValue>>; conflicts: Conflict[]; notes: Note[]; passport: PassportPlan | null };

/** One draft out of all the readings. For every field the most trustworthy value wins; where two files disagree the other value is reported. */
export function buildDraft(readings: Reading[], typed: Typed, lists: Lists): BuiltDraft {
  const draft = emptyDraft();
  const found: BuiltDraft["found"] = {};
  const conflicts: Conflict[] = [];
  const notes: Note[] = [];
  const best: Partial<Record<keyof Draft, { v: FoundValue; r: number }>> = {};

  const offer = (key: keyof Draft, v: FoundValue, r: number) => {
    const cur = best[key];
    if (!cur) { best[key] = { v, r }; return; }
    if (fold(cur.v.value) !== fold(v.value)) {
      // The weaker value is the one reported; ties keep the first file the person dropped.
      if (r > cur.r) { conflicts.push({ field: key, kept: v, other: cur.v }); best[key] = { v, r }; } else conflicts.push({ field: key, kept: cur.v, other: v });
    } else if (r > cur.r) best[key] = { v, r };
  };

  for (const rd of readings) {
    for (const h of rd.hints) {
      const key = FIELD_OF[h.field];
      if (!key) continue;
      let value = h.value;
      if (key === "nationality") {
        value = value.toUpperCase();
        if (!lists.nationalities.includes(value)) { notes.push({ code: "nationality_not_listed", value }); continue; }
      }
      if (key === "sex" && value !== "male" && value !== "female") continue;
      offer(key, { value, trust: h.trust, from: rd.file.name }, rank(h));
    }
  }

  // The person's own words come first.
  if (typed.profession.trim()) offer("profession", { value: typed.profession.trim(), trust: "typed", from: "typed" }, 4);
  if (typed.destinationCountry) {
    if (lists.destinations.includes(typed.destinationCountry)) offer("destinationCountry", { value: typed.destinationCountry, trust: "typed", from: "typed" }, 4);
    else notes.push({ code: "destination_not_listed", value: typed.destinationCountry });
  }

  for (const k of Object.keys(best) as Array<keyof Draft>) {
    const b = best[k]!;
    (draft as Record<keyof Draft, string>)[k] = b.v.value;
    found[k] = b.v;
  }
  draft.sex = (draft.sex || "unknown") as Sex;

  // Parents: from the first birth certificate that names them. Always "unverified": a certificate is a picture (often a photocopy).
  for (const rd of readings.filter((r) => r.kind === "birth_certificate")) {
    for (const p of rd.parents) {
      const { given, family } = splitParent(p.value, draft.familyName);
      const gk = p.who === "father" ? "fatherGivenNames" : "motherGivenNames";
      const fk = p.who === "father" ? "fatherFamilyName" : "motherFamilyName";
      if (draft[gk]) continue;
      draft[gk] = given; found[gk] = { value: given, trust: "unverified", from: rd.file.name };
      if (family) { draft[fk] = family; found[fk] = { value: family, trust: "unverified", from: rd.file.name }; }
    }
  }

  // The passport record is kept only when the printed digits confirmed both the number and the expiry date: nothing else is stored as a passport.
  let passport: PassportPlan | null = null;
  for (const rd of readings.filter((r) => r.kind === "passport")) {
    const get = (f: HintField) => rd.hints.find((h) => h.field === f);
    const number = get("passportNumber"), expiry = get("passportExpiry"), country = get("passportCountry");
    if (number?.trust === "checked" && expiry?.trust === "checked" && country?.value && /^[A-Za-z]{2}$/.test(country.value)) {
      passport = { number: number.value, issuingCountry: country.value.toUpperCase(), expiryDate: expiry.value };
      break;
    }
  }
  return { draft, found, conflicts, notes, passport };
}

/** The badge the screen shows next to a field: where the value came from, or "edited" once the person changed it. */
export type FieldState = "typed" | "checked" | "unverified" | "edited" | "empty";
export function fieldState(found: FoundValue | undefined, current: string): FieldState {
  if (!found) return current.trim() ? "edited" : "empty";
  if (fold(found.value) !== fold(current)) return "edited";
  return found.trust;
}

/** What may be created for a candidate: the two names are the only fields the server insists on. */
export const canCreate = (d: Draft) => d.givenNames.trim() !== "" && d.familyName.trim() !== "";

// ---- where each file would go ----

/** The document kinds the server accepts, in the order the pick-list shows them. */
export const DOC_KINDS = ["passport_scan", "birth_certificate", "cv", "national_id", "residence_permit", "visa", "driving_licence", "diploma", "experience_certificate", "professional_certificate", "employment_contract", "insurance", "ican", "other"] as const;
export type DocKind = (typeof DOC_KINDS)[number];
export type Choice = "auto" | "skip" | "photo" | DocKind;
export type Storage = { as: "photo" } | { as: "document"; kind: DocKind } | { as: "skip"; reason: "passport_pdf_only" | "photo_needs_image" | "second_photo" | "user_skipped" };

const AUTO: Record<FileKind, Exclude<Choice, "auto">> = { passport: "passport_scan", birth_certificate: "birth_certificate", cv: "cv", photo: "photo", document: "other" };

/** Decide, for every dropped file in order, whether it becomes the candidate's photo, a document, or is not stored (and why). One photo only. */
export function planStorage(readings: Reading[], choices: Record<number, Choice | undefined> = {}): Storage[] {
  let photoTaken = false;
  return readings.map((r, i) => {
    const chosen = choices[i];
    const pick: Exclude<Choice, "auto"> = chosen && chosen !== "auto" ? chosen : AUTO[r.kind];
    if (pick === "skip") return { as: "skip", reason: "user_skipped" } as const;
    if (pick === "photo") {
      if (r.file.contentType === "application/pdf") return { as: "skip", reason: "photo_needs_image" } as const;
      if (photoTaken) return { as: "skip", reason: "second_photo" } as const;
      photoTaken = true;
      return { as: "photo" } as const;
    }
    // A passport must be a scanned PDF (the owner's rule): a picture of a passport is read for the draft, and not stored.
    if (pick === "passport_scan" && r.file.contentType !== "application/pdf") return { as: "skip", reason: "passport_pdf_only" } as const;
    return { as: "document", kind: pick } as const;
  });
}

// ---- contacts ----

export type ContactKind = "email" | "phone" | "whatsapp";
export type ContactPlan = { id: string; kind: ContactKind; value: string; source: "typed" | "file"; from: string; selected: boolean; isPrimary: boolean };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const cleanEmail = (v: string): string | null => { const s = normalizeDigits(v).trim().toLowerCase(); return s.length <= 254 && EMAIL.test(s) ? s : null; };
/** A phone number as typed, in any digits; 8 to 15 digits, an optional leading + (00 means +). Local-format numbers are kept as typed, never guessed at. */
export function cleanPhone(v: string): string | null {
  const s = normalizeDigits(v).trim();
  if (!/^[+\d][\d\s().-]*$/.test(s)) return null;
  const digits = s.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return null;
  if (s.startsWith("00")) return `+${digits.slice(2)}`;
  return s.startsWith("+") ? `+${digits}` : digits;
}
export const typedErrors = (t: Typed): { email?: true; phone?: true } => ({
  ...(t.email.trim() && !cleanEmail(t.email) ? { email: true as const } : {}),
  ...(t.phone.trim() && !cleanPhone(t.phone) ? { phone: true as const } : {}),
});

/** The contacts to add: what was typed (selected), and what the files contained (offered, not selected: a CV's number is only a hint). */
export function planContacts(typed: Typed, readings: Reading[]): ContactPlan[] {
  const out: ContactPlan[] = [];
  const seen = new Set<string>();
  const add = (kind: ContactKind, value: string, source: "typed" | "file", from: string) => {
    const key = `${kind}:${value.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    const first = !out.some((c) => c.kind === kind && c.selected);
    out.push({ id: key, kind, value, source, from, selected: source === "typed", isPrimary: source === "typed" && first });
  };
  const e = cleanEmail(typed.email), p = cleanPhone(typed.phone);
  if (e) add("email", e, "typed", "typed");
  if (p) { add("phone", p, "typed", "typed"); if (typed.whatsappSame) add("whatsapp", p, "typed", "typed"); }
  for (const r of readings) {
    for (const m of r.emails) { const v = cleanEmail(m); if (v) add("email", v, "file", r.file.name); }
    for (const m of r.phones) { const v = cleanPhone(m); if (v) add("phone", v, "file", r.file.name); }
  }
  return out;
}

/** Sequential, polite limits for the screen: the OCR engine is heavy, so files are read one at a time. */
export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const isVideo = (f: { type: string; name: string }) => f.type.startsWith("video/") || /\.(mp4|mov|m4v|avi|mkv|webm|3gp)$/i.test(f.name);
