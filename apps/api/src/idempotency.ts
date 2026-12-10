import type { PoolClient } from "pg";
import { HttpError } from "./errors";

/**
 * Idempotent write (docs/03 §idempotency). The key row is inserted in the SAME transaction as the work, so a
 * crash never leaves a key without its effect; two concurrent identical requests serialize on the unique index.
 */
export async function idempotent(
  db: PoolClient, actorId: string, route: string, key: string, requestHash: string,
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<{ status: number; body: unknown; replayed: boolean }> {
  const ins = await db.query(
    "INSERT INTO idempotency_keys (actor_id, route, key, request_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING 1",
    [actorId, route, key, requestHash],
  );
  if (ins.rowCount === 1) {
    const out = await run();
    await db.query("UPDATE idempotency_keys SET response=$4 WHERE actor_id=$1 AND route=$2 AND key=$3", [actorId, route, key, JSON.stringify(out)]);
    return { ...out, replayed: false };
  }
  const prev = (await db.query("SELECT request_hash, response FROM idempotency_keys WHERE actor_id=$1 AND route=$2 AND key=$3", [actorId, route, key])).rows[0];
  if (!prev || prev.request_hash !== requestHash) {
    throw new HttpError(422, "idempotency.key_reuse", "This Idempotency-Key was already used with a different request.");
  }
  if (!prev.response) throw new HttpError(409, "idempotency.in_progress", "A request with this key is still being processed.");
  return { ...prev.response, replayed: true };
}

