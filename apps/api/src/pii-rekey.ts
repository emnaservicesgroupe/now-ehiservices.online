import type { Client } from "pg";
import { decrypt, derivePiiKeys, encrypt, identifierHash, normalizePassportNumber } from "./security";

/**
 * Moves every stored passport number from one PII master key to another (security audit A7 / S-06):
 * each number is decrypted with the OLD key, encrypted again with the NEW key, and its duplicate-matching hash is
 * recomputed with the NEW key, so duplicate detection keeps working.
 *
 * Safety:
 * - Dry run unless `apply` is true: it then only proves that the old key opens EVERY row and writes nothing.
 * - One transaction, table locked against writes: either every row moves or none does.
 * - Every new value is decrypted again and compared before COMMIT.
 * - The passport triggers are paused inside the transaction, so a re-key does not count as an edit: verification
 *   status, timestamps, duplicate reviews and expiry dates stay exactly as they were.
 * - Reversible: run it again with the two keys swapped.
 * Must run with the database OWNER connection (it pauses triggers), with the API stopped. See docs/runbooks/pii-rekey.md.
 */
export async function rekeyPassports(db: Client, oldMaster: Buffer, newMaster: Buffer, apply: boolean): Promise<{ rows: number; applied: boolean }> {
  if (oldMaster.equals(newMaster)) throw new Error("the old and the new key are the same");
  const oldK = derivePiiKeys(oldMaster);
  const newK = derivePiiKeys(newMaster);
  await db.query("BEGIN");
  try {
    await db.query("LOCK TABLE passports IN EXCLUSIVE MODE"); // reads still work; no write can slip in between
    const rows = (await db.query("SELECT id, number_enc, number_hash FROM passports ORDER BY id")).rows;
    const plan = rows.map((r) => {
      let n: string;
      try { n = decrypt(oldK.enc, r.number_enc); } catch { throw new Error(`passport ${r.id}: the OLD key does not open this number; nothing was changed`); }
      if (normalizePassportNumber(n) !== n) throw new Error(`passport ${r.id}: decrypted value is not a normalized number; nothing was changed`);
      if (identifierHash(oldK.mac, "passport", n) !== r.number_hash) throw new Error(`passport ${r.id}: stored hash does not match the OLD key; nothing was changed`);
      const enc = encrypt(newK.enc, n);
      if (decrypt(newK.enc, enc) !== n) throw new Error(`passport ${r.id}: re-encryption check failed; nothing was changed`);
      return { id: r.id as string, enc, hash: identifierHash(newK.mac, "passport", n) };
    });
    if (!apply) {
      await db.query("ROLLBACK");
      return { rows: plan.length, applied: false };
    }
    await db.query("ALTER TABLE passports DISABLE TRIGGER USER");
    for (const p of plan) await db.query("UPDATE passports SET number_enc=$2, number_hash=$3 WHERE id=$1", [p.id, p.enc, p.hash]);
    await db.query("ALTER TABLE passports ENABLE TRIGGER USER");
    // read back what was written and prove the NEW key opens it
    const check = (await db.query("SELECT id, number_enc, number_hash FROM passports ORDER BY id")).rows;
    for (const r of check) {
      const n = decrypt(newK.enc, r.number_enc);
      if (identifierHash(newK.mac, "passport", n) !== r.number_hash) throw new Error(`passport ${r.id}: verification after re-key failed`);
    }
    await db.query(
      "INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail) VALUES (NULL,'pii.rekeyed','system',NULL,$1)",
      [JSON.stringify({ table: "passports", rows: plan.length })],
    );
    await db.query("COMMIT");
    return { rows: plan.length, applied: true };
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}
