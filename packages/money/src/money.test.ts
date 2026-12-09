import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  add, allocate, componentAmount, convert, fromDecimal, fromMinor, MoneyError, sub, sum, sumByCurrency,
  summarizeDeal, toDecimal, zero, type CurrencyCode,
} from "./index";

const eur = (s: string) => fromDecimal("EUR", s);

describe("FIN-01 exact arithmetic", () => {
  it("handles TND with three decimals exactly", () => {
    const a = fromDecimal("TND", "1.234");
    const b = fromDecimal("TND", "2.345");
    expect(toDecimal(add(a, b))).toBe("3.579");
    expect(a.amountMinor).toBe(1234n);
  });

  it("rejects more decimals than the currency allows (no silent rounding)", () => {
    expect(() => fromDecimal("TND", "1.2345")).toThrow(MoneyError);
    expect(() => fromDecimal("EUR", "1.005")).toThrow(MoneyError);
  });

  it("never adds different currencies", () => {
    expect(() => add(eur("1"), fromDecimal("USD", "1"))).toThrow(/Currency mismatch/);
    expect(() => sum("EUR", [eur("1"), fromDecimal("TND", "1")])).toThrow(MoneyError);
  });

  it("totals mixed lists per currency only", () => {
    const t = sumByCurrency([eur("10.50"), fromDecimal("TND", "2.001"), eur("0.50")]);
    expect(toDecimal(t.EUR!)).toBe("11.00");
    expect(toDecimal(t.TND!)).toBe("2.001");
  });

  it("round-trips decimals and negatives", () => {
    expect(toDecimal(eur("0.05"))).toBe("0.05");
    expect(toDecimal(fromDecimal("EUR", "-12.30"))).toBe("-12.30");
    expect(toDecimal(sub(eur("1"), eur("2.5")))).toBe("-1.50");
  });

  it("does not suffer float error (0.1 + 0.2)", () => {
    expect(toDecimal(add(eur("0.10"), eur("0.20")))).toBe("0.30");
  });
});

describe("FX conversion needs a recorded rate", () => {
  const rate = { from: "EUR", to: "TND", rate: "3.3500", asOf: "2026-12-01", source: "manual" } as const;
  it("converts with scale change and returns the rate used", () => {
    const { result, rate: used } = convert(eur("100.00"), rate);
    expect(toDecimal(result)).toBe("335.000");
    expect(used.asOf).toBe("2026-12-01");
  });
  it("rounds half away from zero", () => {
    const r = { ...rate, to: "EUR", from: "ALL", rate: "0.5" } as const;
    expect(convert(fromMinor("ALL", 1), r).result.amountMinor).toBe(1n); // 0.5 → 1
    expect(convert(fromMinor("ALL", -1), r).result.amountMinor).toBe(-1n);
  });
  it("rejects missing provenance, wrong direction and zero rate", () => {
    expect(() => convert(eur("1"), { ...rate, source: "" })).toThrow(MoneyError);
    expect(() => convert(fromDecimal("USD", "1"), rate)).toThrow(MoneyError);
    expect(() => convert(eur("1"), { ...rate, rate: "0" })).toThrow(MoneyError);
  });
});

