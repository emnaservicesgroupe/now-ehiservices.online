import { describe, expect, it } from "vitest";
import { clockParts, firstName, formatOffset, greetingPeriod, isKnownZone, utcOffsetMinutes } from "../../apps/crm/lib/clocks";

describe("world clocks follow each zone's own summer-time rules", () => {
  const at = (iso: string) => new Date(iso);
  it("Tirana is UTC+1 in winter and UTC+2 in summer; Tunis stays UTC+1 all year", () => {
    expect(utcOffsetMinutes("Europe/Tirane", at("2026-12-12T12:00:00Z"))).toBe(60);
    expect(utcOffsetMinutes("Europe/Tirane", at("2026-07-01T12:00:00Z"))).toBe(120);
    expect(utcOffsetMinutes("Africa/Tunis", at("2026-12-12T12:00:00Z"))).toBe(60);
    expect(utcOffsetMinutes("Africa/Tunis", at("2026-07-01T12:00:00Z"))).toBe(60);
  });
  it("Toronto and New York are UTC-5 in winter and UTC-4 in summer; Vancouver is an hour behind them", () => {
    for (const z of ["America/Toronto", "America/New_York"]) {
      expect(utcOffsetMinutes(z, at("2026-01-15T12:00:00Z"))).toBe(-300);
      expect(utcOffsetMinutes(z, at("2026-07-15T12:00:00Z"))).toBe(-240);
    }
    expect(utcOffsetMinutes("America/Vancouver", at("2026-01-15T12:00:00Z"))).toBe(-480);
  });
  it("the change happens on the zone's own date: Europe changes on 29 March 2026, North America on 8 March 2026", () => {
    expect(utcOffsetMinutes("Europe/Tirane", at("2026-03-28T12:00:00Z"))).toBe(60);
    expect(utcOffsetMinutes("Europe/Tirane", at("2026-03-30T12:00:00Z"))).toBe(120);
    expect(utcOffsetMinutes("America/Toronto", at("2026-03-07T12:00:00Z"))).toBe(-300);
    expect(utcOffsetMinutes("America/Toronto", at("2026-03-09T12:00:00Z"))).toBe(-240);
  });
  it("half-hour zones and the label", () => {
    expect(utcOffsetMinutes("Asia/Kolkata", at("2026-12-12T12:00:00Z"))).toBe(330);
    expect(formatOffset(330)).toBe("UTC+5:30");
    expect(formatOffset(-300)).toBe("UTC-5");
    expect(formatOffset(0)).toBe("UTC+0");
  });
  it("shows the local time of one instant in each city, with Latin digits in Arabic too", () => {
    const t = at("2026-12-12T12:00:00Z");
    expect(clockParts("Europe/Tirane", t, "en").time).toBe("13:00");
    expect(clockParts("America/Toronto", t, "en").time).toBe("07:00");
    expect(clockParts("Europe/Tirane", t, "ar").time).toBe("13:00");
    expect(clockParts("Europe/Tirane", t, "en").offset).toBe("UTC+1");
  });
  it("only real zones are accepted", () => {
    expect(isKnownZone("Europe/Tirane")).toBe(true);
    expect(isKnownZone("Mars/Olympus")).toBe(false);
    expect(isKnownZone("not a zone")).toBe(false);
    expect(isKnownZone("")).toBe(false);
  });
});

describe("greeting", () => {
  it("uses the user's own hour", () => {
    expect([4, 5, 11, 12, 17, 18, 21, 22, 0].map(greetingPeriod)).toEqual(["night", "morning", "morning", "afternoon", "afternoon", "evening", "evening", "night", "night"]);
  });
  it("addresses the person by first name", () => {
    expect(firstName("Mohamed Aloui")).toBe("Mohamed");
    expect(firstName("  Demo  Owner ")).toBe("Demo");
    expect(firstName("")).toBe("");
  });
});
