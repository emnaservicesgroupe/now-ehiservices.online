import { createHash } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, notFound, parse } from "./errors";
import { cleanFileName, DocumentRejected, inspectDocument } from "./document-file";
import { ScannerUnavailable, type Scanner } from "./document-services";
import type { AuthContext } from "./auth";

// Internal chat (migration 0044): staff-to-staff, direct and group. Visibility is membership only and is enforced by the database
// (row-level security); every write goes through a checked function. Attachments go through the same file checks as documents.

const MAX_FILE = 10 * 1024 * 1024;
const idParam = z.strictObject({ id: z.uuid() });
const memberBody = z.strictObject({ userId: z.uuid() });
const createBody = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("direct"), userId: z.uuid() }),
  z.strictObject({ kind: z.literal("group"), title: z.string().trim().min(2).max(80), memberIds: z.array(z.uuid()).min(1).max(49) }),
]);
const postBody = z.strictObject({ body: z.string().max(4000).refine((s) => s.trim().length > 0, { message: "write a message" }) });
const listQuery = z.strictObject({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
const searchQuery = z.strictObject({ q: z.string().trim().min(2).max(100) });
const uploadQuery = z.strictObject({ name: z.string().max(300).optional(), caption: z.string().max(4000).optional() });

type Row = Record<string, any>;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

const RULES: Record<string, [number, string, string]> = {
  "rule.chat_person": [422, "chat.person", "That person is not available for chat."],
  "rule.chat_title": [422, "validation.failed", "Give the group a name of 2 to 80 characters."],
  "rule.chat_members": [422, "chat.members", "A group has between 2 and 50 members."],
  "rule.chat_direct_fixed": [409, "chat.direct_fixed", "A private conversation between two people cannot change."],
  "rule.chat_empty": [422, "validation.failed", "Write a message."],
  "rule.chat_too_long": [422, "validation.failed", "The message is too long."],
  "rule.chat_attachment": [422, "chat.attachment", "That file is not part of this conversation."],
};
const mapDbError = (e: any): never => {
  if (e?.code === "P0002") throw notFound("Conversation");
  if (e?.code === "P0001" && RULES[e.hint]) { const [s, c, m] = RULES[e.hint]!; throw new HttpError(s, c, m); }
  if (e?.code === "42501") throw new HttpError(403, "auth.forbidden", "You do not have permission for this.");
  throw e;
};
const audit = (db: PoolClient, actor: string, action: string, subject: string, detail: Record<string, unknown>, requestId: string) =>
  db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,$2,'chat',$3,$4,$5)",
    [actor, action, subject, JSON.stringify(detail), requestId]);

const toMessage = (r: Row, me: string, names: Map<string, string>, others: number) => ({
  id: r.id, seq: Number(r.seq), conversationId: r.conversation_id, senderId: r.sender_id, senderName: names.get(r.sender_id) ?? "—", mine: r.sender_id === me,
  body: r.deleted_at ? "" : r.body, deleted: r.deleted_at !== null, createdAt: r.created_at,
  attachment: r.attachment_id && !r.deleted_at ? { id: r.attachment_id, name: r.att_name, contentType: r.att_type, byteSize: r.att_size, scanned: r.att_scan === "clean" } : null,
  // how many of the other members have read up to this message (only meaningful for my own messages)
  seenBy: r.sender_id === me ? Number(r.seen_by) : null, others,
});

