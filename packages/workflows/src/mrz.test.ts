import { describe, expect, it } from "vitest";
import { icaoToIso2, mrzCheckDigit, normaliseMrzText, parseMrzFromOcrText, parseMrzTd3 } from "./mrz";

const TODAY = { y: 2026, m: 12, d: 12 };

// The specimen printed in ICAO Doc 9303 (a fictional person, "Anna Maria Eriksson of Utopia"): its check digits are published, so it checks
// the implementation against something this project did not compute.
const ICAO = ["P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<", "L898902C36UTO7408122F1204159ZE184226B<<<<<10"];

/** Builds a passport zone from parts, computing every check digit with the function under test's own definition of the rule. */
function build(o: { state: string; surname: string; given: string; number: string; nat: string; dob: string; sex: string; exp: string; personal?: string }): string[] {
  const l1 = ("P<" + o.state + o.surname + "<<" + o.given.replace(/ /g, "<")).padEnd(44, "<");
  const num = o.number.padEnd(9, "<");
  const personal = (o.personal ?? "").padEnd(14, "<");
  const c = (s: string) => String(mrzCheckDigit(s));
  const body = num + c(num) + o.nat + o.dob + c(o.dob) + o.sex + o.exp + c(o.exp) + personal + c(personal);
  const composite = c(body.slice(0, 10) + body.slice(13, 20) + body.slice(21, 43));
  return [l1, body + composite];
}

describe("MRZ check digit", () => {
  it("matches the published ICAO specimen digits", () => {
    expect(mrzCheckDigit("L898902C3")).toBe(6);
    expect(mrzCheckDigit("740812")).toBe(2);
    expect(mrzCheckDigit("120415")).toBe(9);
    expect(mrzCheckDigit("ZE184226B<<<<<")).toBe(1);
  });
  it("refuses a character that is not allowed", () => {
    expect(mrzCheckDigit("AB-12")).toBeNull();
  });
});

