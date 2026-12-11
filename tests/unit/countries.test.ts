import { describe, expect, it } from "vitest";
import { COUNTRY_CODES, countryOptions } from "../../apps/web/lib/countries";

describe("country list for the application form", () => {
  it("holds every officially assigned ISO 3166-1 alpha-2 code, once each", () => {
    expect(COUNTRY_CODES).toHaveLength(249);
    expect(new Set(COUNTRY_CODES).size).toBe(249);
    expect(COUNTRY_CODES.every((c) => /^[A-Z]{2}$/.test(c))).toBe(true);
    for (const must of ["AL", "RO", "CA", "TN", "MA", "EG", "DZ", "LY", "US", "FR", "DE", "IT"]) expect(COUNTRY_CODES).toContain(must);
  });

  it("names every country in English and Arabic (never a bare code)", () => {
    for (const locale of ["en", "ar"] as const) {
      const options = countryOptions(locale);
      expect(options).toHaveLength(249);
      expect(options.filter((o) => o.name === o.code)).toEqual([]);
    }
    expect(countryOptions("en").find((o) => o.code === "AL")?.name).toBe("Albania");
    expect(countryOptions("ar").find((o) => o.code === "AL")?.name).toBe("ألبانيا");
    expect(countryOptions("ar").find((o) => o.code === "TN")?.name).toBe("تونس");
  });
});
