/**
 * Loads the flyer job offers (./flyer-jobs.ts) into the CRM as DRAFT job orders under one employer.
 * Staff then open CRM → Jobs, check each draft (employer, wording, eligibility) and publish it; the website shows
 * only published jobs. Safe to run twice: a job whose title already exists (not archived) under that employer is skipped.
 * Uses the database OWNER connection, like provision-owner (the application roles are bound to a signed-in user).
 *
 *   EMPLOYER_ID=<uuid of an active employer> [CREATOR_EMAIL=owner@…] DATABASE_URL_FILE=/path node seed-flyer-jobs.mjs
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { FLYER_JOBS } from "./flyer-jobs";

const read = (k: string): string | undefined => {
  const f = process.env[`${k}_FILE`];
  return process.env[k] ?? (f ? readFileSync(f, "utf8").replace(/\r?\n$/, "") : undefined);
};
const fail = (m: string): never => { console.error(`seed-flyer-jobs: ${m}`); process.exit(1); };

const url = read("DATABASE_URL") ?? fail("DATABASE_URL (or DATABASE_URL_FILE) is required — the owner/migrator connection");
const employerId = (process.env["EMPLOYER_ID"] ?? fail("EMPLOYER_ID is required: the employer the jobs belong to")).trim();
if (!/^[0-9a-f-]{36}$/i.test(employerId)) fail("EMPLOYER_ID is not a uuid");
const creatorEmail = process.env["CREATOR_EMAIL"]?.trim().toLowerCase();

const db = new Client({ connectionString: url });
await db.connect();
try {
  await db.query("BEGIN");
  const emp = (await db.query("SELECT status FROM employers WHERE id=$1", [employerId])).rows[0];
  if (!emp) fail("no employer with that id");
  if (emp.status !== "active") fail("that employer is not active");
  const creator = (creatorEmail
    ? await db.query("SELECT id FROM users WHERE lower(email)=$1", [creatorEmail])
    : await db.query("SELECT id FROM users WHERE is_owner ORDER BY created_at LIMIT 1")).rows[0]?.id as string | undefined;
  if (!creator) fail(creatorEmail ? "no user with CREATOR_EMAIL" : "no owner account yet (run provision-owner first)");

  let added = 0;
  for (const j of FLYER_JOBS) {
    const exists = await db.query("SELECT 1 FROM jobs WHERE employer_id=$1 AND lower(title)=lower($2) AND archived_at IS NULL", [employerId, j.title]);
    if (exists.rowCount) { console.log(`skip  ${j.title} (already there)`); continue; }
    const r = await db.query(
      `INSERT INTO jobs (employer_id, title, title_ar, country, city, positions, salary_min, salary_max, currency, gross_net,
         hours_per_week, accommodation, meals, eligibility, description, publication_status, salary_public, creator_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'draft',true,$16) RETURNING id`,
      [employerId, j.title, j.titleAr, j.country, j.city, j.positions, j.salaryMin, j.salaryMax, j.currency, j.grossNet,
        j.hoursPerWeek, j.accommodation, j.meals, j.eligibility, j.description, creator]);
    await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail) VALUES ($1,'job.created','job',$2,$3)",
      [creator, r.rows[0].id, JSON.stringify({ employerId, status: "draft", source: "flyer-seed", key: j.key })]);
    added++;
    console.log(`added ${j.title} (draft)${j.needsReview ? `  ⚠ review before publishing: ${j.needsReview}` : ""}`);
  }
  await db.query("COMMIT");
  console.log(`${added} draft job(s) added. Review and publish them in CRM → Jobs.`);
} catch (e) {
  await db.query("ROLLBACK").catch(() => undefined);
  throw e;
} finally {
  await db.end();
}
