// Runs the BUILT artifacts (dist/api/*.mjs) exactly as the production image will: NODE_ENV=production, every
// credential delivered as a file (*_FILE), migrator giving the DB roles their logins, fail-closed on missing config.
//   node scripts/verify-bundle.mjs <admin-connection-url>        (run `node scripts/build-server.mjs` first)
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import pg from "pg";

const adminUrl = process.argv[2];
if (!adminUrl) throw new Error("usage: verify-bundle <admin-connection-url>");
const DB = "gb_dist_check";
const PORT = 4107;
const withDb = (user, pass) => { const u = new URL(adminUrl); u.pathname = "/" + DB; if (user) { u.username = user; u.password = pass; } return u.toString(); };
const rnd = () => randomBytes(18).toString("base64url");
const ok = (m) => console.log("  ✓", m);

const dir = await mkdtemp(path.join(tmpdir(), "gb-dist-"));
const f = async (name, content) => { const p = path.join(dir, name); await writeFile(p, content, { mode: 0o600 }); return p; };
const appPw = rnd(), authPw = rnd();
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const files = {
  DATABASE_URL_FILE: await f("owner-url", withDb()),
  APP_DB_PASSWORD_FILE: await f("app-pw", appPw),
  AUTH_DB_PASSWORD_FILE: await f("auth-pw", authPw),
};
const apiFiles = {
  DATABASE_URL_FILE: await f("app-url", withDb("gb_app", appPw)),
  AUTH_DATABASE_URL_FILE: await f("auth-url", withDb("gb_auth", authPw)),
  JWT_PRIVATE_KEY_FILE: await f("jwt-priv", privateKey.export({ type: "pkcs8", format: "pem" })),
  JWT_PUBLIC_KEY_FILE: await f("jwt-pub", publicKey.export({ type: "spki", format: "pem" })),
  MFA_ENC_KEY_FILE: await f("mfa-key", randomBytes(32).toString("base64")),
};
const sensitive = [appPw, authPw, privateKey.export({ type: "pkcs8", format: "pem" }).split("\n")[1]];