describe("parseMrzTd3", () => {
  it("reads the ICAO specimen and every check digit agrees", () => {
    const r = parseMrzTd3(ICAO.join("\n"), TODAY);
    expect(r.ok).toBe(true);
    expect(r.checks).toEqual({ passportNumber: "ok", dateOfBirth: "ok", expiryDate: "ok", personalNumber: "ok", composite: "ok" });
    expect(r.fields).toMatchObject({ surname: "ERIKSSON", givenNames: "ANNA MARIA", passportNumber: "L898902C3", nationality: "UTO", sex: "female", dateOfBirth: "1974-08-12", expiryDate: "2012-04-15" });
  });

  it("reads a synthetic Albanian passport and infers centuries by the stated rule", () => {
    const z = build({ state: "ALB", surname: "TESTI", given: "ELIRA", number: "BA1234567", nat: "ALB", dob: "010203", sex: "F", exp: "310915" });
    const r = parseMrzTd3(z.join("\n"), TODAY);
    expect(r.ok).toBe(true);
    expect(r.fields).toMatchObject({ dateOfBirth: "2001-02-03", expiryDate: "2031-09-15", sex: "female" });
    // 99 is after the current two digits (26): a birth date in the past, so the 1900s
    const old = parseMrzTd3(build({ state: "TUN", surname: "BEN<TEST", given: "AMIRA", number: "P1234567", nat: "TUN", dob: "990101", sex: "F", exp: "290101" }).join("\n"), TODAY);
    expect(old.fields?.dateOfBirth).toBe("1999-01-01");
    expect(old.fields?.surname).toBe("BEN TEST"); // a single < between words of one surname becomes a space
  });

  it("flags a wrong check digit and does not call the result ok", () => {
    const bad = [ICAO[0]!, ICAO[1]!.replace("L898902C36", "L898902C37")];
    const r = parseMrzTd3(bad.join("\n"), TODAY);
    expect(r.ok).toBe(false);
    expect(r.checks.passportNumber).toBe("failed");
    expect(r.checks.dateOfBirth).toBe("ok");
    expect(r.problems).toContain("mrz.check_failed");
  });

  it("a single misread digit in the birth date fails the birth-date check, not the others", () => {
    const l2 = ICAO[1]!.slice(0, 13) + "740813" + ICAO[1]!.slice(19);
    const r = parseMrzTd3([ICAO[0]!, l2].join("\n"), TODAY);
    expect(r.checks.dateOfBirth).toBe("failed");
    expect(r.checks.passportNumber).toBe("ok");
    expect(r.ok).toBe(false);
  });

  it("an impossible date is reported, not invented", () => {
    const z = build({ state: "ALB", surname: "TESTI", given: "ELIRA", number: "BA1234567", nat: "ALB", dob: "011332", sex: "F", exp: "310915" });
    const r = parseMrzTd3(z.join("\n"), TODAY);
    expect(r.fields?.dateOfBirth).toBeNull();
    expect(r.problems).toContain("mrz.birth_date_invalid");
    expect(r.ok).toBe(false);
  });

  it("tidies only what pasting changes (spaces, case, « for <, blank lines, Windows line ends)", () => {
    const messy = "\r\n" + ICAO[0]!.toLowerCase().replace(/</g, "«") + "\r\n\r\n" + ICAO[1]!.replace(/(.{11})/g, "$1 ") + "\r\n";
    expect(normaliseMrzText(messy)).toEqual(ICAO);
    expect(parseMrzTd3(messy, TODAY).ok).toBe(true);
  });

  it("refuses text that is not a two-line, 44-character passport zone", () => {
    expect(parseMrzTd3("hello", TODAY).problems).toEqual(["mrz.not_two_lines"]);
    expect(parseMrzTd3(ICAO[0]!.slice(0, 40) + "\n" + ICAO[1], TODAY).problems).toEqual(["mrz.line_length"]);
    expect(parseMrzTd3(ICAO[0]!.replace("P<", "V<") + "\n" + ICAO[1], TODAY).problems).toEqual(["mrz.not_a_passport"]);
    expect(parseMrzTd3(ICAO[0]!.replace("ERIKSSON", "ERIK$SON") + "\n" + ICAO[1], TODAY).problems).toEqual(["mrz.bad_characters"]);
  });

  it("an unknown sex stays unknown and a country code that is not listed is not guessed", () => {
    const z = build({ state: "XYZ", surname: "TESTI", given: "A", number: "AB1234567", nat: "XYZ", dob: "800101", sex: "<", exp: "310915" });
    const r = parseMrzTd3(z.join("\n"), TODAY);
    expect(r.fields?.sex).toBe("unknown");
    expect(icaoToIso2("XYZ")).toBeNull();
    expect(icaoToIso2("alb")).toBe("AL");
    expect(icaoToIso2("RKS")).toBe("XK");
  });
});

describe("reading the zone from OCR text", () => {
  const good = build({ state: "ALB", surname: "TESTI", given: "ELIRA", number: "BA1234567", nat: "ALB", dob: "010203", sex: "F", exp: "310915" });
  it("accepts an exact reading", () => {
    expect(parseMrzFromOcrText(good.join("\n"), TODAY)?.ok).toBe(true);
  });
  it("repairs what OCR typically gets wrong (0 read as Q, dropped fillers) and only because the check digits then agree", () => {
    const noisy = [good[0]!.replace(/<+$/, "<<<<<<<<<<<<<<<<<"), good[1]!.replace(/04$/, "Q4").replace("<<<<<<<<<<<<<<", "<<<<<<<<<<<<")];
    const r = parseMrzFromOcrText("Passport\n" + noisy.join("\n") + "\n", TODAY);
    expect(r?.ok).toBe(true);
    expect(r?.fields).toMatchObject({ surname: "TESTI", givenNames: "ELIRA", passportNumber: "BA1234567", dateOfBirth: "2001-02-03", expiryDate: "2031-09-15" });
  });
  it("never accepts a reading whose check digits fail, however plausible", () => {
    const wrong = [good[0]!, good[1]!.replace("310915", "310916")];
    expect(parseMrzFromOcrText(wrong.join("\n"), TODAY)?.ok).toBe(false);
  });
  it("finds nothing in text that has no zone", () => {
    expect(parseMrzFromOcrText("Republic of Albania\nBirth certificate\nFather: Besnik", TODAY)).toBeNull();
  });
});
