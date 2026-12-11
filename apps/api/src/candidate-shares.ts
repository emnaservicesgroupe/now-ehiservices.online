import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Bulk share to an employer (item 9). Staff send up to 20 candidates in one secret link that expires; e-mail and phone are
// hidden unless they choose otherwise. The link's token is shown once and only its SHA-256 is stored. The employer's page
// needs no login and shows a fixed, read-only profile; unknown, expired and revoked links all answer the same 404.

const idParam = z.strictObject({ id: z.uuid() });
const createBody = z.strictObject({
  legalEntityId: z.uuid(), employerId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(20),
  hideContacts: z.boolean().default(true), note: z.string().trim().max(500).optional(), days: z.number().int().min(1).max(60).default(14),
});
const listQuery = z.strictObject({ legalEntityId: z.uuid() });
const tokenParam = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/) });
const thumbParam = tokenParam.extend({ candidateId: z.uuid() });

type Row = Record<string, any>;
const shareRow = (r: Row) => ({
  id: r.id, employer: { id: r.employer_id, name: r.employer_name }, hideContacts: r.hide_contacts, note: r.note, expiresAt: r.expires_at,
  createdAt: r.created_at, createdByName: r.created_by_name, revokedAt: r.revoked_at, candidates: r.candidates ?? [],
  views: Number(r.views), lastViewedAt: r.last_viewed_at,
  state: r.revoked_at ? "revoked" : new Date(r.expires_at).getTime() <= Date.now() ? "expired" : "active",
});

export function registerCandidateShareRoutes(app: FastifyInstance, deps: { appPool: Pool; publicRateLimit: number }, guard: (req: any) => AuthContext) {
  app.post("/api/v1/candidate-shares", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createBody, req.body);
    const token = randomBytes(24).toString("base64url");
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_candidate_share($1,$2,$3,$4,$5,$6,$7) AS id",
        [b.legalEntityId, b.employerId, b.candidateIds, b.hideContacts, b.note ?? null, b.days, sha256Hex(token)])).rows[0].id as string;
      const row = (await db.query("SELECT * FROM gb.list_candidate_shares($1) WHERE id = $2", [b.legalEntityId, id])).rows[0];
      return { ...shareRow(row), token };
    });
    return reply.code(201).send(out);
  });

  app.get("/api/v1/candidate-shares", async (req) => {
    const ctx = guard(req);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query("SELECT * FROM gb.list_candidate_shares($1)", [q.legalEntityId])).rows.map(shareRow),
    }));
  });

  app.post("/api/v1/candidate-shares/:id/revoke", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.revoke_candidate_share($1)", [id]);
      return { id, revoked: true };
    });
  });

  // ── public: the employer's page ────────────────────────────────────────────────────────────────────────────────
  const limit = { config: { rateLimit: { max: deps.publicRateLimit * 10, timeWindow: "1 minute" } } };
  app.get("/api/v1/public/shares/:token", limit, async (req, reply) => {
    const { token } = parse(tokenParam, req.params);
    const r = (await deps.appPool.query("SELECT gb.open_candidate_share($1) AS s", [sha256Hex(token)])).rows[0]?.s;
    if (!r) throw notFound("Link");
    return reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").send(r);
  });
  app.get("/api/v1/public/shares/:token/photo/:candidateId", limit, async (req, reply) => {
    const { token, candidateId } = parse(thumbParam, req.params);
    const r = (await deps.appPool.query("SELECT gb.candidate_share_thumb($1,$2) AS t", [sha256Hex(token), candidateId])).rows[0]?.t;
    if (!r) throw notFound("Photo");
    return reply.header("content-type", "image/jpeg").header("cache-control", "private, max-age=300").send(r);
  });
}
