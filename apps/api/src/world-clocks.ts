import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, parse } from "./errors";
import type { AuthContext } from "./auth";

const clockBody = z.strictObject({
  clocks: z.array(z.strictObject({ zone: z.string().trim().min(3).max(60), label: z.string().trim().min(1).max(40) })).max(12),
});
const RULES: Record<string, string> = {
  "rule.clocks_count": "At most 12 clocks.", "rule.clocks_zone": "That is not a known time zone.",
  "rule.clocks_label": "A city name must be 1 to 40 characters.", "rule.clocks_duplicate": "Each time zone can be listed once.",
};

/** The cities whose local time the dashboard shows. Everyone signed in reads the list; only the owner changes it. */
export function registerWorldClockRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  app.get("/api/v1/settings/world-clocks", async (req, reply) => {
    const ctx = guard(req);
    const clocks = await withActor(deps.appPool, ctx.userId, async (db) => (await db.query("SELECT gb.world_clocks() AS c")).rows[0].c);
    return reply.header("cache-control", "no-store").send({ clocks, canEdit: ctx.isOwner });
  });

  app.put("/api/v1/settings/world-clocks", async (req) => {
    const ctx = guard(req);
    if (!ctx.isOwner) throw new HttpError(403, "forbidden", "Only the owner can change the clocks.");
    const b = parse(clockBody, req.body);
    await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_world_clocks($1::jsonb)", [JSON.stringify(b.clocks)]).catch((e: any) => {
        if (e?.code === "P0001" && RULES[e.hint]) throw new HttpError(422, e.hint, RULES[e.hint]!);
        throw e;
      });
    });
    return { clocks: b.clocks };
  });
}