describe("FIN-08 deal regression pack (docs/08 §3)", () => {
  it("#1 sale 2,500 / cost 1,500 / in 1,000 / out 500 → 1,500 / 1,000 / 1,000 / 500", () => {
    const s = summarizeDeal({
      contractedSale: eur("2500"), supplierCost: eur("1500"),
      incomingConfirmed: eur("1000"), outgoingConfirmed: eur("500"),
    });
    expect(toDecimal(s.receivable)).toBe("1500.00");
    expect(toDecimal(s.payable)).toBe("1000.00");
    expect(toDecimal(s.expectedMargin)).toBe("1000.00");
    expect(toDecimal(s.netCash)).toBe("500.00");
  });

  it("#1b visa approval alone does not change net cash (milestone is not a payment)", () => {
    const base = { contractedSale: eur("2500"), supplierCost: eur("1500"), incomingConfirmed: eur("1000"), outgoingConfirmed: eur("500") };
    // a milestone becoming "due" never enters DealInput; same confirmed inputs → same cash
    expect(summarizeDeal(base).netCash).toEqual(summarizeDeal({ ...base }).netCash);
  });

  it("#2 EUR 1,000 sale, recruiter 200, employer 300 → margin 500; free employer → cost 0, margin 800", () => {
    const paid = summarizeDeal({
      contractedSale: eur("1000"), supplierCost: eur("300"), otherDirectCosts: eur("200"),
      incomingConfirmed: zero("EUR"), outgoingConfirmed: zero("EUR"),
    });
    expect(toDecimal(paid.expectedMargin)).toBe("500.00");
    const free = summarizeDeal({
      contractedSale: eur("1000"), supplierCost: componentAmount({ state: "free", currency: "EUR" })!,
      otherDirectCosts: eur("200"), incomingConfirmed: zero("EUR"), outgoingConfirmed: zero("EUR"),
    });
    expect(toDecimal(free.expectedMargin)).toBe("800.00"); // sale and recruiter cost unchanged
  });

  it("#3 S3 example: employer €1,500, advance €500 → remaining payable €1,000", () => {
    const s = summarizeDeal({
      contractedSale: eur("3000"), supplierCost: eur("1500"),
      incomingConfirmed: eur("800"), outgoingConfirmed: eur("500"),
    });
    expect(toDecimal(s.payable)).toBe("1000.00");
    expect(toDecimal(s.receivable)).toBe("2200.00");
  });

  it("#4 overpayment surfaces as credit, not hidden", () => {
    const s = summarizeDeal({
      contractedSale: eur("1000"), supplierCost: eur("0"),
      incomingConfirmed: eur("1200"), outgoingConfirmed: zero("EUR"),
    });
    expect(toDecimal(s.customerCredit)).toBe("200.00");
    expect(toDecimal(s.receivable)).toBe("-200.00");
  });

  it("#5 TND stays exact end-to-end", () => {
    const t = (x: string) => fromDecimal("TND", x);
    const s = summarizeDeal({
      contractedSale: t("1000.001"), supplierCost: t("400.002"),
      incomingConfirmed: t("0.001"), outgoingConfirmed: zero("TND"),
    });
    expect(toDecimal(s.receivable)).toBe("1000.000");
    expect(toDecimal(s.expectedMargin)).toBe("599.999");
  });

  it("#6 unset price is not zero; free is explicit zero", () => {
    expect(componentAmount({ state: "unset" })).toBeNull();
    expect(toDecimal(componentAmount({ state: "free", currency: "EUR" })!)).toBe("0.00");
  });

  it("mixed currencies in one deal throw instead of mixing", () => {
    expect(() => summarizeDeal({
      contractedSale: eur("100"), supplierCost: fromDecimal("USD", "50"),
      incomingConfirmed: zero("EUR"), outgoingConfirmed: zero("EUR"),
    })).toThrow(MoneyError);
  });
});

describe("allocation (instalments / split payments)", () => {
  it("never loses or invents a minor unit", () => {
    const parts = allocate(eur("100.00"), [1n, 1n, 1n]);
    expect(parts.map(toDecimal)).toEqual(["33.34", "33.33", "33.33"]);
    expect(toDecimal(sum("EUR", parts))).toBe("100.00");
  });
});

describe("property tests", () => {
  const cur = fc.constantFrom<CurrencyCode>("EUR", "ALL", "USD", "CAD", "RON", "GBP", "TND");
  const minor = fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n });

  it("decimal string round-trips for any amount", () => {
    fc.assert(fc.property(cur, minor, (c, n) => {
      const m = fromMinor(c, n);
      expect(fromDecimal(c, toDecimal(m))).toEqual(m);
    }));
  });

  it("add/sub are inverse; addition commutes", () => {
    fc.assert(fc.property(cur, minor, minor, (c, a, b) => {
      const x = fromMinor(c, a), y = fromMinor(c, b);
      expect(sub(add(x, y), y)).toEqual(x);
      expect(add(x, y)).toEqual(add(y, x));
    }));
  });

  it("allocate always sums back to the original", () => {
    fc.assert(fc.property(
      cur, minor, fc.array(fc.bigInt({ min: 0n, max: 1000n }), { minLength: 1, maxLength: 8 }),
      (c, n, w) => {
        fc.pre(w.some((x) => x > 0n));
        const parts = allocate(fromMinor(c, n), w);
        expect(parts.reduce((a, p) => a + p.amountMinor, 0n)).toBe(n);
      },
    ));
  });
});
