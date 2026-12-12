import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import sharp from "sharp";
import { migrate, withActor } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Internal chat (migration 0044): membership is the only door, enforced by the database; attachments get the document file checks.
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_chat";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";
const pdf = (extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extra}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
const png = () => sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 120, b: 60 } } }).png().toBuffer();
const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: internal chat", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // owner: everything. alice: chat + groups. bob, carol: chat. dave: no chat permission. erin: has chat:use but the account is disabled.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), dave: randomUUID(), erin: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "", dave: "", erin: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object = {}) => app.inject({ method: "POST", url, headers: h(who), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const send = (who: Who, conv: string, bytes: Buffer, query = "") =>
    app.inject({ method: "POST", url: `/api/v1/chat/conversations/${conv}/attachments?${query}`, headers: h(who, { "content-type": "application/octet-stream" }), payload: bytes });
  const code = (r: { body: string }) => j(r).error?.code;

  beforeAll(async () => {
    const root = new Client({ connectionString: adminUrl });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB}`);
    await root.end();
    admin = new Client({ connectionString: withDb(adminUrl!, DB) });
    await admin.connect();
    await migrate(admin);
    await admin.query("ALTER ROLE gb_app LOGIN PASSWORD 'test-only-app-login'");
    await admin.query("ALTER ROLE gb_auth LOGIN PASSWORD 'test-only-auth-login'");
    await admin.query("INSERT INTO legal_entities (id, name) VALUES ($1, 'Test Entity')", [E1]);
    const hash = await hashPassword(PW);
    for (const [k, id] of Object.entries(ids)) {
      await admin.query("INSERT INTO users (id, email, display_name, is_owner) VALUES ($1,$2,$3,$4)", [id, `${k}@chat.test`, k[0]!.toUpperCase() + k.slice(1), k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const u of [ids.alice, ids.bob, ids.carol, ids.erin]) await grant(u, "chat:use");
    await grant(ids.alice, "chat:group");
    await grant(ids.dave, "candidate:view");

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    const scanner = { engine: "fake-av", scan: async (b: Buffer) => (b.includes(Buffer.from("EICAR-MARKER")) ? { status: "infected" as const, engine: "fake-av", signature: "Test.Marker" } : { status: "clean" as const, engine: "fake-av" }) };
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false, scanner,
    } as Parameters<typeof buildApp>[0]);
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@chat.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
    await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [ids.erin]);   // after login so the token exists; the database still refuses her
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const direct = async (who: Who, other: Who) => {
    const r = await post(who, "/api/v1/chat/conversations", { kind: "direct", userId: ids[other] });
    expect(r.statusCode, r.body).toBe(201);
    return j(r).id as string;
  };
  const say = async (who: Who, conv: string, body: string) => {
    const r = await post(who, `/api/v1/chat/conversations/${conv}/messages`, { body });
    expect(r.statusCode, r.body).toBe(201);
    return j(r);
  };

  it("who can be reached: active people with chat permission, never yourself, never someone without it", async () => {
    const names = (j(await get("alice", "/api/v1/chat/people")).items as { name: string }[]).map((p) => p.name).sort();
    expect(names).toEqual(["Bob", "Carol", "Owner"]);                    // not Alice (me), Dave (no chat permission), Erin (disabled)
    expect(j(await get("dave", "/api/v1/chat/people")).items).toEqual([]);
    expect((await post("dave", "/api/v1/chat/conversations", { kind: "direct", userId: ids.alice })).statusCode).toBe(403);
    expect(code(await post("alice", "/api/v1/chat/conversations", { kind: "direct", userId: ids.dave }))).toBe("chat.person");
    expect(code(await post("alice", "/api/v1/chat/conversations", { kind: "direct", userId: ids.erin }))).toBe("chat.person");
    expect(code(await post("alice", "/api/v1/chat/conversations", { kind: "direct", userId: ids.alice }))).toBe("chat.person");
    expect((await get("erin", "/api/v1/chat/conversations")).statusCode).toBeGreaterThanOrEqual(400);   // a disabled account is refused outright
  });

  it("two people share exactly one direct conversation, and only they can read, post or search it", async () => {
    const c = await direct("alice", "bob");
    expect(await direct("bob", "alice")).toBe(c);
    expect(await direct("alice", "bob")).toBe(c);
    const first = await say("alice", c, "Hello Bob 🙏 the passport is ready");
    expect(first).toMatchObject({ mine: true, body: "Hello Bob 🙏 the passport is ready", seenBy: 0, others: 1 });

    expect(j(await get("bob", `/api/v1/chat/conversations/${c}/messages`)).items.map((m: any) => m.body)).toEqual(["Hello Bob 🙏 the passport is ready"]);
    // nobody else: not another chat user, not the owner, not someone without chat permission
    for (const who of ["carol", "owner", "dave"] as Who[]) {
      expect((await get(who, `/api/v1/chat/conversations/${c}/messages`)).statusCode, who).toBe(404);
      expect((await post(who, `/api/v1/chat/conversations/${c}/messages`, { body: "intruder" })).statusCode, who).toBe(404);
      expect(j(await get(who, "/api/v1/chat/conversations")).items?.some((x: any) => x.id === c) ?? false, who).toBe(false);
      expect(j(await get(who, "/api/v1/chat/search?q=passport")).items ?? [], who).toEqual([]);
    }
    expect(j(await get("bob", "/api/v1/chat/search?q=passport")).items[0]).toMatchObject({ conversationId: c, conversation: "Alice", sender: "Alice" });
    // the app role cannot write chat tables directly
    await expect(appPool.query("INSERT INTO chat_messages (conversation_id, sender_id, body) VALUES ($1,$2,'x')", [c, ids.carol])).rejects.toMatchObject({ code: "42501" });
    // a conversation title shows the other person
    expect(j(await get("alice", "/api/v1/chat/conversations")).items.find((x: any) => x.id === c)).toMatchObject({ kind: "direct", title: "Bob" });
    expect(j(await get("bob", "/api/v1/chat/conversations")).items.find((x: any) => x.id === c)).toMatchObject({ kind: "direct", title: "Alice" });
  });

  it("read receipts and unread counts", async () => {
    const c = await direct("alice", "carol");
    await say("alice", c, "one");
    await say("alice", c, "two");
    const before = j(await get("carol", "/api/v1/chat/conversations")).items.find((x: any) => x.id === c);
    expect(before.unread).toBe(2);
    expect(j(await get("carol", "/api/v1/chat/unread")).unread).toBeGreaterThanOrEqual(2);
    expect(j(await get("alice", `/api/v1/chat/conversations/${c}/messages`)).items.every((m: any) => m.seenBy === 0)).toBe(true);
    expect((await post("carol", `/api/v1/chat/conversations/${c}/read`)).statusCode).toBe(200);
    expect(j(await get("carol", "/api/v1/chat/conversations")).items.find((x: any) => x.id === c).unread).toBe(0);
    const after = j(await get("alice", `/api/v1/chat/conversations/${c}/messages`)).items;
    expect(after.every((m: any) => m.seenBy === 1 && m.others === 1)).toBe(true);        // both messages seen by the one other member
    await say("carol", c, "reply");
    expect(j(await get("alice", "/api/v1/chat/conversations")).items.find((x: any) => x.id === c).unread).toBe(1);   // alice has not read the reply
  });

  it("groups: only someone with chat:group creates one; admins add and remove; anyone may leave; a person who left sees nothing new", async () => {
    expect((await post("bob", "/api/v1/chat/conversations", { kind: "group", title: "Office", memberIds: [ids.carol] })).statusCode).toBe(403);
    expect(code(await post("alice", "/api/v1/chat/conversations", { kind: "group", title: "X", memberIds: [ids.bob] }))).toBe("validation.failed");
    expect(code(await post("alice", "/api/v1/chat/conversations", { kind: "group", title: "Office", memberIds: [ids.dave] }))).toBe("chat.person");
    const r = await post("alice", "/api/v1/chat/conversations", { kind: "group", title: "Office", memberIds: [ids.bob, ids.carol, ids.bob] });
    expect(r.statusCode, r.body).toBe(201);
    const g = j(r).id as string;
    const mine = j(await get("alice", "/api/v1/chat/conversations")).items.find((x: any) => x.id === g);
    expect(mine).toMatchObject({ kind: "group", title: "Office" });
    expect(mine.members.map((m: any) => `${m.name}:${m.role}`).sort()).toEqual(["Alice:admin", "Bob:member", "Carol:member"]);

    await say("carol", g, "Carol here");
    expect(j(await get("bob", `/api/v1/chat/conversations/${g}/messages`)).items.map((m: any) => m.senderName)).toEqual(["Carol"]);
    // a plain member cannot add or remove
    expect((await post("bob", `/api/v1/chat/conversations/${g}/members`, { userId: ids.owner })).statusCode).toBe(403);
    expect((await post("bob", `/api/v1/chat/conversations/${g}/members/remove`, { userId: ids.carol })).statusCode).toBe(403);
    // the admin adds the owner, then removes carol
    expect((await post("alice", `/api/v1/chat/conversations/${g}/members`, { userId: ids.owner })).statusCode).toBe(200);
    expect(j(await get("owner", `/api/v1/chat/conversations/${g}/messages`)).items).toHaveLength(1);
    expect((await post("alice", `/api/v1/chat/conversations/${g}/members/remove`, { userId: ids.carol })).statusCode).toBe(200);
    await say("alice", g, "After Carol left");
    expect((await get("carol", `/api/v1/chat/conversations/${g}/messages`)).statusCode).toBe(404);
    expect((await post("carol", `/api/v1/chat/conversations/${g}/messages`, { body: "still here?" })).statusCode).toBe(404);
    expect(j(await get("carol", "/api/v1/chat/conversations")).items.some((x: any) => x.id === g)).toBe(false);
    expect(j(await get("carol", "/api/v1/chat/search?q=After")).items).toEqual([]);
    expect(j(await get("bob", `/api/v1/chat/conversations/${g}/messages`)).items.map((m: any) => m.body)).toEqual(["Carol here", "After Carol left"]);   // history stays with the others
    // anyone may leave
    expect((await post("bob", `/api/v1/chat/conversations/${g}/members/remove`, { userId: ids.bob })).statusCode).toBe(200);
    expect((await get("bob", `/api/v1/chat/conversations/${g}/messages`)).statusCode).toBe(404);
    // a private conversation between two people cannot be changed
    const d = await direct("alice", "carol");
    expect((await post("alice", `/api/v1/chat/conversations/${d}/members`, { userId: ids.bob })).statusCode).toBe(409);
    // size limit: 51 people
    const many = Array.from({ length: 50 }, () => randomUUID());
    expect((await post("alice", "/api/v1/chat/conversations", { kind: "group", title: "Too big", memberIds: many })).statusCode).toBe(422);
  });

  it("messages cannot be edited; only the sender can withdraw their own, and then the text and file are gone", async () => {
    const c = await direct("bob", "carol");
    const m = await say("bob", c, "secret plan");
    expect((await post("carol", `/api/v1/chat/messages/${m.id}/delete`)).statusCode).toBe(404);          // not yours
    expect((await post("alice", `/api/v1/chat/messages/${m.id}/delete`)).statusCode).toBe(404);          // not a member
    expect((await post("bob", `/api/v1/chat/messages/${m.id}/delete`)).statusCode).toBe(200);
    const list = j(await get("carol", `/api/v1/chat/conversations/${c}/messages`)).items;
    expect(list).toEqual([expect.objectContaining({ id: m.id, deleted: true, body: "" })]);
    expect(j(await get("carol", "/api/v1/chat/search?q=secret")).items).toEqual([]);
    expect((await admin.query("SELECT body FROM chat_messages WHERE id=$1", [m.id])).rows[0].body).toBe("");       // gone from the database too
    // the table itself refuses editing, deleting and truncating, even for a script with full access
    const keep = await say("bob", c, "keep me");
    await expect(admin.query("UPDATE chat_messages SET body='changed' WHERE id=$1", [keep.id])).rejects.toMatchObject({ code: "42501" });
    await expect(admin.query("DELETE FROM chat_messages WHERE id=$1", [keep.id])).rejects.toMatchObject({ code: "42501" });
    await expect(admin.query("TRUNCATE chat_messages")).rejects.toBeTruthy();
    // length and emptiness
    expect(code(await post("bob", `/api/v1/chat/conversations/${c}/messages`, { body: "   " }))).toBe("validation.failed");
    expect(code(await post("bob", `/api/v1/chat/conversations/${c}/messages`, { body: "x".repeat(4001) }))).toBe("validation.failed");
  });

  it("attachments: the same file checks as documents, members only, gone when the message is withdrawn", async () => {
    const c = await direct("alice", "bob");
    const ok = await send("alice", c, pdf("/Note (menu) "), "name=Plan.pdf&caption=Here%20it%20is");
    expect(ok.statusCode, ok.body).toBe(201);
    const msg = j(ok);
    expect(msg).toMatchObject({ body: "Here it is", attachment: { name: "Plan.pdf", contentType: "application/pdf", scanned: true } });
    const file = await get("bob", `/api/v1/chat/attachments/${msg.attachment.id}`);
    expect(file.statusCode).toBe(200);
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
    expect(file.headers["content-disposition"]).toContain("attachment");
    expect((await get("carol", `/api/v1/chat/attachments/${msg.attachment.id}`)).statusCode).toBe(404);   // not a member
    expect((await get("owner", `/api/v1/chat/attachments/${msg.attachment.id}`)).statusCode).toBe(404);
    expect((await send("carol", c, pdf("/Note (x) "))).statusCode).toBe(404);                              // cannot send into a chat she is not in
    expect((await send("alice", c, Buffer.from("plain text, not a document"))).statusCode).toBe(415);
    expect(code(await send("alice", c, pdf("/JavaScript (x) ")))).toBe("document.active_content");
    expect(code(await send("alice", c, pdf("/Note (EICAR-MARKER) ")))).toBe("document.infected");
    const img = await send("alice", c, await png(), "name=photo.png");
    expect(img.statusCode).toBe(201);
    expect((await get("bob", `/api/v1/chat/attachments/${j(img).attachment.id}`)).headers["content-disposition"]).toContain("inline");
    // withdrawing the message makes the file unreachable
    expect((await post("alice", `/api/v1/chat/messages/${msg.id}/delete`)).statusCode).toBe(200);
    expect((await get("bob", `/api/v1/chat/attachments/${msg.attachment.id}`)).statusCode).toBe(404);
    // a refused file leaves nothing behind
    expect((await admin.query("SELECT count(*)::int AS n FROM chat_attachments WHERE conversation_id=$1", [c])).rows[0].n).toBe(2);
  });

  it("the database itself hides conversations from people who are not in them, whatever the API does", async () => {
    const c = await direct("alice", "bob");
    const m = await say("alice", c, "visible only to Alice and Bob");
    const att = await send("alice", c, pdf("/Note (rls) "), "name=rls.pdf");
    expect(att.statusCode).toBe(201);
    const count = async (who: Who, table: string, where: string, arg: string) =>
      Number((await withActor(appPool, ids[who], (db) => db.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, [arg]))).rows[0].n);
    for (const [table, where, arg] of [["chat_conversations", "id = $1", c], ["chat_members", "conversation_id = $1", c], ["chat_messages", "conversation_id = $1", c],
      ["chat_attachments", "conversation_id = $1", c], ["chat_messages", "id = $1", m.id]] as const) {
      expect(await count("alice", table, where, arg), `alice sees ${table}`).toBeGreaterThan(0);
      expect(await count("bob", table, where, arg), `bob sees ${table}`).toBeGreaterThan(0);
      for (const who of ["carol", "owner", "dave"] as Who[]) expect(await count(who, table, where, arg), `${who} must not see ${table}`).toBe(0);
    }
    // once Bob leaves the chat the database stops showing it to him too
    await admin.query("UPDATE chat_members SET left_at = now() WHERE conversation_id=$1 AND user_id=$2", [c, ids.bob]);
    expect(await count("bob", "chat_messages", "conversation_id = $1", c)).toBe(0);
    await admin.query("UPDATE chat_members SET left_at = NULL WHERE conversation_id=$1 AND user_id=$2", [c, ids.bob]);
  });

  it("search is limited to your conversations and treats wildcards literally", async () => {
    const c = await direct("bob", "carol");
    await say("bob", c, "100% done");
    await say("bob", c, "totally unrelated");
    expect(j(await get("carol", "/api/v1/chat/search?q=100%25")).items.map((x: any) => x.text)).toEqual(["100% done"]);
    expect(j(await get("carol", "/api/v1/chat/search?q=%25%25")).items).toEqual([]);                  // "%%" is two literal percent signs, not "match all"
    expect(j(await get("carol", "/api/v1/chat/search?q=_")).items ?? []).toEqual([]);
    expect((await get("carol", "/api/v1/chat/search?q=a")).statusCode).toBe(422);                       // too short
    expect(j(await get("alice", "/api/v1/chat/search?q=unrelated")).items).toEqual([]);                // not a member of that chat
  });
});
