import { describe, expect, it } from "vitest";
import { normalizeDigits, parseFlexibleDate } from "./index";

describe("digits in other scripts become 0-9, and nothing else changes", () => {
  it("Arabic-Indic, Persian/Urdu, Devanagari, Bengali and full-width digits", () => {
    expect(normalizeDigits("٠١٢٣٤٥٦٧٨٩")).toBe("0123456789");
    expect(normalizeDigits("۰۱۲۳۴۵۶۷۸۹")).toBe("0123456789");
    expect(normalizeDigits("०१२३४५६७८९")).toBe("0123456789");
    expect(normalizeDigits("০১২৩৪৫৬৭৮৯")).toBe("0123456789");
    expect(normalizeDigits("０１２３４５６７８９")).toBe("0123456789");
  });
  it("leaves letters, symbols, Arabic words and Western digits exactly as typed", () => {
    expect(normalizeDigits("+٣٥٥ 68 445 1527")).toBe("+355 68 445 1527");
    expect(normalizeDigits("جواز AB1234567 ٧")).toBe("جواز AB1234567 7");
    expect(normalizeDigits("")).toBe("");
  });
});

describe("dates are read only when they are certain", () => {
  it("ISO and day-first dates, in any supported digits and separators", () => {
    expect(parseFlexibleDate("1990-03-15")).toBe("1990-03-15");
    expect(parseFlexibleDate("15/03/1990")).toBe("1990-03-15");
    expect(parseFlexibleDate("15-03-1990")).toBe("1990-03-15");
    expect(parseFlexibleDate("15.03.1990")).toBe("1990-03-15");
    expect(parseFlexibleDate("5/3/1990")).toBe("1990-03-05");
    expect(parseFlexibleDate("١٥/٠٣/١٩٩٠")).toBe("1990-03-15");
    expect(parseFlexibleDate("۱۵-۰۳-۱۹۹۰")).toBe("1990-03-15");
    expect(parseFlexibleDate("१५.०३.१९९०")).toBe("1990-03-15");
    expect(parseFlexibleDate("  15 / 03 / 1990  ")).toBe("1990-03-15");
    expect(parseFlexibleDate("15‑03‑1990")).toBe("1990-03-15");      // a non-breaking hyphen pasted from a document
    expect(parseFlexibleDate("‏١٥/٠٣/١٩٩٠‏")).toBe("1990-03-15");     // right-to-left marks around it
    expect(parseFlexibleDate("\u202b١٥/٠٣/١٩٩٠\u202c")).toBe("1990-03-15");   // embedding controls added by a word processor
    expect(parseFlexibleDate("\u2067١٥/٠٣/١٩٩٠\u2069")).toBe("1990-03-15");   // isolate controls
  });
  it("day first: 03/04/1990 is the 3rd of April, never the 4th of March", () => {
    expect(parseFlexibleDate("03/04/1990")).toBe("1990-04-03");
  });
  it("never guesses: two-digit years, impossible dates, year-first other than ISO, words and noise are refused", () => {
    for (const bad of ["15/03/90", "15/03/1", "31/02/2020", "00/01/2020", "32/01/2020", "15/13/2020", "2020/15/03", "2020-3-5", "1990-02-30",
      "March 15, 1990", "15 مارس 1990", "", "  ", "1990", "15/03", "15/03/19900", "٠٠/٠٠/٠٠٠٠", "15/03/1990 10:00", "15//03/1990"]) {
      expect(parseFlexibleDate(bad), JSON.stringify(bad)).toBeNull();
    }
  });
  it("accepts 29 February only in a leap year", () => {
    expect(parseFlexibleDate("29/02/2024")).toBe("2024-02-29");
    expect(parseFlexibleDate("29/02/2023")).toBeNull();
    expect(parseFlexibleDate("29/02/1900")).toBeNull();     // 1900 was not a leap year
    expect(parseFlexibleDate("29/02/2000")).toBe("2000-02-29");
  });
});
