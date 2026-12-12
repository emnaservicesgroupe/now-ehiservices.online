/**
 * Reading the machine-readable zone (MRZ) of a passport: the two lines of 44 characters printed at the bottom of the data page (ICAO 9303, "TD3").
 *
 * This is a plain, deterministic reader. It uses no model and no network, and it is NOT an image reader: someone (or a scanner's OCR) has to
 * type or paste the two lines. What it adds is the passport's own arithmetic: every check digit is recomputed, and a field whose check digit
 * fails is reported as "failed" so that nothing downstream treats it as read correctly.
 *
 * Nothing here decides what goes into a file. The caller compares the result with what a person already entered and only ever offers to
 * fill what is empty (see apps/api/src/intake.ts).
 */

export type MrzCheck = "ok" | "failed" | "absent";

export interface MrzFields {
  documentCode: string;
  /** Issuing state, 3 letters as printed (ICAO code, not always ISO: Kosovo prints RKS or XKX). */
  issuingState: string;
  /** Surname(s) and given name(s) as printed: capital Latin letters only, accents and Arabic script are not representable. */
  surname: string;
  givenNames: string;
  passportNumber: string;
  /** Nationality, 3 letters as printed. */
  nationality: string;
  /** ISO dates, or null when the six digits are not a real date. */
  dateOfBirth: string | null;
  sex: "male" | "female" | "unknown";
  expiryDate: string | null;
  personalNumber: string;
}

export interface MrzResult {
  ok: boolean;
  fields: MrzFields | null;
  /** Per field, whether the printed check digit agrees with the digits it covers. */
  checks: { passportNumber: MrzCheck; dateOfBirth: MrzCheck; expiryDate: MrzCheck; personalNumber: MrzCheck; composite: MrzCheck };
  /** Why the text could not be read, or what looks wrong. Codes, not sentences: the screen translates them. */
  problems: MrzProblem[];
}

export type MrzProblem =
  | "mrz.not_two_lines" | "mrz.line_length" | "mrz.not_a_passport" | "mrz.bad_characters"
  | "mrz.birth_date_invalid" | "mrz.expiry_date_invalid" | "mrz.check_failed" | "mrz.name_empty";

const WEIGHTS = [7, 3, 1] as const;

function charValue(c: string): number | null {
  if (c === "<") return 0;
  if (c >= "0" && c <= "9") return c.charCodeAt(0) - 48;
  if (c >= "A" && c <= "Z") return c.charCodeAt(0) - 55;
  return null;
}

/** The ICAO check digit of a string: weights 7,3,1 repeating, '<' is 0, letters are 10..35, sum modulo 10. Null if a character is not allowed. */
export function mrzCheckDigit(s: string): number | null {
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    const v = charValue(s[i]!);
    if (v === null) return null;
    sum += v * WEIGHTS[i % 3]!;
  }
  return sum % 10;
}

function checkOf(data: string, printed: string): MrzCheck {
  if (printed === "<") return data.replace(/</g, "") === "" ? "absent" : "failed";
  if (!/^[0-9]$/.test(printed)) return "failed";
  const d = mrzCheckDigit(data);
  return d !== null && d === Number(printed) ? "ok" : "failed";
}

/**
 * Six digits YYMMDD to an ISO date. The century is not printed, so it is inferred and the rule is stated here:
 *  - a birth date is in the past: a year after the current two digits belongs to the previous century;
 *  - an expiry date of a passport lies within about ten years either side of today, so 00..(current+20) is this century, the rest the previous.
 */
