import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Client, PoolClient } from "pg";

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

const LOCK_KEY = 727_001; // advisory lock: one migrator at a time

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

export type MigrateResult = Readonly<{ applied: string[]; skipped: string[] }>;

/**
 * Forward-only, checksummed migrations. Each file runs in its own transaction.
 * An already-applied file whose content changed is a hard error (never edit a shipped migration).
 */
export async function migrate(db: Client | PoolClient, dir: string = MIGRATIONS_DIR): Promise<MigrateResult> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  await db.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map<string, string>(
      (await db.query<{ version: string; checksum: string }>("SELECT version, checksum FROM schema_migrations"))
        .rows.map((r) => [r.version, r.checksum]),
    );
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      const sql = await readFile(path.join(dir, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const prev = done.get(file);
      if (prev !== undefined) {
        if (prev !== checksum) throw new MigrationError(`Migration ${file} was modified after being applied`);
        skipped.push(file);
        continue;
      }
      try {
        await db.query("BEGIN");
        await db.query(sql);
        await db.query("INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)", [file, checksum]);
        await db.query("COMMIT");
      } catch (err) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw new MigrationError(`Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      applied.push(file);
    }
    return { applied, skipped };
  } finally {
    await db.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}
