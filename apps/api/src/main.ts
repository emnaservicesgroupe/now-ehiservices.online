import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { generateKeyPair, importPKCS8, importSPKI } from "jose";
import { randomBytes } from "node:crypto";
import { buildApp } from "./server";
import { clamdScanner, s3FileStore } from "./document-services";

/**
 * Process entrypoint. Secrets come ONLY from the environment (injected from the secret store / compose secrets).
 * In production every secret is mandatory — there are no insecure defaults to fall back to.
 */
const env = process.env;
const prod = env["NODE_ENV"] === "production";
/** KEY, or the file named by KEY_FILE (Docker/compose file mounts keep values out of `docker inspect` and process listings). */
const read = (k: string): string | undefined => {
  const f = env[`${k}_FILE`];
  return env[k] ?? (f ? readFileSync(f, "utf8").trim() : undefined);
};
const need = (k: string): string => {
  const v = read(k);
  if (!v) throw new Error(`Missing required configuration ${k} (or ${k}_FILE)`);
  return v;
};
const num = (k: string, d: number) => (env[k] ? Number(env[k]) : d);

async function jwtKeys() {
  const priv = read("JWT_PRIVATE_KEY"), pub = read("JWT_PUBLIC_KEY");
  if (priv && pub) {
    return { privateKey: await importPKCS8(priv.replace(/\\n/g, "\n"), "EdDSA"), publicKey: await importSPKI(pub.replace(/\\n/g, "\n"), "EdDSA") };
  }
  if (prod) throw new Error("JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required in production");
  console.warn("⚠ using an EPHEMERAL JWT key pair (development only): tokens die on restart");
  return generateKeyPair("EdDSA", { crv: "Ed25519" });
}

function mfaKey(): Buffer {
  const raw = read("MFA_ENC_KEY");
  if (raw) {
    const k = Buffer.from(raw, "base64");
    if (k.length !== 32) throw new Error("MFA_ENC_KEY must be 32 bytes, base64-encoded");
    return k;
  }
  if (prod) throw new Error("MFA_ENC_KEY is required in production");
  console.warn("⚠ using an EPHEMERAL MFA key (development only): enrolled factors become unreadable on restart");
  return randomBytes(32);
}

/** Optional own key for passport numbers; without it one is derived from MFA_ENC_KEY (HKDF, separate labels). */
function piiKey(): Buffer | undefined {
  const raw = read("PII_ENC_KEY");
  if (!raw) return undefined;
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error("PII_ENC_KEY must be 32 bytes, base64-encoded");
  return k;
}

/**
 * Which proxy hops may set the client address (X-Forwarded-For). A number trusts exactly that many hops nearest to us,
 * so a client cannot pick its own address by sending the header itself (audit S-05); "true" trusts every hop and is
 * refused in production. Addresses or CIDR ranges (comma-separated) are also accepted.
 */
function trustProxy(raw: string | undefined): boolean | number | string {
  const v = (raw ?? "").trim();
  if (v === "" || v === "false") return false;
  if (/^\d+$/.test(v)) return Number(v);
  if (v === "true") {
    if (prod) throw new Error("TRUST_PROXY=true trusts any client-sent X-Forwarded-For; set the number of proxy hops (1 behind Traefik)");
    return true;
  }
  return v;
}

/** Antivirus (ClamAV over the network) and the private document bucket. Both optional in development; production must
 *  have a scanner unless the owner knowingly turns the check off with DOCUMENT_SCAN=off. */
function documentServices() {
  const clamHost = read("CLAMD_HOST");
  const scanner = clamHost ? clamdScanner({ host: clamHost, port: num("CLAMD_PORT", 3310), timeoutMs: num("CLAMD_TIMEOUT_MS", 30_000) }) : undefined;
  if (!scanner) {
    if (prod && env["DOCUMENT_SCAN"] !== "off") throw new Error("CLAMD_HOST is required in production (set DOCUMENT_SCAN=off only to run knowingly without a virus scan)");
    console.warn("⚠ uploaded documents are NOT virus-scanned (no CLAMD_HOST)");
  }
  const endpoint = read("S3_ENDPOINT");
  const fileStore = endpoint
    ? s3FileStore({ endpoint, bucket: need("S3_BUCKET"), accessKeyId: need("S3_ACCESS_KEY_ID"), secretAccessKey: need("S3_SECRET_ACCESS_KEY"), region: env["S3_REGION"] ?? "auto" })
    : undefined;
  if (!fileStore) console.warn("⚠ document files are stored inside PostgreSQL (no S3_ENDPOINT)");
  return { ...(scanner ? { scanner } : {}), ...(fileStore ? { fileStore } : {}) };
}

const pii = piiKey();
const app = await buildApp({
  ...(pii ? { piiKey: pii } : {}),
  ...documentServices(),
  appPool: new Pool({ connectionString: need("DATABASE_URL"), max: num("DB_POOL_MAX", 10) }),
  authPool: new Pool({ connectionString: need("AUTH_DATABASE_URL"), max: num("AUTH_DB_POOL_MAX", 5) }),
  jwt: await jwtKeys(),
  mfaKey: mfaKey(),
  now: () => new Date(),
  accessTtlSec: num("ACCESS_TTL_SEC", 600),
  refreshIdleSec: num("REFRESH_IDLE_SEC", 7 * 86_400),
  refreshAbsoluteSec: num("REFRESH_ABSOLUTE_SEC", 30 * 86_400),
  maxFailedAttempts: num("MAX_FAILED_ATTEMPTS", 5),
  accountMaxFailedAttempts: num("ACCOUNT_MAX_FAILED_ATTEMPTS", 50),
  lockoutSec: num("LOCKOUT_SEC", 900),
  allowedOrigins: (env["ALLOWED_ORIGINS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  cookieSecure: prod || env["COOKIE_SECURE"] === "true",
  trustProxy: trustProxy(env["TRUST_PROXY"]),
  rateLimit: { global: num("RATE_LIMIT_GLOBAL", 300), login: num("RATE_LIMIT_LOGIN", 10), public: num("RATE_LIMIT_PUBLIC", 5) },
  logger: true,
});

const shutdown = async (sig: string) => {
  app.log.info({ sig }, "shutting down");
  await app.close(); // stops accepting, drains in-flight requests (graceful, for rolling deploys behind the LB)
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: "0.0.0.0", port: num("PORT", 4000) });
