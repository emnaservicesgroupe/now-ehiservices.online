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

for (const name of Object.keys(files)) {
  if (await exists(path.join(dir, name))) throw new Error(`${name} already exists in ${dir}; refusing to overwrite (rotating credentials is a deliberate operation)`);
}
for (const [name, content] of Object.entries(files)) {
  await writeFile(path.join(dir, name), content, { mode: 0o600, flag: "wx" });
}
console.log(`wrote ${Object.keys(files).length} credential files to ${dir} (mode 0600). Back them up in your password manager; they are not recoverable from the database.`);
