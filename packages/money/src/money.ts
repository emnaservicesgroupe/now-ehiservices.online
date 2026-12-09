/**
 * Exact money arithmetic (BR-30). Amounts are bigint minor units + currency.
 * No floats anywhere. Different currencies are never combined implicitly.
 */

export const CURRENCY_SCALE = {
  EUR: 2,
  ALL: 2,
  USD: 2,
  CAD: 2,
  RON: 2,
  GBP: 2,
  TND: 3, // three decimals (S1 §10)
} as const;

export type CurrencyCode = keyof typeof CURRENCY_SCALE;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

export type Money = Readonly<{ amountMinor: bigint; currency: CurrencyCode }>;

export const isCurrency = (c: string): c is CurrencyCode =>
  Object.prototype.hasOwnProperty.call(CURRENCY_SCALE, c);

const pow10 = (n: number): bigint => 10n ** BigInt(n);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);

export const scaleOf = (currency: CurrencyCode): number => CURRENCY_SCALE[currency];

export function fromMinor(currency: CurrencyCode, minor: bigint | number): Money {
  if (!isCurrency(currency)) throw new MoneyError(`Unknown currency: ${String(currency)}`);
  if (typeof minor === "number") {
    if (!Number.isSafeInteger(minor)) throw new MoneyError("Minor units must be a safe integer");
    return { amountMinor: BigInt(minor), currency };
  }
  return { amountMinor: minor, currency };
}

export const zero = (currency: CurrencyCode): Money => fromMinor(currency, 0n);

/** Parse an exact decimal string. Rejects more fractional digits than the currency allows. */
export function fromDecimal(currency: CurrencyCode, text: string): Money {
  if (!isCurrency(currency)) throw new MoneyError(`Unknown currency: ${String(currency)}`);
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new MoneyError(`Invalid decimal amount: "${text}"`);
  const scale = scaleOf(currency);
  const frac = m[3] ?? "";
  if (frac.length > scale) {
    throw new MoneyError(`${currency} allows ${scale} decimals, got ${frac.length} in "${text}"`);
  }
  const minor = BigInt(m[2] ?? "0") * pow10(scale) + BigInt(frac.padEnd(scale, "0") || "0");
  return fromMinor(currency, m[1] ? -minor : minor);
}

export function toDecimal(m: Money): string {
  const scale = scaleOf(m.currency);
  const neg = m.amountMinor < 0n;
  const a = abs(m.amountMinor);
  const base = pow10(scale);
  const int = a / base;
  const frac = (a % base).toString().padStart(scale, "0");
  return `${neg ? "-" : ""}${int}${scale > 0 ? `.${frac}` : ""}`;
}

function assertSame(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new MoneyError(`Currency mismatch: ${a.currency} vs ${b.currency} (convert with a recorded rate first)`);
  }
}

export const add = (a: Money, b: Money): Money => (assertSame(a, b), fromMinor(a.currency, a.amountMinor + b.amountMinor));
export const sub = (a: Money, b: Money): Money => (assertSame(a, b), fromMinor(a.currency, a.amountMinor - b.amountMinor));
export const negate = (a: Money): Money => fromMinor(a.currency, -a.amountMinor);
export const isZero = (a: Money): boolean => a.amountMinor === 0n;
export const isNegative = (a: Money): boolean => a.amountMinor < 0n;
export const compare = (a: Money, b: Money): -1 | 0 | 1 => (
  assertSame(a, b), a.amountMinor === b.amountMinor ? 0 : a.amountMinor < b.amountMinor ? -1 : 1
);

/** Sum of same-currency amounts; throws on mixed currencies. Empty list needs an explicit currency. */
export function sum(currency: CurrencyCode, items: readonly Money[]): Money {
  return items.reduce((acc, m) => add(acc, m), zero(currency));
}

/** Per-currency totals — the only way to total a mixed list (never silently adds currencies). */
export function sumByCurrency(items: readonly Money[]): Partial<Record<CurrencyCode, Money>> {
  const out: Partial<Record<CurrencyCode, Money>> = {};
  for (const m of items) {
    const cur = out[m.currency];
    out[m.currency] = cur ? add(cur, m) : m;
  }
  return out;
}

/** Integer division rounding half away from zero. */
function divRound(n: bigint, d: bigint): bigint {
  if (d === 0n) throw new MoneyError("Division by zero");
  const q = n / d;
  const r = n % d;
  if (abs(r) * 2n >= abs(d)) return q + ((n < 0n) !== (d < 0n) ? -1n : 1n);
  return q;
}

export type FxRate = Readonly<{
  from: CurrencyCode;
  to: CurrencyCode;
  /** Decimal string: units of `to` per 1 unit of `from`, e.g. "3.3500". */
  rate: string;
  /** ISO date the rate was recorded (required — conversions must be traceable). */
  asOf: string;
  source: string;
}>;

export type Converted = Readonly<{ result: Money; rate: FxRate }>;

/** Convert using a recorded rate (half away from zero). Returns the rate used for the audit trail. */
export function convert(m: Money, rate: FxRate): Converted {
  if (m.currency !== rate.from) throw new MoneyError(`Rate is ${rate.from}→${rate.to}, amount is ${m.currency}`);
  if (!rate.asOf || !rate.source) throw new MoneyError("FX rate needs asOf date and source");
  const rm = /^(\d+)(?:\.(\d+))?$/.exec(rate.rate.trim());
  if (!rm || /^0+(\.0*)?$/.test(rate.rate.trim())) throw new MoneyError(`Invalid FX rate: "${rate.rate}"`);
  const frac = rm[2] ?? "";
  const num = BigInt(rm[1] + frac);
  const den = pow10(frac.length);
  const minor = divRound(m.amountMinor * num * pow10(scaleOf(rate.to)), den * pow10(scaleOf(m.currency)));
  return { result: fromMinor(rate.to, minor), rate };
}

/** Split without losing a minor unit (largest remainder, deterministic: earlier index wins ties). */
export function allocate(m: Money, weights: readonly bigint[]): Money[] {
  if (weights.length === 0) throw new MoneyError("allocate needs at least one weight");
  if (weights.some((w) => w < 0n)) throw new MoneyError("weights must be non-negative");
  const total = weights.reduce((a, b) => a + b, 0n);
  if (total === 0n) throw new MoneyError("weights must not all be zero");
  const sign = m.amountMinor < 0n ? -1n : 1n;
  const a = abs(m.amountMinor);
  const shares = weights.map((w) => (a * w) / total);
  let remainder = a - shares.reduce((x, y) => x + y, 0n);
  const order = weights
    .map((w, i) => ({ i, rem: (a * w) % total }))
    .sort((x, y) => (y.rem === x.rem ? x.i - y.i : y.rem > x.rem ? 1 : -1));
  for (const { i } of order) {
    if (remainder === 0n) break;
    shares[i] = (shares[i] ?? 0n) + 1n;
    remainder -= 1n;
  }
  return shares.map((s) => fromMinor(m.currency, s * sign));
}
