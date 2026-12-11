import { describe, expect, it } from "vitest";
import { FLYER_JOBS } from "./flyer-jobs";

// The flyer jobs must satisfy the jobs table's CHECK constraints (migration 0009) before anyone loads them.
describe("flyer jobs data", () => {
  it("has unique keys", () => {
    expect(new Set(FLYER_JOBS.map((j) => j.key)).size).toBe(FLYER_JOBS.length);
  });
  it.each(FLYER_JOBS.map((j) => [j.key, j] as const))("%s fits the jobs table", (_k, j) => {
    for (const t of [j.title, j.titleAr]) expect(t.trim().length).toBeGreaterThanOrEqual(2), expect(t.trim().length).toBeLessThanOrEqual(120);
    expect(j.country).toMatch(/^[A-Z]{2}$/);
    if (j.city !== null) expect(j.city.trim().length).toBeGreaterThan(0);
    expect(j.positions).toBeGreaterThanOrEqual(1);
    if (j.salaryMin !== null || j.salaryMax !== null) expect(j.currency).toMatch(/^[A-Z]{3}$/);
    if (j.salaryMin !== null && j.salaryMax !== null) expect(j.salaryMin).toBeLessThanOrEqual(j.salaryMax);
    if (j.hoursPerWeek !== null) expect(j.hoursPerWeek).toBeGreaterThanOrEqual(1), expect(j.hoursPerWeek).toBeLessThanOrEqual(84);
    expect(j.description.length).toBeLessThanOrEqual(5000);
  });
});