let api;
try {
  // Same step the Dockerfile runs: install the single native dependency next to the bundle (per-platform binary).
  const npmI = spawnSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--prefix", "dist/api"], { encoding: "utf8" });
  assert.equal(npmI.status, 0, npmI.stderr);

  const root = new pg.Client({ connectionString: adminUrl });
  await root.connect();
  await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await root.query(`CREATE DATABASE ${DB}`);
  await root.end();

  // 1. migrator bundle
  const env = { ...process.env, ...files, MIGRATIONS_DIR: "dist/api/migrations" };
  const m1 = spawnSync(process.execPath, ["dist/api/migrate.mjs"], { env, encoding: "utf8" });
  assert.equal(m1.status, 0, m1.stderr);
  // Derived from the shipped files, so adding a migration never needs this script edited.
  // Files the code reads at runtime must travel with the bundle (the Albania I-Form template).
  const tpl = await readFile("dist/api/assets/i-form-template.docx");
  assert.ok(((await stat("dist/api/assets/i-form-template.docx")).mode & 0o004) !== 0, "the template must be readable by the non-root container user");
  assert.ok(tpl.length > 5_000 && tpl.subarray(0, 2).toString() === "PK", "I-Form template must be shipped in the bundle");
  const shipped = (await readdir("dist/api/migrations")).filter((f) => f.endsWith(".sql")).sort();
  assert.ok(shipped.length >= 6, "migrations must be shipped in the bundle");
  assert.ok(m1.stdout.includes(`applied: ${shipped.join(", ")}`), `first run must apply every shipped migration in order (${shipped.join(", ")}); got: ${m1.stdout}`);
  assert.match(m1.stdout, /login enabled for role gb_app/);
  assert.match(m1.stdout, /login enabled for role gb_auth/);
  const m2 = spawnSync(process.execPath, ["dist/api/migrate.mjs"], { env, encoding: "utf8" });
  assert.equal(m2.status, 0);
  assert.match(m2.stdout, new RegExp(`applied: none; already applied: ${shipped.length}`));
  ok("migrator bundle applies all migrations, enables the DB role logins from files, and is idempotent");
  const noUrl = spawnSync(process.execPath, ["dist/api/migrate.mjs"], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.notEqual(noUrl.status, 0);
  ok("migrator refuses to run without a database URL");

  const admin = new pg.Client({ connectionString: withDb() });
  await admin.connect();

  // 1b. first-owner provisioning (bundled one-time command)
  const ownerPw = rnd() + "Zz9";
  const pwFile = await f("owner-pw", ownerPw);
  const penv = { PATH: process.env.PATH, DATABASE_URL_FILE: files.DATABASE_URL_FILE, OWNER_EMAIL: "Owner@Dist.Test", OWNER_NAME: "Dist Owner", ENTITY_NAME: "Dist Check Entity", OWNER_PASSWORD_FILE: pwFile };
  const weak = await f("weak-pw", "short");
  const bad = spawnSync(process.execPath, ["dist/api/provision-owner.mjs"], { env: { ...penv, OWNER_PASSWORD_FILE: weak }, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /at least 12 characters/);
  const prov = spawnSync(process.execPath, ["dist/api/provision-owner.mjs"], { env: penv, encoding: "utf8" });
  assert.equal(prov.status, 0, prov.stderr);
  assert.match(prov.stdout, /owner account created for owner@dist\.test/);
  const again = spawnSync(process.execPath, ["dist/api/provision-owner.mjs"], { env: penv, encoding: "utf8" });
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already exists/);
  const row = (await admin.query("SELECT is_owner, mfa_required FROM users WHERE email='owner@dist.test'")).rows[0];
  assert.deepEqual(row, { is_owner: true, mfa_required: true });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM legal_entities")).rows[0].n, 1);
  assert.ok(!(await admin.query("SELECT password_hash FROM user_credentials")).rows[0].password_hash.includes(ownerPw));
  ok("first-owner provisioning: rejects weak input, creates the owner with MFA required, stores only an Argon2 hash, refuses to run twice");

  // 2. API bundle must fail closed when production config is missing
  const dbOnly = { DATABASE_URL_FILE: apiFiles.DATABASE_URL_FILE, AUTH_DATABASE_URL_FILE: apiFiles.AUTH_DATABASE_URL_FILE };
  // The virus-scanner rule is checked on its own; the JWT check below switches the scanner rule off so each message is seen on its own.
  const noScanner = spawnSync(process.execPath, ["dist/api/main.mjs"], { env: { PATH: process.env.PATH, NODE_ENV: "production", ...dbOnly }, encoding: "utf8", timeout: 20000 });
  assert.notEqual(noScanner.status, 0);
  assert.match(noScanner.stderr, /CLAMD_HOST is required in production/);
  ok("API refuses to start in production without a virus scanner unless DOCUMENT_SCAN=off is set on purpose");
  const bare = spawnSync(process.execPath, ["dist/api/main.mjs"], { env: { PATH: process.env.PATH, NODE_ENV: "production", DOCUMENT_SCAN: "off", ...dbOnly }, encoding: "utf8", timeout: 20000 });
  assert.notEqual(bare.status, 0);
  assert.match(bare.stderr, /JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required in production/);
  ok("API refuses to start in production without JWT keys (no insecure fallback)");

  // 3. start the real bundle in production mode (no ClamAV in this check, so the scan is switched off knowingly)
  const logs = [];
  api = spawn(process.execPath, ["dist/api/main.mjs"], {
    env: { PATH: process.env.PATH, NODE_ENV: "production", DOCUMENT_SCAN: "off", PORT: String(PORT), ALLOWED_ORIGINS: "https://site.test", RATE_LIMIT_PUBLIC: "3", ...apiFiles },
    stdio: ["ignore", "pipe", "pipe"],
  });
  api.stdout.on("data", (d) => logs.push(String(d)));
  api.stderr.on("data", (d) => logs.push(String(d)));
  const exited = new Promise((r) => api.on("exit", (code, sig) => r({ code, sig })));
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/healthz")).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); if (i === 59) throw new Error("API did not start:\n" + logs.join("")); }
  ok("production API bundle starts with every credential supplied as a file");

  const ready = await fetch(base + "/readyz");
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("x-powered-by"), null);
  assert.match(ready.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  ok("readiness reaches both DB roles; hardening headers present; no X-Powered-By");

  const H = { "content-type": "application/json", "x-gb-csrf": "1", origin: "https://site.test" };
  // the provisioned owner can sign in through the real built API; MFA enrolment is then mandatory
  const login = await fetch(base + "/api/v1/auth/login", { method: "POST", headers: H, body: JSON.stringify({ email: "owner@dist.test", password: ownerPw }) });
  assert.equal(login.status, 200);
  const lb = await login.json();
  assert.deepEqual(lb.mfa, { enrolled: false, required: true, passed: false });
  const setCookie = login.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.equal((await fetch(base + "/api/v1/candidates", { headers: { authorization: `Bearer ${lb.accessToken}` } })).status, 403);
  ok("provisioned owner signs in through the production bundle; cookie is Secure+HttpOnly+SameSite=Strict; business routes stay locked until MFA is set up");
  const lead = (email) => JSON.stringify({ interest: "other", fullName: "Dist Check", email, locale: "en", consent: true });
  const r1 = await fetch(base + "/api/v1/public/inquiries", { method: "POST", headers: H, body: lead("dist1@example.test") });
  assert.equal(r1.status, 202);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM inquiries WHERE email='dist1@example.test'")).rows[0].n, 1);
  ok("public inquiry written to PostgreSQL through the SECURITY DEFINER path under the non-owner role");
  assert.equal((await fetch(base + "/api/v1/public/inquiries", { method: "POST", headers: { ...H, origin: "https://evil.test" }, body: lead("evil@example.test") })).status, 403);
  assert.equal((await fetch(base + "/api/v1/candidates")).status, 401);
  assert.equal((await fetch(base + "/api/v1/auth/login", { method: "POST", headers: H, body: JSON.stringify({ email: "nobody@example.test", password: "x".repeat(12) }) })).status, 401);
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await fetch(base + "/api/v1/public/inquiries", { method: "POST", headers: H, body: lead(`dist-rl${i}@example.test`) })).status);
  assert.ok(codes.includes(429), `expected a 429 in ${codes}`);
  ok("CSRF/origin, authentication and rate limiting all enforced in the built bundle");

  // 4. graceful shutdown (rolling deploys behind the load balancer)
  api.kill("SIGTERM");
  const res = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 8000))]);
  assert.notEqual(res, "timeout", "API did not exit after SIGTERM");
  assert.equal(res.code, 0);
  ok("SIGTERM drains and exits 0 (graceful shutdown)");

  const all = logs.join("");
  for (const s of [...sensitive, ownerPw]) assert.ok(!all.includes(s), "a credential leaked into the process logs");
  ok("no credential or key material appears in the process logs");
  await admin.end();
  console.log("\nBUNDLE VERIFIED");
} catch (e) {
  console.error("\nBUNDLE CHECK FAILED:", e);
  process.exitCode = 1;
} finally {
  try { api?.kill("SIGKILL"); } catch {}
  await rm(dir, { recursive: true, force: true });
  try { const c = new pg.Client({ connectionString: adminUrl }); await c.connect(); await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await c.end(); } catch {}
}
