/**
 * One-time bootstrap: creates the legal entity (if none) and the FIRST owner account.
 * Refuses to run if an owner already exists — afterwards accounts are created inside the CRM, never by this tool.
 * Uses the database OWNER connection (the application roles deliberately cannot insert users).
 *
 *   OWNER_EMAIL=… OWNER_NAME=… ENTITY_NAME=… OWNER_PASSWORD_FILE=/path DATABASE_URL_FILE=/path node provision-owner.mjs
 *
 * The owner chooses their own strong passphrase (≥ 12 characters) and supplies it as a FILE, so it never appears in
 * shell history, process listings or `docker inspect`. MFA is mandatory for the owner: enrolment is forced at first sign-in.
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { hashPassword } from "./security";

const read = (k: string): string | undefined => {
  const f = process.env[`${k}_FILE`];
  return process.env[k] ?? (f ? readFileSync(f, "utf8").replace(/\r?\n$/, "") : undefined);
};
const fail = (m: string): never => { console.error(`provision-owner: ${m}`); process.exit(1); };

const url = read("DATABASE_URL") ?? fail("DATABASE_URL (or DATABASE_URL_FILE) is required — the owner/migrator connection");
const email = (process.env["OWNER_EMAIL"] ?? fail("OWNER_EMAIL is required")).trim().toLowerCase();
const name = (process.env["OWNER_NAME"] ?? fail("OWNER_NAME is required")).trim();
const entityName = (process.env["ENTITY_NAME"] ?? "Globe Bridge Solutions SHPK").trim();
const passphrase = read("OWNER_PASSWORD") ?? fail("OWNER_PASSWORD_FILE (or OWNER_PASSWORD) is required");

if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail("OWNER_EMAIL is not a valid address");
if (name.length < 2) fail("OWNER_NAME is too short");
if (passphrase.length < 12) fail("the passphrase must be at least 12 characters");
if (passphrase.toLowerCase().includes(email.split("@")[0]!)) fail("the passphrase must not contain the e-mail name");
if (passphrase.length > 256) fail("the passphrase must be at most 256 characters");

const db = new Client({ connectionString: url });
await db.connect();
try {
  await db.query("BEGIN");
  await db.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE"); // two concurrent runs cannot both pass the check below
  const existing = await db.query("SELECT 1 FROM users WHERE is_owner LIMIT 1");
  if (existing.rowCount) fail("an owner account already exists; this one-time command refuses to create another");

  if (!(await db.query("SELECT 1 FROM legal_entities LIMIT 1")).rowCount) {
    await db.query("INSERT INTO legal_entities (name) VALUES ($1)", [entityName]);
  }
  const u = await db.query("INSERT INTO users (email, display_name, is_owner, mfa_required) VALUES ($1,$2,true,true) RETURNING id", [email, name]);
  const id = u.rows[0].id as string;
  await db.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, await hashPassword(passphrase)]);
  await db.query("INSERT INTO scope_grants (user_id, permission, scope_kind, reason) VALUES ($1,'*:*','all','initial owner')", [id]);
  await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail) VALUES (NULL,'owner.provisioned','user',$1,'{}')", [id]);
  await db.query("COMMIT");
  console.log(`owner account created for ${email}. Sign in to the CRM; two-factor setup is required at first sign-in.`);
} catch (e) {
  await db.query("ROLLBACK").catch(() => undefined);
  throw e;
} finally {
  await db.end();
}
