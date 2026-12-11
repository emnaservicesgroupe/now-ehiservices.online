// Generates every deployment credential as an individual 0600 file. Nothing is printed. Safe to re-run: refuses to overwrite.
//   node scripts/init-secrets.mjs /opt/globe-bridge/secrets
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: init-secrets <directory>");
await mkdir(dir, { recursive: true, mode: 0o700 });
await chmod(dir, 0o700);

const exists = (p) => stat(p).then(() => true, () => false);
const rnd = () => randomBytes(24).toString("base64url"); // URL-safe: no escaping needed inside connection URLs
const ownerPw = rnd(), appPw = rnd(), authPw = rnd();
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const url = (user, pw) => `postgres://${user}:${pw}@postgres:5432/globebridge`;

const files = {
  postgres_password: ownerPw,
  db_owner_url: url("gb_owner", ownerPw),
  db_app_password: appPw,
  db_auth_password: authPw,
  db_app_url: url("gb_app", appPw),
  db_auth_url: url("gb_auth", authPw),
  jwt_private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  jwt_public_key: publicKey.export({ type: "spki", format: "pem" }),
  mfa_enc_key: randomBytes(32).toString("base64"),
};

const present = [];
for (const name of Object.keys(files)) if (await exists(path.join(dir, name))) present.push(name);
let wrote = 0;
if (present.length === 0) {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content, { mode: 0o600, flag: "wx" });
    wrote++;
  }
} else if (present.length !== Object.keys(files).length) {
  throw new Error(`${present[0]} already exists in ${dir} but the set is incomplete; refusing to overwrite (rotating credentials is a deliberate operation)`);
} // a complete set is left exactly as it is: re-running only adds the optional files below

// Optional document-bucket keys (Cloudflare R2 or any S3-compatible bucket). Empty placeholders let the stack start without a
// bucket (files then stay in PostgreSQL); paste the real values here, set S3_ENDPOINT / S3_BUCKET in deploy.vars, and redeploy.
for (const name of ["s3_access_key_id", "s3_secret_access_key"]) {
  if (!(await exists(path.join(dir, name)))) { await writeFile(path.join(dir, name), "", { mode: 0o600, flag: "wx" }); wrote++; }
}
console.log(wrote ? `wrote ${wrote} credential files to ${dir} (mode 0600). Back them up in your password manager; they are not recoverable from the database.` : `${dir} is already complete; nothing changed.`);
