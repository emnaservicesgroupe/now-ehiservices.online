import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import type { AuthContext } from "./auth";
import { ToolError, runTool, type Caller } from "./agent-tools";
import { financeSummary } from "./finance-summary";

type Row = Record<string, any>;

/**
 * Ask AI. The model provider is an interface so a real one (OpenAI, Anthropic) can be added later behind the owner's own key and
 * consent. Until then the only provider is `mock`: a fixed keyword router that picks one read-only tool for a question. It makes up
 * nothing: the answer is the tool's own data. A real provider would only be allowed to choose among the same tools, with the same
 * limits, as the person asking.
 */
export type Plan = { tool: string; input: Record<string, unknown> } | null;
export interface LlmProvider { name: string; plan(question: string): Plan }

const has = (q: string, ...words: string[]) => words.some((w) => q.includes(w));
export const mockProvider: LlmProvider = {
  name: "mock",
  plan(question) {
    const q = question.toLowerCase();
    if (has(q, "passport", "جواز")) return { tool: "list_alerts", input: { kind: "passport_expiring" } };
    if (has(q, "visa", "تأشيرة")) return { tool: "list_visa_waiting", input: {} };
    if (has(q, "missing", "document", "ناقص", "مستند")) return { tool: "list_missing_documents", input: {} };
    if (has(q, "job", "وظيف")) return { tool: "list_open_jobs", input: {} };
    if (has(q, "overdue", "payment", "money", "finance", "owed", "متأخر", "مال", "دفع")) return { tool: "get_finance_summary", input: {} };
    if (has(q, "alert", "urgent", "attention", "تنبيه", "عاجل")) return { tool: "list_alerts", input: { priority: "high" } };
    if (has(q, "who am i", "whoami", "من أنا")) return { tool: "whoami", input: {} };
    return null;
  },
};

const askBody = z.strictObject({ question: z.string().trim().min(2).max(300) });
const idParam = z.strictObject({ id: z.uuid() });

export function registerAgentRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; authPool: Pool; dailyCap: number; provider?: LlmProvider },
  guard: (req: any) => AuthContext,
) {
  const provider = deps.provider ?? mockProvider;
  const entities = async () => (await deps.authPool.query("SELECT id FROM legal_entities ORDER BY name")).rows.map((e: Row) => e.id as string);
  const who = (ctx: AuthContext, source: Caller["source"]): Caller => ({ userId: ctx.userId, profile: { displayName: ctx.displayName, email: ctx.email, isOwner: ctx.isOwner }, source });

  app.post("/api/v1/agent/ask", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(askBody, req.body);
    const plan = provider.plan(b.question);
    if (!plan) return reply.header("cache-control", "no-store").send({ provider: provider.name, understood: false, tool: null, data: null });
    try {
      const out = await runTool({ appPool: deps.appPool, entityIds: await entities(), dailyCap: deps.dailyCap }, who(ctx, "ask"), plan.tool, plan.input);
      return reply.header("cache-control", "no-store").send({ provider: provider.name, understood: true, tool: out.tool, data: out.data });
    } catch (e) {
      if (e instanceof ToolError) throw new HttpError(e.code === "budget_exceeded" ? 429 : 422, `agent.${e.code}`, e.message);
      throw e;
    }
  });

  // The money block of the dashboard. Empty (visible: false) for anyone who may not see accounting.
  app.get("/api/v1/finance/summary", async (req, reply) => {
    const ctx = guard(req);
    const summary = await withActor(deps.appPool, ctx.userId, async (db) => financeSummary(db, await entities()));
    return reply.header("cache-control", "no-store").send(summary);
  });

  // What agents have proposed for this person to approve. Proposals expire after 24 hours.
  app.get("/api/v1/agent/actions", async (req, reply) => {
    const ctx = guard(req);
    const items = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("UPDATE agent_pending_actions SET status = 'expired', decided_at = now() WHERE status = 'pending' AND expires_at <= now()");
      return (await db.query("SELECT id, tool, summary, payload, expires_at, created_at FROM agent_pending_actions WHERE status = 'pending' ORDER BY created_at DESC LIMIT 50")).rows;
    });
    return reply.header("cache-control", "no-store").send({ items: items.map((r: Row) => ({ id: r.id, tool: r.tool, summary: r.summary, candidateId: r.payload.candidateId ?? null, expiresAt: r.expires_at, createdAt: r.created_at })) });
  });

  // Only a person, signed in here, approves. The change is made once, in their name, under their own access.
  app.post("/api/v1/agent/actions/:id/approve", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const a = (await db.query(
        "UPDATE agent_pending_actions SET status = 'approved', decided_at = now() WHERE id = $1 AND status = 'pending' AND expires_at > now() RETURNING id, payload, summary", [id])).rows[0];
      if (!a) {
        if (!(await db.query("SELECT 1 FROM agent_pending_actions WHERE id = $1", [id])).rows[0]) throw notFound("Proposal");
        throw new HttpError(409, "agent.already_decided", "This proposal was already decided or has expired.");
      }
      const p = a.payload as { candidateId: string; title: string; dueDate: string | null };
      if (!(await db.query("SELECT 1 FROM candidates WHERE id = $1 AND archived_at IS NULL", [p.candidateId])).rows[0]) throw notFound("Candidate");
      const ev = (await db.query(
        `INSERT INTO calendar_events (candidate_id, kind, title, starts_at, time_zone, notes, creator_user_id, assignee_user_id)
         VALUES ($1, 'other', $2, CASE WHEN $3::date IS NULL THEN now() + interval '1 day' ELSE (($3::date + time '09:00') AT TIME ZONE 'Europe/Tirane') END,
                 'Europe/Tirane', 'Proposed by an assistant and approved by a person.', $4, $4) RETURNING id`,
        [p.candidateId, p.title, p.dueDate, ctx.userId])).rows[0];
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'agent.action_approved','calendar_event',$2,$3,$4)",
        [ctx.userId, ev.id, JSON.stringify({ proposal: id, tool: "create_follow_up_task" }), (req as any).id ?? null]);
      return { approved: true, eventId: ev.id };
    });
  });

  app.post("/api/v1/agent/actions/:id/reject", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const r = await db.query("UPDATE agent_pending_actions SET status = 'rejected', decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING id", [id]);
      if (!r.rows[0]) {
        if (!(await db.query("SELECT 1 FROM agent_pending_actions WHERE id = $1", [id])).rows[0]) throw notFound("Proposal");
        throw new HttpError(409, "agent.already_decided", "This proposal was already decided or has expired.");
      }
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'agent.action_rejected','user',$1,$2,$3)", [ctx.userId, JSON.stringify({ proposal: id }), (req as any).id ?? null]);
      return { rejected: true };
    });
  });
}
