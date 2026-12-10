import { readFileSync } from "node:fs";
import { Client } from "pg";
import { migrate } from "./migrate";

/** Reads KEY, or the file named by KEY_FILE (Docker/compose secrets). */
const read = (k: string): string | undefined => {
  const f = process.env[`${k}_FILE`];
  return process.env[k] ?? (f ? readFileSync(f, "utf8").trim() : undefined);
};

const url = read("DATABASE_URL");
if (!url) {
  console.error("DATABASE_URL (or DATABASE_URL_FILE) is required — the migrator/owner role, NOT the application role.");
  process.exit(1);
}

const client = new Client({ connectionString: url });
await client.connect();
try {
  const { applied, skipped } = await migrate(client, process.env["MIGRATIONS_DIR"]);
  console.log(`applied: ${applied.length ? applied.join(", ") : "none"}; already applied: ${skipped.length}`);

  // The migrations create gb_app / gb_auth as NOLOGIN. Deployment gives them their login credentials here,
  // so no credential ever lives in a migration file or in git. ALTER ROLE cannot take bind parameters: format(%L) quotes safely.
  for (const [role, key] of [["gb_app", "APP_DB_PASSWORD"], ["gb_auth", "AUTH_DB_PASSWORD"]] as const) {
    const value = read(key);
    if (!value) continue;
    const { rows } = await client.query("SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS stmt", [role, value]);
    await client.query(rows[0].stmt);
    console.log(`login enabled for role ${role}`);
  }
} finally {
  await client.end();
}