export function registerChatRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; scanner?: Scanner | undefined },
  guard: (req: any) => AuthContext,
) {
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  const MSG = `SELECT m.id, m.seq, m.conversation_id, m.sender_id, m.body, m.attachment_id, m.created_at, m.deleted_at,
      a.original_name AS att_name, a.content_type AS att_type, a.byte_size AS att_size, a.scan_result AS att_scan,
      (SELECT count(*) FROM chat_members r WHERE r.conversation_id = m.conversation_id AND r.user_id <> m.sender_id AND r.left_at IS NULL AND r.last_read_at >= m.created_at) AS seen_by
    FROM chat_messages m LEFT JOIN chat_attachments a ON a.id = m.attachment_id`;
  const members = async (db: PoolClient, conv: string) => (await db.query("SELECT * FROM gb.chat_member_list($1)", [conv])).rows as Row[];

  app.get("/api/v1/chat/people", async (req) => {
    const ctx = guard(req);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query("SELECT id, display_name FROM gb.chat_people()")).rows.map((r) => ({ id: r.id, name: r.display_name })),
    }));
  });

  app.get("/api/v1/chat/unread", async (req) => {
    const ctx = guard(req);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      unread: Number((await db.query(
        `SELECT count(*) AS n FROM chat_messages x JOIN chat_members m ON m.conversation_id = x.conversation_id AND m.user_id = gb.actor_id() AND m.left_at IS NULL
          WHERE x.created_at > m.last_read_at AND x.sender_id <> gb.actor_id() AND x.deleted_at IS NULL`)).rows[0].n),
    }));
  });

  app.get("/api/v1/chat/conversations", async (req) => {
    const ctx = guard(req);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const convs = (await db.query(
        `SELECT c.id, c.kind, c.title, c.last_message_at, c.created_at,
           (SELECT count(*) FROM chat_messages x WHERE x.conversation_id = c.id AND x.created_at > m.last_read_at AND x.sender_id <> m.user_id AND x.deleted_at IS NULL) AS unread,
           (SELECT jsonb_build_object('body', y.body, 'deleted', y.deleted_at IS NOT NULL, 'file', y.attachment_id IS NOT NULL, 'at', y.created_at, 'sender', y.sender_id)
              FROM chat_messages y WHERE y.conversation_id = c.id ORDER BY y.seq DESC LIMIT 1) AS last
           FROM chat_conversations c JOIN chat_members m ON m.conversation_id = c.id AND m.user_id = gb.actor_id() AND m.left_at IS NULL
          ORDER BY coalesce(c.last_message_at, c.created_at) DESC, c.id LIMIT 200`)).rows as Row[];
      const items = [];
      for (const c of convs) {
        const ms = await members(db, c.id);
        const others = ms.filter((m) => m.left_at === null && m.user_id !== ctx.userId);
        items.push({
          id: c.id, kind: c.kind, title: c.kind === "group" ? c.title : (others[0]?.display_name ?? "—"),
          members: ms.filter((m) => m.left_at === null).map((m) => ({ id: m.user_id, name: m.display_name, role: m.role })),
          unread: Number(c.unread), lastMessageAt: c.last_message_at,
          last: c.last ? { text: c.last.deleted ? "" : String(c.last.body ?? "").slice(0, 120), deleted: c.last.deleted, file: c.last.file && !c.last.deleted, at: c.last.at, mine: c.last.sender === ctx.userId } : null,
        });
      }
      return { items };
    });
  });

  app.post("/api/v1/chat/conversations", async (req, reply) => {
    const ctx = guard(req);
    const b = parse(createBody, req.body);
    const id = await withActor(deps.appPool, ctx.userId, async (db) =>
      b.kind === "direct"
        ? (await db.query("SELECT gb.chat_open_direct($1) AS id", [b.userId])).rows[0].id as string
        : (await db.query("SELECT gb.chat_create_group($1,$2::uuid[]) AS id", [b.title, b.memberIds])).rows[0].id as string,
    ).catch(mapDbError);
    return reply.code(201).send({ id });
  });

  app.get("/api/v1/chat/conversations/:id/messages", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const q = parse(listQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const ms = await members(db, id);
      if (!ms.length) throw notFound("Conversation");
      const names = new Map(ms.map((m) => [m.user_id as string, m.display_name as string]));
      const others = ms.filter((m) => m.left_at === null && m.user_id !== ctx.userId).length;
      const params: unknown[] = [id];
      let where = "m.conversation_id = $1";
      if (q.before) { params.push(q.before); where += ` AND m.seq < $${params.length}`; }
      params.push(q.limit + 1);
      const rows = (await db.query(`${MSG} WHERE ${where} ORDER BY m.seq DESC LIMIT $${params.length}`, params)).rows as Row[];
      const more = rows.length > q.limit;
      const page = rows.slice(0, q.limit).reverse();
      return { items: page.map((r) => toMessage(r, ctx.userId, names, others)), hasMore: more };
    });
  });

  app.post("/api/v1/chat/conversations/:id/messages", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(postBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const mid = (await db.query("SELECT gb.chat_post($1,$2,NULL) AS id", [id, b.body])).rows[0].id as string;
      const ms = await members(db, id);
      const row = (await db.query(`${MSG} WHERE m.id = $1`, [mid])).rows[0] as Row;
      return toMessage(row, ctx.userId, new Map(ms.map((m) => [m.user_id as string, m.display_name as string])), ms.filter((m) => m.left_at === null && m.user_id !== ctx.userId).length);
    }).catch(mapDbError);
    return reply.code(201).send(out);
  });

  app.post("/api/v1/chat/conversations/:id/attachments", { bodyLimit: MAX_FILE }, async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const q = parse(uploadQuery, req.query);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    // Only members may send a file; checked before the file is looked at.
    const isMember = await withActor(deps.appPool, ctx.userId, async (db) => (await db.query("SELECT gb.chat_is_member($1) AS ok", [id])).rows[0].ok === true);
    if (!isMember) throw notFound("Conversation");
    let file;
    try { file = await inspectDocument(bytes); } catch (e) {
      if (!(e instanceof DocumentRejected)) throw e;
      const msg = {
        empty: ["document.unsupported_type", "Upload a PDF, JPEG or PNG file.", 415],
        unsupported: ["document.unsupported_type", "Only PDF, JPEG and PNG files are accepted.", 415],
        broken: ["document.invalid", "This file is damaged or incomplete. Save it again and retry.", 422],
        active_content: ["document.active_content", "This PDF contains scripts or embedded files and cannot be sent. Save it as a plain PDF and retry.", 422],
        encrypted: ["document.pdf_encrypted", "This PDF is password-protected or encrypted, so it cannot be checked. Save an unprotected copy and retry.", 422],
      }[e.code] as [string, string, number];
      throw new HttpError(msg[2], msg[0], msg[1]);
    }
    let engine: string | null = null;
    if (deps.scanner) {
      let res;
      try { res = await deps.scanner.scan(bytes); } catch (e) {
        if (e instanceof ScannerUnavailable) throw new HttpError(503, "document.scan_unavailable", "The virus check is not available right now, so the file was not sent. Try again in a few minutes.");
        throw e;
      }
      if (res.status === "infected") throw new HttpError(422, "document.infected", "The virus check found a threat in this file, so it was not sent.");
      engine = res.engine;
    }
    const name = cleanFileName(q.name, `file.${file.contentType === "application/pdf" ? "pdf" : file.contentType === "image/png" ? "png" : "jpg"}`);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const att = (await db.query("SELECT gb.chat_add_attachment($1,$2,$3,$4,$5,$6) AS id", [id, file.contentType, name, sha, bytes, engine])).rows[0].id as string;
      const mid = (await db.query("SELECT gb.chat_post($1,$2,$3) AS id", [id, q.caption ?? "", att])).rows[0].id as string;
      await audit(db, ctx.userId, "chat.file_sent", id, { kind: file.contentType, bytes: bytes.length, scanned: Boolean(engine) }, req.id);
      const ms = await members(db, id);
      const row = (await db.query(`${MSG} WHERE m.id = $1`, [mid])).rows[0] as Row;
      return toMessage(row, ctx.userId, new Map(ms.map((m) => [m.user_id as string, m.display_name as string])), ms.filter((m) => m.left_at === null && m.user_id !== ctx.userId).length);
    }).catch(mapDbError);
    return reply.code(201).send(out);
  });

  app.get("/api/v1/chat/attachments/:id", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const row = await withActor(deps.appPool, ctx.userId, async (db) =>
      (await db.query("SELECT content_type, original_name, data FROM chat_attachments WHERE id=$1", [id])).rows[0] as Row | undefined);
    if (!row) throw notFound("File");
    const disp = `${row.content_type === "application/pdf" ? "attachment" : "inline"}; filename="${String(row.original_name).replace(/[^A-Za-z0-9._-]/g, "_")}"`;
    return reply.header("content-type", row.content_type).header("content-disposition", disp).header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; sandbox").send(row.data);
  });

  app.post("/api/v1/chat/conversations/:id/read", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.chat_mark_read($1)", [id]));
    return { ok: true };
  });

  app.post("/api/v1/chat/conversations/:id/members", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(memberBody, req.body);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.chat_set_member($1,$2,true)", [id, b.userId])).catch(mapDbError);
    return { ok: true };
  });
  app.post("/api/v1/chat/conversations/:id/members/remove", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(memberBody, req.body);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.chat_set_member($1,$2,false)", [id, b.userId])).catch(mapDbError);
    return { ok: true };
  });

  app.post("/api/v1/chat/messages/:id/delete", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    await withActor(deps.appPool, ctx.userId, (db) => db.query("SELECT gb.chat_delete_message($1)", [id])).catch(mapDbError);
    return { ok: true };
  });

  // Search only what I am allowed to read: row-level security limits it to my conversations. Wildcards typed by the user are literal.
  app.get("/api/v1/chat/search", async (req) => {
    const ctx = guard(req);
    const q = parse(searchQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      const rows = (await db.query(
        `SELECT m.id, m.seq, m.conversation_id, m.sender_id, m.body, m.created_at, c.kind, c.title
           FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id
          WHERE m.deleted_at IS NULL AND m.body ILIKE $1 ESCAPE '\\' ORDER BY m.seq DESC LIMIT 30`, [`%${escapeLike(q.q)}%`])).rows as Row[];
      const out = [];
      const cache = new Map<string, Row[]>();
      for (const r of rows) {
        if (!cache.has(r.conversation_id)) cache.set(r.conversation_id, await members(db, r.conversation_id));
        const ms = cache.get(r.conversation_id)!;
        const sender = ms.find((m) => m.user_id === r.sender_id)?.display_name ?? "—";
        const other = ms.find((m) => m.user_id !== ctx.userId && m.left_at === null)?.display_name;
        out.push({ id: r.id, conversationId: r.conversation_id, conversation: r.kind === "group" ? r.title : (other ?? "—"), sender, text: String(r.body).slice(0, 200), at: r.created_at });
      }
      return { items: out };
    });
  });
}
