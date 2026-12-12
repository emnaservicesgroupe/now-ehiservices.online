/**
 * Reading what a person typed. People write digits and dates in the script and order of their own country; the system stores ISO dates
 * and Western digits. These functions only translate what is unambiguous and say "no" otherwise: a guess about a date is a wrong date
 * on a passport form.
 */

const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";      // U+0660–U+0669 (Arabic, Arabic-speaking countries)
const EXTENDED_ARABIC_INDIC = "۰۱۲۳۴۵۶۷۸۹"; // U+06F0–U+06F9 (Persian, Urdu)
const DEVANAGARI = "०१२३४५६७८९";          // U+0966–U+096F (Hindi, Nepali)
const BENGALI = "০১২৩৪৫৬৭৮৯";              // U+09E6–U+09EF (Bengali)
const FULLWIDTH = "０１２３４５６７８９";     // U+FF10–U+FF19

/** Every decimal digit of the supported scripts becomes 0-9. Everything else is left exactly as it was. */
export function normalizeDigits(input: string): string {
  let out = "";
  for (const ch of input) {
    let d = -1;
    for (const set of [ARABIC_INDIC, EXTENDED_ARABIC_INDIC, DEVANAGARI, BENGALI, FULLWIDTH]) {
      const i = set.indexOf(ch);
      if (i >= 0) { d = i; break; }
    }
    out += d >= 0 ? String(d) : ch;
  }
  return out;
}

/** Arabic separators (٫ ٬ ، /) and the many dashes people paste in, reduced to the ones the date parser knows. */
const unifySeparators = (s: string): string => s.replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[\u066b\u066c]/g, ".").replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

const isRealDate = (y: number, m: number, d: number): boolean => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const iso = (y: number, m: number, d: number) => `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/**
 * A date as a person writes it, to ISO yyyy-mm-dd, or null when it cannot be read with certainty.
 *  - Accepts yyyy-mm-dd and, with day first (the order used where this business operates), d/m/yyyy, d-m-yyyy, d.m.yyyy, in any supported digits.
 *  - A two-digit year is NEVER guessed. A month 13 or a 31st of February is not a date. Spaces are tolerated, words are not.
 *  - Year-first with a non-ISO order (yyyy/dd/mm) is refused: it cannot be told from yyyy/mm/dd.
 */
export function parseFlexibleDate(input: string): string | null {
  const s = unifySeparators(normalizeDigits(input)).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) { const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]; return isRealDate(y, mo, d) && m[2]!.length === 2 && m[3]!.length === 2 ? iso(y, mo, d) : null; }
  m = /^(\d{1,2})\s*[/.\-]\s*(\d{1,2})\s*[/.\-]\s*(\d{4})$/.exec(s);
  if (m) { const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])]; return isRealDate(y, mo, d) ? iso(y, mo, d) : null; }
  return null;
}
