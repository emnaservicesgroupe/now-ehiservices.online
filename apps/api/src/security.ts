import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";

export const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

/** 256-bit opaque token, URL-safe. Used for refresh tokens; only its SHA-256 is stored. */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

export const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

// ---------- AES-256-GCM envelope for MFA secrets (key comes from the secret store, never the DB) ----------
export function encrypt(key: Buffer, plaintext: string): string {
  if (key.length !== 32) throw new Error("encryption key must be 32 bytes");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return "v1." + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}

export function decrypt(key: Buffer, envelope: string): string {
  if (!envelope.startsWith("v1.")) throw new Error("unknown envelope version");
  const raw = Buffer.from(envelope.slice(3), "base64url");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}

// ---------- personal identifiers (passport numbers; docs/05 §PII) ----------
/**
 * Two keys derived from one 32-byte master key (HKDF, separate labels): `enc` encrypts identifiers, `mac` makes the
 * keyed hash used to find duplicates. No key is ever stored in the database.
 */
export function derivePiiKeys(master: Buffer): { enc: Buffer; mac: Buffer } {
  if (master.length !== 32) throw new Error("PII master key must be 32 bytes");
  const k = (label: string) => Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), label, 32));
  return { enc: k("gb-pii-enc-v1"), mac: k("gb-pii-mac-v1") };
}

/** Passport number as compared: upper case, no spaces or dashes; 5-20 letters/digits, else null. */
export function normalizePassportNumber(raw: string): string | null {
  const n = raw.normalize("NFKC").toUpperCase().replace(/[\s-]/g, "");
  return /^[A-Z0-9]{5,20}$/.test(n) ? n : null;
}

export const identifierHash = (macKey: Buffer, kind: string, value: string): string =>
  createHmac("sha256", macKey).update(`${kind}:${value}`).digest("hex");

// ---------- Passwords: Argon2id (library default), OWASP-minimum parameters ----------
// m = 19 MiB, t = 2, p = 1 (OWASP password storage cheat sheet). Tune upward on the real VPS (docs/05).
const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => argonHash(password, ARGON);

export async function verifyPassword(hashed: string, password: string): Promise<boolean> {
  try {
    return await argonVerify(hashed, password);
  } catch {
    return false; // malformed hash must behave like a wrong password, never throw to the caller
  }
}

let dummy: Promise<string> | undefined;
/** Verified against when the account does not exist, so response time does not reveal which emails are registered. */
export const dummyHash = (): Promise<string> => (dummy ??= hashPassword(randomToken()));

// ---------- TOTP (RFC 6238 / RFC 4226) ----------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, "").toUpperCase()) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function hotp(secret: Buffer, counter: bigint, digits = 6, algo: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const h = createHmac(algo, secret).update(msg).digest();
  const off = h[h.length - 1]! & 0x0f;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return (bin % 10 ** digits).toString().padStart(digits, "0");
}

export const TOTP_PERIOD = 30;

/** Returns the matched time-step (for replay protection) or null. Accepts ±1 step of clock drift. */
export function verifyTotp(secret: Buffer, code: string, nowMs: number, window = 1): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(nowMs / 1000 / TOTP_PERIOD);
  let match: number | null = null;
  for (let w = -window; w <= window; w++) {
    // no early exit: constant work regardless of which step matches
    if (safeEqual(hotp(secret, BigInt(step + w)), code) && match === null) match = step + w;
  }
  return match;
}

export function otpauthUri(secretB32: string, accountEmail: string, issuer = "Globe Bridge"): string {
  const label = encodeURIComponent(`${issuer}:${accountEmail}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_PERIOD}`;
}
