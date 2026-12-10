import type { Pool, PoolClient } from "pg";

/**
 * Run `fn` inside a transaction scoped to an actor. `app.actor_id` is set with SET LOCAL semantics
 * (set_config(..., true)) so it cannot leak across pooled connections (works with PgBouncer
 * transaction pooling). RLS policies read it; with no actor, every scoped table returns nothing.
 */
export async function withActor<T>(pool: Pool, actorId: string | null, fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    if (actorId !== null) await db.query("SELECT set_config('app.actor_id', $1, true)", [actorId]);
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}
