import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, forbidden, parse } from "./errors";
import { hashPassword, sha256Hex } from "./security";
import type { AuthContext } from "./auth";

// Team and access (item 10). The owner opens staff and agency accounts, hands over a one-time setup link (the person picks
// a password), and grants permissions per department. Agency accounts only reach their agency's candidates. Every change
// goes through owner-only database functions; grants are withdrawn, never deleted.

const idParam = z.strictObject({ id: z.uuid() });
const accountBody = z.strictObject({
  email: z.email().max(254), displayName: z.string().trim().min(2).max(120), agencyId: z.uuid().optional(),
});
const statusBody = z.strictObject({ active: z.boolean() });
const grantBody = z.strictObject({
  permission: z.string().regex(/^[a-z_]+:[a-z_]+$/).max(80),
  scopeKind: z.enum(["all", "department", "created", "assigned", "agency"]),
  scopeRef: z.uuid().optional(),
});
const setupBody = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/), password: z.string().min(12).max(256) });

const ownerOnly = (ctx: AuthContext) => { if (!ctx.isOwner) throw forbidden(); };
const newCode = () => randomBytes(24).toString("base64url");

export function registerTeamRoutes(app: FastifyInstance, deps: { appPool: Pool; authPool: Pool; publicRateLimit: number }, guard: (req: any) => AuthContext) {
  const overview = (userId: string) => withActor(deps.appPool, userId, async (db) => (await db.query("SELECT gb.team_overview() AS t")).rows[0].t);

  app.get("/api/v1/team", async (req) => {
    const ctx = guard(req); ownerOnly(ctx);
    return overview(ctx.userId);
  });

  app.post("/api/v1/team/accounts", async (req, reply) => {
    const ctx = guard(req); ownerOnly(ctx);
    const b = parse(accountBody, req.body);
    const code = newCode();
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const id = (await db.query("SELECT gb.create_account($1,$2,$3) AS id", [b.email, b.displayName, b.agencyId ?? null])).rows[0].id as string;
      const until = (await db.query("SELECT gb.issue_setup_code($1,$2) AS u", [id, sha256Hex(code)])).rows[0].u;
      return { id, setupCode: code, setupUntil: until };
    });
    return reply.code(201).send(out);
  });

  app.post("/api/v1/team/:id/setup-link", async (req) => {
    const ctx = guard(req); ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    const code = newCode();
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      id, setupCode: code, setupUntil: (await db.query("SELECT gb.issue_setup_code($1,$2) AS u", [id, sha256Hex(code)])).rows[0].u,
    }));
  });

  app.post("/api/v1/team/:id/status", async (req) => {
    const ctx = guard(req); ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    const b = parse(statusBody, req.body);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.set_account_status($1,$2)", [id, b.active]));
    return overview(ctx.userId);
  });

  app.post("/api/v1/team/:id/grants", async (req, reply) => {
    const ctx = guard(req); ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    const b = parse(grantBody, req.body);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.grant_access($1,$2,$3,$4)", [id, b.permission, b.scopeKind, b.scopeRef ?? null]));
    return reply.code(201).send(await overview(ctx.userId));
  });

  app.post("/api/v1/team/grants/:id/revoke", async (req) => {
    const ctx = guard(req); ownerOnly(ctx);
    const { id } = parse(idParam, req.params);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.revoke_access($1)", [id]));
    return overview(ctx.userId);
  });

  app.get("/api/v1/me/agency", async (req) => {
    const ctx = guard(req);
    const r = (await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT * FROM gb.my_agency()"))).rows[0];
    return { agency: r ? { id: r.agency_id, name: r.agency_name } : null };
  });

  // Public: the person opens the setup link and chooses a password. Unknown, used and expired links answer the same.
  const limit = { config: { rateLimit: { max: deps.publicRateLimit, timeWindow: "1 minute" } } };
  app.post("/api/v1/auth/setup-account", limit, async (req) => {
    const b = parse(setupBody, req.body);
    const hash = await hashPassword(b.password);
    const userId = (await deps.authPool.query("SELECT public.consume_setup_code($1,$2) AS u", [sha256Hex(b.code), hash])).rows[0]?.u;
    if (!userId) throw new HttpError(410, "auth.setup_link_invalid", "This link is not valid any more. Ask the office for a new one.");
    return { ok: true };
  });
}
