/**
 * Re-keys stored passport numbers (security audit A7). Dry run unless --apply. Runbook: docs/runbooks/pii-rekey.md.
 *
 *   DATABASE_URL_FILE=<owner url file> OLD_KEY_FILE=<old key file> NEW_KEY_FILE=<new key file> node rekey-pii.mjs [--apply]
 *
 * Keys are 32 bytes, base64, read from FILES so they never appear in shell history or process listings.
 * First move: until now the API used MFA_ENC_KEY as the passport master key, so OLD_KEY_FILE is the mfa_enc_key file.
 * To undo: run again with OLD_KEY_FILE and NEW_KEY_FILE swapped.
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { rekeyPassports } from "./pii-rekey";

const fail = (m: string): never => { console.error(`rekey-pii: ${m}`); process.exit(1); };
const path = (k: string) => process.env[k] ?? fail(`${k} is required`);
const key = (k: string): Buffer => {
  const b = Buffer.from(readFileSync(path(k), "utf8").trim(), "base64");
  return b.length === 32 ? b : fail(`${k} must hold a 32-byte key, base64-encoded`);
};
const apply = process.argv.includes("--apply");

const url = readFileSync(path("DATABASE_URL_FILE"), "utf8").trim();
const oldKey = key("OLD_KEY_FILE");
const newKey = key("NEW_KEY_FILE");

const db = new Client({ connectionString: url });
await db.connect();
try {
  const r = await rekeyPassports(db, oldKey, newKey, apply);
  console.log(r.applied
    ? `rekey-pii: ${r.rows} passport numbers moved to the new key and verified. Now give the API the new key (PII_ENC_KEY) and start it.`
    : `rekey-pii: DRY RUN: the old key opens all ${r.rows} passport numbers. Nothing was changed. Re-run with --apply.`);
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
} finally {
  await db.end();
}
