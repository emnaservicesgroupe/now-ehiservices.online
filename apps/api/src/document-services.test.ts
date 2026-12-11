import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import { clamdScanner, EICAR, s3FileStore, ScannerUnavailable, StoreUnavailable } from "./document-services";

const pdf = (extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extra}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");

// ------------------------------------------------------------------------------------------------ a fake clamd (protocol only)
type ClamMode = "ok" | "error" | "hang" | "close";
function fakeClamd() {
  const state = { mode: "ok" as ClamMode, streams: 0, chunks: 0, maxChunk: 0, bytes: 0, command: "" };
  const server = net.createServer((sock) => {
    if (state.mode === "close") { sock.destroy(); return; }
    let buf = Buffer.alloc(0), started = false, body = Buffer.alloc(0);
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!started) {
        if (buf.length < 10) return;
        state.command = buf.subarray(0, 10).toString("latin1"); buf = buf.subarray(10); started = true; state.streams++;
      }
      for (;;) {
        if (buf.length < 4) return;
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          if (state.mode === "hang") return;
          const reply = state.mode === "error" ? "INSTREAM size limit exceeded. ERROR\0"
            : body.includes(Buffer.from(EICAR, "latin1")) ? "stream: Eicar-Test-Signature FOUND\0" : "stream: OK\0";
          sock.end(reply); return;
        }
        if (buf.length < 4 + len) return;
        state.chunks++; state.maxChunk = Math.max(state.maxChunk, len); state.bytes += len;
        body = Buffer.concat([body, buf.subarray(4, 4 + len)]); buf = buf.subarray(4 + len);
      }
    });
    sock.on("error", () => undefined);
  });
  return { server, state };
}

