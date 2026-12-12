import { describe, expect, it } from "vitest";
import { addDays, addMonths, daysInMonth, isoToDisplay, maskTyping, monthGrid, parseTyped, rangeError, todayIso, weekdayMonFirst } from "../../apps/crm/lib/date-input";

describe("maskTyping (what the box shows while someone types)", () => {
  it("inserts the slashes by itself when only digits are typed", () => {
    expect(maskTyping("1", "date", "")).toBe("1");
    expect(maskTyping("12", "date", "1")).toBe("12");
    expect(maskTyping("120", "date", "12")).toBe("12/0");
    expect(maskTyping("1205", "date", "120")).toBe("12/05");
    expect(maskTyping("12051990", "date", "1205199")).toBe("12/05/1990");
    expect(maskTyping("120519901234", "date", "")).toBe("12/05/1990"); // never longer than a date
  });
  it("keeps adding the slashes key by key, the way a real keyboard types (a bug the browser test caught)", () => {
    const type = (keys: string, mode: "date" | "month") => { let text = ""; for (const k of keys) text = maskTyping(text + k, mode, text); return text; };
    expect(type("12051990", "date")).toBe("12/05/1990");
    expect(type("1205199012", "date")).toBe("12/05/1990"); // extra keys do nothing
    expect(type("032026", "month")).toBe("03/2026");
    expect(type("5-3-1990", "date")).toBe("5-3-1990"); // the person's own separators are respected
    expect(type("1/5/1990", "date")).toBe("1/5/1990");
    expect(type("١٢٠٥١٩٩٠", "date")).toBe("12/05/1990");
  });
  it("does not fight the person while deleting", () => {
    const back = (text: string, mode: "date" | "month" = "date") => maskTyping(text.slice(0, -1), mode, text);
    expect(back("12/05/1990")).toBe("12/05/199");
    expect(back("12/05")).toBe("12/0");
    expect(back("12/0")).toBe("12/");
    expect(back("12/")).toBe("12");
    expect(maskTyping("12/", "date", "12/0")).toBe("12/");
    expect(maskTyping("12", "date", "12/")).toBe("12");
  });
  it("accepts the separators people use themselves", () => {
    expect(maskTyping("5-3-1990", "date", "5-3-199")).toBe("5-3-1990");
    expect(maskTyping("12.05.1990", "date", "")).toBe("12.05.1990");
  });
  it("reads Arabic-Indic and Persian digits", () => {
    expect(maskTyping("١٢٠٥١٩٩٠", "date", "")).toBe("12/05/1990");
    expect(maskTyping("۱۲۰۵۱۹۹۰", "date", "")).toBe("12/05/1990");
  });
  it("drops letters and keeps a pasted ISO date as it is", () => {
    expect(maskTyping("12ab", "date", "")).toBe("12");
    expect(maskTyping("1990-05-12", "date", "")).toBe("1990-05-12");
  });
  it("month fields use MM/YYYY", () => {
    expect(maskTyping("032026", "month", "")).toBe("03/2026");
    expect(maskTyping("03", "month", "0")).toBe("03");
  });
});

describe("parseTyped", () => {
  it("day-first, never guessed", () => {
    expect(parseTyped("12/05/1990", "date")).toBe("1990-05-12");
    expect(parseTyped("1/5/1990", "date")).toBe("1990-05-01");
    expect(parseTyped("1990-05-12", "date")).toBe("1990-05-12");
    expect(parseTyped("05/12/90", "date")).toBeNull(); // two-digit year
    expect(parseTyped("31/02/2020", "date")).toBeNull(); // not a date
    expect(parseTyped("12/13/1990", "date")).toBeNull(); // there is no 13th month
    expect(parseTyped("12/05/", "date")).toBeNull(); // incomplete
  });
  it("accepts Arabic digits", () => {
    expect(parseTyped("١٢/٠٥/١٩٩٠", "date")).toBe("1990-05-12");
  });
  it("months", () => {
    expect(parseTyped("03/2026", "month")).toBe("2026-03");
    expect(parseTyped("3/2026", "month")).toBe("2026-03");
    expect(parseTyped("2026-03", "month")).toBe("2026-03");
    expect(parseTyped("13/2026", "month")).toBeNull();
    expect(parseTyped("03/26", "month")).toBeNull();
  });
});

describe("isoToDisplay", () => {
  it("shows day/month/year and refuses anything that is not a date", () => {
    expect(isoToDisplay("1990-05-12", "date")).toBe("12/05/1990");
    expect(isoToDisplay("2026-03", "month")).toBe("03/2026");
    expect(isoToDisplay("", "date")).toBe("");
    expect(isoToDisplay("1990-02-31", "date")).toBe("");
    expect(isoToDisplay("not a date", "date")).toBe("");
  });
});

describe("rangeError", () => {
  it("compares like with like", () => {
    expect(rangeError("1899-12-31", "date", "1900-01-01", "2026-12-12")).toBe("min");
    expect(rangeError("2027-01-01", "date", "1900-01-01", "2026-12-12")).toBe("max");
    expect(rangeError("2000-06-15", "date", "1900-01-01", "2026-12-12")).toBeNull();
    expect(rangeError("2026-12", "month", "2026-12-12", undefined)).toBeNull(); // a month field only looks at yyyy-mm
    expect(rangeError("2026-11", "month", "2026-12-12", undefined)).toBe("min");
  });
});

describe("calendar arithmetic", () => {
  it("knows month lengths, leap years and weekdays (Monday first)", () => {
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(weekdayMonFirst(2021, 1, 4)).toBe(0); // 4 Jan 2021 was a Monday
    expect(weekdayMonFirst(2026, 12, 13)).toBe(6); // a Sunday
  });
  it("moves by days and months without drifting", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28"); // a 31st lands on the last day of a shorter month
    expect(addMonths("2026-01-15", -1)).toBe("2025-12-15");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
  });
  it("the month grid is always six Monday-first weeks", () => {
    const g = monthGrid(2026, 12);
    expect(g).toHaveLength(42);
    expect(g[0]!.iso).toBe("2026-11-30"); // 1 Dec 2026 is a Tuesday
    expect(g.filter((c) => c.inMonth)).toHaveLength(31);
    expect(g.find((c) => c.iso === "2026-12-01")!.inMonth).toBe(true);
  });
  it("today is the Tirana calendar day, not the device's", () => {
    expect(todayIso(new Date("2026-12-12T23:30:00Z"))).toBe("2026-12-13"); // already the 13th in Tirana (UTC+1)
    expect(todayIso(new Date("2026-07-01T22:30:00Z"))).toBe("2026-07-02"); // summer time (UTC+2)
  });
});
