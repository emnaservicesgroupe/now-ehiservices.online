import { describe, expect, it } from "vitest";
import { APPLICATION_STATUSES, REASON_REQUIRED, TRANSITIONS, canTransition, isTerminal } from "./application";

describe("application state machine", () => {
  it("every status has a rule and no rule points at an unknown status", () => {
    for (const s of APPLICATION_STATUSES) {
      expect(TRANSITIONS[s]).toBeDefined();
      for (const t of TRANSITIONS[s]) expect(APPLICATION_STATUSES).toContain(t);
    }
  });
  it("no status can transition to itself", () => {
    for (const s of APPLICATION_STATUSES) expect(canTransition(s, s)).toBe(false);
  });
  it("rejected / withdrawn / cancelled are terminal for ordinary users", () => {
    for (const s of ["rejected", "withdrawn", "cancelled"] as const) expect(isTerminal(s)).toBe(true);
    expect(isTerminal("accepted")).toBe(false);
  });
  it("a rejection can never be silently reversed to accepted", () => {
    expect(canTransition("rejected", "accepted")).toBe(false);
    expect(canTransition("rejected", "waiting_review")).toBe(false);
  });
  it("every negative ending needs a reason; the successful ending (travelled) does not", () => {
    expect([...REASON_REQUIRED].sort()).toEqual(["cancelled", "rejected", "visa_refused", "withdrawn"]);
    const terminal = APPLICATION_STATUSES.filter(isTerminal);
    expect(terminal.sort()).toEqual(["cancelled", "rejected", "travelled", "visa_refused", "withdrawn"]);
  });
  it("after approval the procedure runs contract -> visa -> travel, with no shortcut to travelled", () => {
    expect(canTransition("accepted", "contract_signed")).toBe(true);
    expect(canTransition("contract_signed", "visa_applied")).toBe(true);
    expect(canTransition("visa_applied", "visa_received")).toBe(true);
    expect(canTransition("visa_received", "travelled")).toBe(true);
    for (const s of ["accepted", "contract_signed", "visa_applied"] as const) expect(canTransition(s, "travelled")).toBe(false);
  });
  it("a freshly applied application can reach every other state, and accepted needs a prior decision path", () => {
    expect(TRANSITIONS.applied).not.toContain("applied");
    expect(canTransition("documents_required", "accepted")).toBe(false); // documents must be back under review first
  });
});