// ------------------------------------------------------------------------------------------------ a fake S3 (path style)
function fakeS3() {
  const objects = new Map<string, Buffer>();
  const state = { down: false, authorized: 0, requests: 0 };
  const server = http.createServer((req, res) => {
    state.requests++;
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (state.down) { res.statusCode = 500; res.end("<Error><Code>InternalError</Code></Error>"); return; }
      if (String(req.headers["authorization"] ?? "").startsWith("AWS4-HMAC-SHA256 ")) state.authorized++;
      const key = decodeURIComponent((req.url ?? "").split("?")[0]!.replace(/^\//, ""));
      if (req.method === "PUT") { objects.set(key, Buffer.concat(chunks)); res.statusCode = 200; res.setHeader("etag", '"x"'); res.end(); }
      else if (req.method === "GET") {
        const o = objects.get(key);
        if (!o) { res.statusCode = 404; res.setHeader("content-type", "application/xml"); res.end("<Error><Code>NoSuchKey</Code></Error>"); return; }
        res.statusCode = 200; res.setHeader("content-length", o.length); res.end(o);
      } else if (req.method === "DELETE") { objects.delete(key); res.statusCode = 204; res.end(); }
      else { res.statusCode = 405; res.end(); }
    });
  });
  return { server, objects, state };
}
const listen = (s: net.Server | http.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

describe("clamd client (ClamAV network protocol, against a protocol-faithful fake)", () => {
  const clam = fakeClamd();
  let port = 0;
  beforeAll(async () => { port = await listen(clam.server); });
  afterAll(() => { clam.server.close(); });
  const scan = (b: Buffer, timeoutMs = 2000) => clamdScanner({ host: "127.0.0.1", port, timeoutMs }).scan(b);

  it("sends zINSTREAM with length-prefixed chunks of at most 64 KB and reads the verdict", async () => {
    clam.state.mode = "ok"; Object.assign(clam.state, { streams: 0, chunks: 0, maxChunk: 0, bytes: 0 });
    const big = Buffer.concat([pdf(), Buffer.alloc(200_000, 0x20)]);
    expect(await scan(big)).toEqual({ status: "clean", engine: "clamav" });
    expect(clam.state.command).toBe("zINSTREAM\0");
    expect(clam.state.bytes).toBe(big.length);
    expect(clam.state.chunks).toBe(4);
    expect(clam.state.maxChunk).toBeLessThanOrEqual(64 * 1024);
  });
  it("reports a found threat with its signature", async () => {
    clam.state.mode = "ok";
    expect(await scan(Buffer.concat([pdf(), Buffer.from(EICAR, "latin1")]))).toEqual({ status: "infected", engine: "clamav", signature: "Eicar-Test-Signature" });
  });
  it("never reads silence, errors or a dropped connection as 'clean'", async () => {
    clam.state.mode = "error";
    await expect(scan(pdf())).rejects.toBeInstanceOf(ScannerUnavailable);
    clam.state.mode = "close";
    await expect(scan(pdf())).rejects.toBeInstanceOf(ScannerUnavailable);
    clam.state.mode = "hang";
    await expect(scan(pdf(), 300)).rejects.toThrow(/did not answer in time/);
    await expect(clamdScanner({ host: "127.0.0.1", port: 1, timeoutMs: 500 }).scan(pdf())).rejects.toBeInstanceOf(ScannerUnavailable); // nothing listening
  });
});

describe("S3-compatible file store (against a fake bucket)", () => {
  const s3 = fakeS3();
  let endpoint = "";
  beforeAll(async () => { endpoint = `http://127.0.0.1:${await listen(s3.server)}`; });
  afterAll(() => { s3.server.close(); });
  const store = () => s3FileStore({ endpoint, bucket: "docs", accessKeyId: "test-key", secretAccessKey: "test-only-value" });

  it("writes, reads and deletes objects, signed with SigV4, path-style", async () => {
    const bytes = pdf("/Store 1 ");
    await store().put("a/b/one", bytes, "application/pdf");
    expect(s3.objects.get("docs/a/b/one")?.equals(bytes)).toBe(true);
    expect((await store().get("a/b/one")).equals(bytes)).toBe(true);
    await store().remove("a/b/one");
    expect(s3.objects.has("docs/a/b/one")).toBe(false);
    expect(s3.state.authorized).toBeGreaterThanOrEqual(3);
  });
  it("a missing object or an unreachable bucket is a StoreUnavailable, never an empty file", async () => {
    await expect(store().get("nope")).rejects.toBeInstanceOf(StoreUnavailable);
    await expect(s3FileStore({ endpoint: "http://127.0.0.1:1", bucket: "docs", accessKeyId: "k", secretAccessKey: "v" }).get("x")).rejects.toBeInstanceOf(StoreUnavailable);
  }, 30_000);
});

const adminUrl = process.env["TEST_DATABASE_URL"];
const DB = "gb_test_docservices";
const ORIGIN = "https://crm.test";
const PW = "Tr0ub4dor&3-correct-horse";
const withDb = (url: string, name: string, user?: string, pass?: string) => { const u = new URL(url); u.pathname = "/" + name; if (user) { u.username = user; u.password = pass ?? ""; } return u.toString(); };

describe.skipIf(!adminUrl)("documents with antivirus and a file store (API + database)", () => {
  const clam = fakeClamd(), s3 = fakeS3();
  let admin: Client, appPool: Pool, authPool: Pool;
  let full: Awaited<ReturnType<typeof buildApp>>, plain: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  const ids = { owner: randomUUID(), alice: randomUUID() };
  const tok: Record<string, string> = {};
  const j = (r: { body: string }) => JSON.parse(r.body);
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  let cand: string;
  const up = (app: typeof full, body: Buffer, qs = "kind=cv&name=cv.pdf") => app.inject({ method: "POST", url: `/api/v1/candidates/${cand}/documents?${qs}`, headers: { ...bearer(tok["alice"]!), "content-type": "application/octet-stream" }, payload: body });
  const rows = async () => (await admin.query("SELECT id, kind, version_no, data IS NULL AS no_data, storage_key, scan_result, scan_engine, scanned_at FROM candidate_documents ORDER BY uploaded_at")).rows;
  const events = async (action: string) => (await admin.query("SELECT detail FROM audit_events WHERE action=$1 ORDER BY id", [action])).rows.map((r) => r.detail);

  beforeAll(async () => {
    const cport = await listen(clam.server), s3port = await listen(s3.server);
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
    await admin.query("INSERT INTO legal_entities (id, name) VALUES ($1,'Test Entity')", [E1]);
    const hash = await hashPassword(PW);
    for (const [k, id, owner] of [["owner", ids.owner, true], ["alice", ids.alice, false]] as const) {
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@gb.test`, k, owner]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'*:*','all')", [ids.owner]);
    for (const p of ["candidate:view", "candidate:create", "candidate:update", "document:view", "document:upload"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created')", [ids.alice, p]);

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    const keys = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    const base = {
      appPool, authPool, jwt: keys, mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 7 * 86_400, refreshAbsoluteSec: 30 * 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    };
    plain = await buildApp(base);
    full = await buildApp({
      ...base,
      scanner: clamdScanner({ host: "127.0.0.1", port: cport, timeoutMs: 500 }),
      fileStore: s3FileStore({ endpoint: `http://127.0.0.1:${s3port}`, bucket: "docs", accessKeyId: "test-key", secretAccessKey: "test-only-value" }),
    });
    await plain.ready(); await full.ready();
    for (const k of Object.keys(ids)) {
      const r = await plain.inject({ method: "POST", url: "/api/v1/auth/login", headers: { "x-gb-csrf": "1", origin: ORIGIN }, payload: { email: `${k}@gb.test`, password: PW } });
      tok[k] = j(r).accessToken;
    }
    cand = j(await plain.inject({ method: "POST", url: "/api/v1/candidates", headers: { ...bearer(tok["alice"]!), "idempotency-key": randomUUID() }, payload: { legalEntityId: E1, givenNames: "Mohammed", familyName: "Ben Salah", sex: "male" } })).id;
  }, 60_000);
  afterAll(async () => { await full?.close(); await plain?.close(); await appPool?.end(); await authPool?.end(); await admin?.end(); clam.server.close(); s3.server.close(); });

  it("a legacy document stored in the database (no scan, no store) keeps downloading after the services are switched on", async () => {
    const bytes = pdf("/Legacy 1 ");
    const a = await up(plain, bytes, "kind=other&name=legacy.pdf");
    expect(a.statusCode).toBe(201);
    const row = (await rows()).find((r) => r.id === j(a).id);
    expect(row).toMatchObject({ no_data: false, storage_key: null, scan_result: null, scan_engine: null, scanned_at: null });
    const d = await full.inject({ url: `/api/v1/documents/${j(a).id}`, headers: bearer(tok["alice"]!) });
    expect(d.statusCode).toBe(200);
    expect(Buffer.compare(d.rawPayload, bytes)).toBe(0);
    expect(j(await full.inject({ url: `/api/v1/candidates/${cand}/documents`, headers: bearer(tok["alice"]!) })).items.find((x: any) => x.id === j(a).id).scanResult).toBeNull();
  });

  it("a clean file is scanned, stored in the bucket (not in the database), and downloads byte for byte", async () => {
    clam.state.mode = "ok";
    const bytes = pdf("/Clean 1 ");
    const a = await up(full, bytes);
    expect(a.statusCode).toBe(201);
    const row = (await rows()).find((r) => r.id === j(a).id)!;
    expect(row).toMatchObject({ no_data: true, scan_result: "clean", scan_engine: "clamav" });
    expect(row.scanned_at).toBeTruthy();
    expect(row.storage_key).toBe(`candidates/${cand}/documents/${row.id}`);
    expect(s3.objects.get(`docs/${row.storage_key}`)?.equals(bytes)).toBe(true);
    expect(j(await full.inject({ url: `/api/v1/candidates/${cand}/documents`, headers: bearer(tok["alice"]!) })).items.find((x: any) => x.id === row.id).scanResult).toBe("clean");
    const d = await full.inject({ url: `/api/v1/documents/${row.id}`, headers: bearer(tok["alice"]!) });
    expect(Buffer.compare(d.rawPayload, bytes)).toBe(0);
    expect(d.headers["x-content-type-options"]).toBe("nosniff");
    expect((await events("candidate.document_added")).some((e) => e.stored === "file-store" && e.scanned === true)).toBe(true);
  });

  it("an infected file is refused, nothing is stored anywhere, and the attempt is recorded without the file", async () => {
    const before = { rows: (await rows()).length, objects: s3.objects.size };
    const bad = Buffer.concat([pdf("/Bad 1 "), Buffer.from(EICAR, "latin1")]);
    const r = await up(full, bad, "kind=other&name=invoice.pdf");
    expect(r.statusCode).toBe(422);
    expect(r.body).toContain("document.infected");
    expect({ rows: (await rows()).length, objects: s3.objects.size }).toEqual(before);
    const ev = (await events("candidate.document_infected_blocked")).at(-1);
    expect(ev).toMatchObject({ kind: "other", engine: "clamav", signature: "Eicar-Test-Signature", originalName: "invoice.pdf" });
    expect(ev.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(ev)).not.toContain("EICAR-STANDARD");
  });

  it("if the virus check cannot answer, the upload is refused and nothing is stored (fail closed)", async () => {
    const before = { rows: (await rows()).length, objects: s3.objects.size };
    for (const mode of ["close", "error", "hang"] as const) {
      clam.state.mode = mode;
      const r = await up(full, pdf(`/NoScan ${mode} `));
      expect(r.statusCode, mode).toBe(503);
      expect(r.body).toContain("document.scan_unavailable");
    }
    clam.state.mode = "ok";
    expect({ rows: (await rows()).length, objects: s3.objects.size }).toEqual(before);
  });

  it("if the bucket is down the upload fails cleanly and no half-saved record remains; a download says the store is unavailable", async () => {
    const stored = (await rows()).find((r) => r.storage_key)!;
    const before = (await rows()).length;
    s3.state.down = true;
    try {
      const r = await up(full, pdf("/Down 1 "));
      expect(r.statusCode).toBe(503);
      expect(r.body).toContain("document.store_unavailable");
      expect((await rows()).length).toBe(before);
      const d = await full.inject({ url: `/api/v1/documents/${stored.id}`, headers: bearer(tok["alice"]!) });
      expect(d.statusCode).toBe(503);
    } finally { s3.state.down = false; }
  }, 60_000);

  it("a file whose stored copy no longer matches its checksum is never sent", async () => {
    const stored = (await rows()).find((r) => r.storage_key)!;
    const key = `docs/${stored.storage_key}`;
    const original = s3.objects.get(key)!;
    s3.objects.set(key, Buffer.concat([original, Buffer.from(" tampered")]));
    try {
      const d = await full.inject({ url: `/api/v1/documents/${stored.id}`, headers: bearer(tok["alice"]!) });
      expect(d.statusCode).toBe(502);
      expect(d.body).toContain("document.integrity");
      expect(d.rawPayload.includes(Buffer.from("tampered"))).toBe(false);
    } finally { s3.objects.set(key, original); }
  });

  it("the same file twice adds nothing, and concurrent identical uploads leave no orphan object in the bucket", async () => {
    const bytes = pdf("/Same 1 ");
    const [x, y] = await Promise.all([up(full, bytes, "kind=diploma&name=d.pdf"), up(full, bytes, "kind=diploma&name=d.pdf")]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 201]);
    expect(j(x).id).toBe(j(y).id);
    expect((await up(full, bytes, "kind=diploma&name=d.pdf")).statusCode).toBe(200);
    const keys = (await rows()).filter((r) => r.storage_key).map((r) => `docs/${r.storage_key}`).sort();
    expect([...s3.objects.keys()].sort()).toEqual(keys); // every object has exactly one row and every row exactly one object
  });

  it("the database refuses a row that has both or neither of: bytes in the table, an object in the bucket", async () => {
    const base = (data: Buffer | null, key: string | null) => admin.query(
      `INSERT INTO candidate_documents (candidate_id, kind, version_no, content_type, byte_size, sha256, original_name, data, storage_key, uploaded_by)
       VALUES ($1,'other',99,'application/pdf',${data ? data.length : 10},$2,'x.pdf',$3,$4,$5)`, [cand, "a".repeat(64), data, key, ids.alice]);
    await expect(base(pdf(), "some/key")).rejects.toThrow();
    await expect(base(null, null)).rejects.toThrow();
    await expect(admin.query("INSERT INTO candidate_documents (candidate_id, kind, version_no, content_type, byte_size, sha256, original_name, data, scan_result, uploaded_by) VALUES ($1,'other',98,'application/pdf',3,$2,'x.pdf','abc','infected',$3)", [cand, "b".repeat(64), ids.alice])).rejects.toThrow();
  });
});
