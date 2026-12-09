import { Pool } from "pg";
import { generateKeyPair, importPKCS8, importSPKI } from "jose";
import { randomBytes } from "node:crypto";
import { buildApp } from "./server";

/**
 * Process entrypoint. Secrets come ONLY from the environment (injected from the secret store / compose secrets).
 * In production every secret is mandatory — there are no insecure defaults to fall back to.
 */
const env = process.env;
const prod = env["NODE_ENV"] === "production";
const need = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`Missing required environment variable ${k}`);
  return v;
};
const num = (k: string, d: number) => (env[k] ? Number(env[k]) : d);

async function jwtKeys() {
  if (env["JWT_PRIVATE_KEY"] && env["JWT_PUBLIC_KEY"]) {
    return {
      privateKey: await importPKCS8(env["JWT_PRIVATE_KEY"].replace(/\\n/g, "\n"), "EdDSA"),
      publicKey: await importSPKI(env["JWT_PUBLIC_KEY"].replace(/\\n/g, "\n"), "EdDSA"),
    };
  }
  if (prod) throw new Error("JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required in production");
  console.warn("⚠ using an EPHEMERAL JWT key pair (development only): tokens die on restart");
  return generateKeyPair("EdDSA", { crv: "Ed25519" });
}

function mfaKey(): Buffer {
  if (env["MFA_ENC_KEY"]) {
    const k = Buffer.from(env["MFA_ENC_KEY"], "base64");
    if (k.length !== 32) throw new Error("MFA_ENC_KEY must be 32 bytes, base64-encoded");
    return k;
  }
  if (prod) throw new Error("MFA_ENC_KEY is required in production");
  console.warn("⚠ using an EPHEMERAL MFA key (development only): enrolled factors become unreadable on restart");
  return randomBytes(32);
}

const app = await buildApp({
  appPool: new Pool({ connectionString: need("DATABASE_URL"), max: num("DB_POOL_MAX", 10) }),
  authPool: new Pool({ connectionString: need("AUTH_DATABASE_URL"), max: num("AUTH_DB_POOL_MAX", 5) }),
  jwt: await jwtKeys(),
  mfaKey: mfaKey(),
  now: () => new Date(),
  accessTtlSec: num("ACCESS_TTL_SEC", 600),
  refreshIdleSec: num("REFRESH_IDLE_SEC", 7 * 86_400),
  refreshAbsoluteSec: num("REFRESH_ABSOLUTE_SEC", 30 * 86_400),
  maxFailedAttempts: num("MAX_FAILED_ATTEMPTS", 5),
  lockoutSec: num("LOCKOUT_SEC", 900),
  allowedOrigins: (env["ALLOWED_ORIGINS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  cookieSecure: prod || env["COOKIE_SECURE"] === "true",
  trustProxy: env["TRUST_PROXY"] === "true",
  rateLimit: { global: num("RATE_LIMIT_GLOBAL", 300), login: num("RATE_LIMIT_LOGIN", 10) },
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
