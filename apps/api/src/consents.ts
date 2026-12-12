import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// A candidate's recorded consent to share their profile with ONE employer (migration 0045, owner decision D-45).
// Recording and withdrawing go through checked database functions; the share links ask for the consent every time they are used,
// so withdrawing it ends the candidate's presence on every live link of that employer at once.

const idParam = z.strictObject({ id: z.uuid() });
const childParam = z.strictObject({ id: z.uuid(), consentId: z.uuid() });
const day = z.iso.date();
const recordBody = z.strictObject({
  employerId: z.uuid(),
  givenOn: day,
  method: z.enum(["signed_form", "recorded_call", "written_message", "in_person"]),
  sharePhoto: z.boolean().default(true),
  shareContacts: z.boolean().default(false),
  note: z.string().trim().max(1000).optional(),
  expiresOn: day.optional(),
});
const withdrawBody = z.strictObject({ reason: z.string().trim().min(3).max(1000) });

type Row = Record<string, any>;
const toConsent = (r: Row) => ({
  id: r.id, employer: { id: r.employer_id, name: r.employer_name }, givenOn: r.given_on, method: r.method,
  sharePhoto: r.share_photo, shareContacts: r.share_contacts, note: r.note, expiresOn: r.expires_on,
  recordedAt: r.recorded_at, recordedByName: r.recorded_by_name,
  withdrawnAt: r.withdrawn_at, withdrawnByName: r.withdrawn_by_name, withdrawalReason: r.withdrawal_reason,
  state: r.withdrawn_at ? "withdrawn" : r.expires_on && new Date(`${r.expires_on}T23:59:59Z`).getTime() < Date.now() ? "expired" : "live",
});

const SELECT = `SELECT k.id, k.employer_id, e.name AS employer_name, k.given_on::text AS given_on, k.method, k.share_photo, k.share_contacts, k.note,
                       k.expires_on::text AS expires_on, k.recorded_at, ur.display_name AS recorded_by_name,
                       k.withdrawn_at, uw.display_name AS withdrawn_by_name, k.withdrawal_reason
                  FROM candidate_consents k
                  JOIN employers e ON e.id = k.employer_id
                  JOIN users ur ON ur.id = k.recorded_by
                  LEFT JOIN users uw ON uw.id = k.withdrawn_by`;

export function registerConsentRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  const base = "/api/v1/candidates/:id/consents";

  app.get(base, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM candidates WHERE id=$1", [id])).rows[0]) throw notFound("Candidate");
      const rows = (await db.query(`${SELECT} WHERE k.candidate_id = $1 ORDER BY k.recorded_at DESC`, [id])).rows;
      return { items: rows.map(toConsent) };
    });
  });

  app.post(base, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(recordBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const cid = (await db.query("SELECT gb.record_candidate_consent($1,$2,$3,$4,$5,$6,$7,$8) AS id",
        [id, b.employerId, b.givenOn, b.method, b.sharePhoto, b.shareContacts, b.note ?? null, b.expiresOn ?? null])).rows[0].id as string;
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'candidate.consent_recorded','candidate',$2,$3,$4)",
        [ctx.userId, id, JSON.stringify({ consentId: cid, employerId: b.employerId, method: b.method, sharePhoto: b.sharePhoto, shareContacts: b.shareContacts }), req.id]);
      return toConsent((await db.query(`${SELECT} WHERE k.id = $1`, [cid])).rows[0]);
    });
    return reply.code(201).send(out);
  });

  app.post(`${base}/:consentId/withdraw`, async (req) => {
    const ctx = guard(req);
    const { id, consentId } = parse(childParam, req.params);
    const b = parse(withdrawBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const own = (await db.query("SELECT 1 FROM candidate_consents WHERE id=$1 AND candidate_id=$2", [consentId, id])).rows[0];
      if (!own) throw notFound("Consent");
      await db.query("SELECT gb.withdraw_candidate_consent($1,$2)", [consentId, b.reason]);
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'candidate.consent_withdrawn','candidate',$2,$3,$4)",
        [ctx.userId, id, JSON.stringify({ consentId }), req.id]);
      return toConsent((await db.query(`${SELECT} WHERE k.id = $1`, [consentId])).rows[0]);
    });
  });
}
