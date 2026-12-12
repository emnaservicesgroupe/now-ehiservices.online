import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { MAX_PHOTO_BYTES } from "./candidate-forms";
import { readImageInfo } from "./image-info";
import { makeThumbnail } from "./photo-thumb";

const MIN_PHOTO_PX = 100; // same rule as an upload by staff (candidate-forms.ts)

/** What happened to the applicant's photo when the application became a candidate. Everything but "imported" leaves the file on the application. */
export type PhotoImport = "none" | "imported" | "too_large" | "too_small" | "invalid" | "not_allowed";

/**
 * Puts the photo from a website application on the candidate it just created, with the same checks as a photo uploaded by staff
 * (type decided from the bytes, at least 100×100 px, at most 3 MB, a thumbnail that really decodes). A photo that does not pass is
 * skipped, never forced in: the approval still stands and staff can upload a better one. Runs in a savepoint so a refusal by the
 * database (the person may not edit this candidate) cannot undo the approval.
 */
export async function importApplicationPhoto(db: PoolClient, inquiryId: string, candidateId: string, actorId: string, requestId: string): Promise<PhotoImport> {
  const row = (await db.query("SELECT * FROM gb.application_photo_for_import($1)", [inquiryId])).rows[0] as { content_type: string; data: Buffer } | undefined;
  if (!row) return "none";
  const bytes = row.data;
  if (bytes.length > MAX_PHOTO_BYTES) return "too_large";
  const info = readImageInfo(bytes);
  if (!info) return "invalid";
  if (info.width < MIN_PHOTO_PX || info.height < MIN_PHOTO_PX) return "too_small";
  const thumb = await makeThumbnail(bytes);
  if (!thumb) return "invalid";
  const sha = createHash("sha256").update(bytes).digest("hex");

  await db.query("SAVEPOINT application_photo");
  try {
    const ins = await db.query(
      `INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, thumb, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [candidateId, info.contentType, info.width, info.height, bytes.length, sha, bytes, thumb, actorId]);
    await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'candidate.photo_added','candidate',$2,$3,$4)",
      [actorId, candidateId, JSON.stringify({ photoId: ins.rows[0].id, bytes: bytes.length, contentType: info.contentType, source: "website application" }), requestId]);
    await db.query("RELEASE SAVEPOINT application_photo");
    return "imported";
  } catch {
    await db.query("ROLLBACK TO SAVEPOINT application_photo");
    return "not_allowed";
  }
}