function mrzDate(yymmdd: string, kind: "birth" | "expiry", today: { y: number; m: number; d: number }): string | null {
  if (!/^\d{6}$/.test(yymmdd)) return null;
  const yy = Number(yymmdd.slice(0, 2)), mm = Number(yymmdd.slice(2, 4)), dd = Number(yymmdd.slice(4, 6));
  const century = Math.floor(today.y / 100) * 100;
  const cur = today.y % 100;
  let year: number;
  if (kind === "birth") year = yy > cur ? century - 100 + yy : century + yy;
  else year = yy <= cur + 20 ? century + yy : century - 100 + yy;
  const iso = `${String(year).padStart(4, "0")}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}

/** Splits "SURNAME<<GIVEN<NAMES<<<<" into the two names. Single '<' separates words, '<<' separates surname from given names. */
function splitName(field: string): { surname: string; givenNames: string } {
  const stripped = field.replace(/<+$/, "");
  const i = stripped.indexOf("<<");
  const surname = (i === -1 ? stripped : stripped.slice(0, i)).replace(/</g, " ").trim();
  const given = (i === -1 ? "" : stripped.slice(i + 2)).replace(/</g, " ").trim();
  return { surname, givenNames: given };
}

/** What people paste is not exactly the printed zone: spaces, lower case, '«' for '<', blank lines, Windows line ends. Only those are tidied. */
export function normaliseMrzText(raw: string): string[] {
  return raw
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.replace(/[«‹＜]/g, "<").replace(/\s+/g, "").toUpperCase())
    .filter((l) => l.length > 0);
}

export function parseMrzTd3(raw: string, today: { y: number; m: number; d: number }): MrzResult {
  const none: MrzResult["checks"] = { passportNumber: "absent", dateOfBirth: "absent", expiryDate: "absent", personalNumber: "absent", composite: "absent" };
  const lines = normaliseMrzText(raw);
  if (lines.length !== 2) return { ok: false, fields: null, checks: none, problems: ["mrz.not_two_lines"] };
  const [l1, l2] = lines as [string, string];
  if (l1.length !== 44 || l2.length !== 44) return { ok: false, fields: null, checks: none, problems: ["mrz.line_length"] };
  if (!/^[A-Z0-9<]{44}$/.test(l1) || !/^[A-Z0-9<]{44}$/.test(l2)) return { ok: false, fields: null, checks: none, problems: ["mrz.bad_characters"] };
  if (l1[0] !== "P") return { ok: false, fields: null, checks: none, problems: ["mrz.not_a_passport"] };

  const problems: MrzProblem[] = [];
  const name = splitName(l1.slice(5, 44));
  if (!name.surname) problems.push("mrz.name_empty");

  const numberField = l2.slice(0, 9), dobField = l2.slice(13, 19), expField = l2.slice(21, 27), personalField = l2.slice(28, 42);
  const checks: MrzResult["checks"] = {
    passportNumber: checkOf(numberField, l2[9]!),
    dateOfBirth: checkOf(dobField, l2[19]!),
    expiryDate: checkOf(expField, l2[27]!),
    personalNumber: checkOf(personalField, l2[42]!),
    composite: checkOf(l2.slice(0, 10) + l2.slice(13, 20) + l2.slice(21, 43), l2[43]!),
  };
  // A number printed with no digits at all (all '<') is not "read": it is absent, and the caller must not treat it as a value.
  if (checks.passportNumber === "absent") checks.passportNumber = "failed";
  if (checks.dateOfBirth === "absent") checks.dateOfBirth = "failed";
  if (checks.expiryDate === "absent") checks.expiryDate = "failed";
  if (Object.values(checks).includes("failed")) problems.push("mrz.check_failed");

  const dateOfBirth = mrzDate(dobField, "birth", today);
  const expiryDate = mrzDate(expField, "expiry", today);
  if (!dateOfBirth) problems.push("mrz.birth_date_invalid");
  if (!expiryDate) problems.push("mrz.expiry_date_invalid");

  const sexChar = l2[20]!;
  const fields: MrzFields = {
    documentCode: l1.slice(0, 2).replace(/</g, ""),
    issuingState: l1.slice(2, 5).replace(/</g, ""),
    surname: name.surname,
    givenNames: name.givenNames,
    passportNumber: numberField.replace(/</g, ""),
    nationality: l2.slice(10, 13).replace(/</g, ""),
    dateOfBirth,
    sex: sexChar === "M" ? "male" : sexChar === "F" ? "female" : "unknown",
    expiryDate,
    personalNumber: personalField.replace(/</g, ""),
  };
  return { ok: !problems.includes("mrz.check_failed") && !!dateOfBirth && !!expiryDate && !!name.surname, fields, checks, problems };
}

/**
 * The three-letter codes printed in the zone, mapped to the two-letter ISO codes the CRM stores. Only the countries the business works with
 * (and their neighbours) are listed: a code that is not here is reported as unknown and nothing is filled from it.
 */
const ICAO_TO_ISO2: Record<string, string> = {
  ALB: "AL", XKX: "XK", RKS: "XK", UNK: "XK", MKD: "MK", SRB: "RS", MNE: "ME", BIH: "BA", MDA: "MD", UKR: "UA", TUN: "TN", DZA: "DZ", MAR: "MA", EGY: "EG",
  LBY: "LY", TUR: "TR", IND: "IN", NPL: "NP", BGD: "BD", PAK: "PK", LKA: "LK", PHL: "PH", UZB: "UZ", KGZ: "KG", GEO: "GE", ARM: "AM",
  ROU: "RO", CAN: "CA", ITA: "IT", GRC: "GR", DEU: "DE", D: "DE", FRA: "FR", ESP: "ES", GBR: "GB", USA: "US", BGR: "BG", HRV: "HR", SVN: "SI", AUT: "AT",
  CHE: "CH", NLD: "NL", BEL: "BE", PRT: "PT", POL: "PL", HUN: "HU", CZE: "CZ", SVK: "SK", MLT: "MT", CYP: "CY", SAU: "SA", ARE: "AE", QAT: "QA", JOR: "JO",
  LBN: "LB", SYR: "SY", IRQ: "IQ", MRT: "MR", SEN: "SN", CIV: "CI", NGA: "NG", GHA: "GH", RUS: "RU", BLR: "BY", AZE: "AZ", KAZ: "KZ", CHN: "CN", VNM: "VN",
  IDN: "ID", MYS: "MY", THA: "TH", AFG: "AF", IRN: "IR",
};

export function icaoToIso2(code: string): string | null {
  return ICAO_TO_ISO2[code.toUpperCase()] ?? null;
}

// ── repairing what an OCR engine returns ────────────────────────────────────────────────────────────────────────────
//
// OCR of the printed zone is close but not exact: it confuses 0/O/Q and 1/I, and it often drops some of the '<' fillers. Nothing is guessed
// blindly: each line is only tidied in the ways OCR is known to go wrong, then handed to parseMrzTd3, whose check digits decide. A reading
// that does not pass every check digit is never accepted, however plausible it looks.

const TO_DIGIT: Record<string, string> = { O: "0", Q: "0", D: "0", I: "1", L: "1", Z: "2", S: "5", B: "8", G: "6" };
const TO_LETTER: Record<string, string> = { "0": "O", "1": "I", "5": "S", "8": "B", "2": "Z", "6": "G" };

/** Line 2 positions that can only hold digits (check digits and dates) and only letters (nationality, sex). */
const DIGIT_POSITIONS = [9, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24, 25, 26, 27, 42, 43];
const LETTER_POSITIONS = [10, 11, 12];

export function repairLine2(raw: string): string | null {
  let l = raw.replace(/[^A-Z0-9<]/g, "");
  if (l.length < 40 || l.length > 44) return null;
  // Dropped fillers sit in the long run of '<' of the personal-number field, just before the last two characters: put them back there.
  if (l.length < 44) {
    const head = l.slice(0, l.length - 2), tail = l.slice(-2);
    if (!/<$/.test(head)) return null;
    l = head + "<".repeat(44 - l.length) + tail;
  }
  const c = l.split("");
  for (const i of DIGIT_POSITIONS) if (TO_DIGIT[c[i]!]) c[i] = TO_DIGIT[c[i]!]!;
  for (const i of LETTER_POSITIONS) if (TO_LETTER[c[i]!]) c[i] = TO_LETTER[c[i]!]!;
  if (c[20] !== "M" && c[20] !== "F" && c[20] !== "<") c[20] = c[20] === "K" || c[20] === "P" ? "F" : c[20]!;
  return c.join("");
}

export function repairLine1(raw: string): string | null {
  const l = raw.replace(/[^A-Z0-9<]/g, "");
  if (l.length < 20 || l.length > 44 || l[0] !== "P") return null;
  return l.padEnd(44, "<"); // line 1 ends in filler: missing trailing '<' carry no information
}

/** Looks for the two lines of the zone in OCR text and returns the first reading whose check digits all agree (or the closest attempt, not ok). */
export function parseMrzFromOcrText(text: string, today: { y: number; m: number; d: number }): MrzResult | null {
  const lines = text.replace(/\r/g, "").split("\n").map((l) => l.replace(/[«‹＜]/g, "<").replace(/\s+/g, "").toUpperCase()).filter((l) => l.includes("<") && l.length >= 28);
  let best: MrzResult | null = null;
  for (let i = 0; i + 1 < lines.length; i++) {
    const l1 = repairLine1(lines[i]!), l2 = repairLine2(lines[i + 1]!);
    if (!l1 || !l2) continue;
    const r = parseMrzTd3(`${l1}\n${l2}`, today);
    if (r.ok) return r;
    best ??= r;
  }
  return best;
}
