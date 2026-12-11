import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { notFound, parse } from "./errors";
import { sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Candidate tracking portal (item 12). Staff send a candidate a private link; the candidate sees their procedure, what
// they paid and what is left, and the documents still missing. Only the link's SHA-256 is stored; it is shown once.

const idParam = z.strictObject({ id: z.uuid() });
const issueBody = z.strictObject({ days: z.number().int().min(1).max(365).default(180) });
const codeParam = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/) });

export function registerTrackingRoutes(app: FastifyInstance, deps: { appPool: Pool; publicRateLimit: number }, guard: (req: any) => AuthContext) {
  app.get("/api/v1/candidates/:id/tracking-link", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const r = (await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.tracking_link_info($1) AS i", [id]))).rows[0]?.i;
    return { link: r ?? null };
  });

  app.post("/api/v1/candidates/:id/tracking-link", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(issueBody, req.body ?? {});
    const code = randomBytes(24).toString("base64url");
    const until = await withActor(deps.appPool, ctx.userId, async (db) =>
      (await db.query("SELECT gb.issue_tracking_link($1,$2,$3) AS u", [id, sha256Hex(code), b.days])).rows[0].u);
    return reply.code(201).send({ code, expiresAt: until });
  });

  app.post("/api/v1/candidates/:id/tracking-link/revoke", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.revoke_tracking_link($1)", [id]));
    return { ok: true };
  });

  // Public: the candidate's page. Unknown, expired and revoked links answer the same.
  const limit = { config: { rateLimit: { max: deps.publicRateLimit * 10, timeWindow: "1 minute" } } };
  app.get("/api/v1/public/track/:code", limit, async (req, reply) => {
    const { code } = parse(codeParam, req.params);
    const r = (await deps.appPool.query("SELECT gb.open_tracking($1) AS t", [sha256Hex(code)])).rows[0]?.t;
    if (!r) throw notFound("Link");
    return reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").send(r);
  });
}
