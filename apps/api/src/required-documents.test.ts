import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";

// Required documents per service, missing list, hand checks and reminders (item 8).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_reqdocs";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: required documents and reminders", () => {
  let admin: Client;
  let appPool: Pool;
  let authPool: Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const E1 = randomUUID();
  // alice = staff (adds requests, records money); bob = accountant (confirms money); carol only reads candidates.
  const ids = { owner: randomUUID(), alice: randomUUID(), bob: randomUUID(), carol: randomUUID() };
  type Who = keyof typeof ids;
  const tokens: Record<Who, string> = { owner: "", alice: "", bob: "", carol: "" };

  const j = (r: { body: string }) => JSON.parse(r.body);
  const h = (who: Who, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tokens[who]}`, ...extra });
  const post = (who: Who, url: string, body: object, key: string = randomUUID()) =>
    app.inject({ method: "POST", url, headers: h(who, { "idempotency-key": key }), payload: body });
  const patch = (who: Who, url: string, body: object) => app.inject({ method: "PATCH", url, headers: h(who), payload: body });
  const get = (who: Who, url: string) => app.inject({ url, headers: h(who) });
  const code = (r: { body: string }) => j(r).error?.code;

  const acc: Record<string, string> = {};
  let agency = "";
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@reqdocs.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create"]) await grant(ids.alice, p);
    for (const p of ["agency:view", "agency:create", "agency:update"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'assigned')", [ids.alice, p]);
    
    await grant(ids.carol, "candidate:view");
    agency = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Agency S','NP',$2) RETURNING id",
      [E1, ids.owner])).rows[0].id;

    appPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_app", "test-only-app-login"), max: 8 });
    authPool = new Pool({ connectionString: withDb(adminUrl!, DB, "gb_auth", "test-only-auth-login"), max: 4 });
    app = await buildApp({
      appPool, authPool, jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }), mfaKey: Buffer.alloc(32, 9), now: () => new Date(),
      accessTtlSec: 600, refreshIdleSec: 86_400, refreshAbsoluteSec: 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
      allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false, rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
    });
    await app.ready();
    for (const k of Object.keys(ids) as Who[]) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@reqdocs.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  let svc = "", cand = "", order = "", other = "";
  const docs = (who: Who) => get(who, `/api/v1/service-orders/${order}/documents`);

  it("only the owner keeps the list; the Albania defaults are added once", async () => {
    svc = j(await post("owner", "/api/v1/services", { legalEntityId: E1, country: "AL", kind: "employment", name: "Work Inside Albania" })).id;
    other = j(await post("owner", "/api/v1/services", { legalEntityId: E1, country: "IT", kind: "tourism", name: "Tourist visa" })).id;
    for (const s of [svc, other]) expect((await post("owner", `/api/v1/services/${s}/prices`, { candidatePrice: "500", currency: "EUR" })).statusCode).toBe(201);
    const no = await post("alice", `/api/v1/services/${svc}/required-documents`, { label: "Passport", docKind: "passport_scan" });
    expect(no.statusCode).toBe(403);
    const d1 = await post("owner", `/api/v1/services/${svc}/required-documents/defaults`, {});
    expect(d1.statusCode).toBe(201);
    expect(j(d1).items.map((i: any) => i.label)).toEqual(["Passport", "Work video", "CV in English", "Passport photo", "Certificates (if any)",
      "Introduction video in English", "Birth certificate (if any)"]);
    const d2 = await post("owner", `/api/v1/services/${svc}/required-documents/defaults`, {});
    expect(j(d2).items).toHaveLength(7);
    const dup = await post("owner", `/api/v1/services/${svc}/required-documents`, { label: "passport ", docKind: "passport_scan" });
    expect(dup.statusCode).toBe(409);
    expect(code(dup)).toBe("rule.required_doc_duplicate");
    expect(j(await get("alice", `/api/v1/services/${svc}/required-documents`)).items).toHaveLength(7);
  });

  it("a request shows what is missing; uploads, the photo and hand checks fill it; a rejected scan counts as missing", async () => {
    cand = j(await post("alice", "/api/v1/candidates", { legalEntityId: E1, givenNames: "Ram", familyName: `Thapa ${randomUUID().slice(0, 6)}` })).id;
    const created = await post("alice", `/api/v1/candidates/${cand}/service-orders`, { serviceId: svc });
    expect(created.statusCode, created.body).toBe(201);
    order = j(created).id;
    let s = j(await docs("alice"));
    expect(s.missing).toEqual(["Passport", "Work video", "CV in English", "Passport photo", "Introduction video in English"]);
    expect(s.items.find((i: any) => i.label === "Certificates (if any)").optional).toBe(true);

    const pdf = Buffer.from("%PDF-1.4 test");
    const doc = (kind: string) => admin.query(
      `INSERT INTO candidate_documents (candidate_id, kind, version_no, content_type, byte_size, sha256, original_name, data, uploaded_by)
       VALUES ($1,$2,(SELECT coalesce(max(version_no),0)+1 FROM candidate_documents WHERE candidate_id=$1 AND kind=$2),'application/pdf',$3,repeat('a',64),'x.pdf',$4,$5) RETURNING id`,
      [cand, kind, pdf.length, pdf, ids.alice]).then((r) => r.rows[0].id as string);
    const scan = await doc("passport_scan");
    await doc("cv");
    await admin.query(`INSERT INTO candidate_photos (candidate_id, content_type, width, height, byte_size, sha256, data, uploaded_by)
      VALUES ($1,'image/png',10,10,3,repeat('b',64),'\\x010203',$2)`, [cand, ids.alice]);
    s = j(await docs("carol"));
    expect(s.missing).toEqual(["Work video", "Introduction video in English"]);

    await admin.query("INSERT INTO candidate_document_reviews (document_id, status, note, reviewed_by) VALUES ($1,'rejected','Blurred',$2)", [scan, ids.owner]);
    s = j(await docs("alice"));
    expect(s.items.find((i: any) => i.label === "Passport").status).toBe("rejected");
    expect(s.missing).toContain("Passport");

    const video = s.items.find((i: any) => i.label === "Work video").itemId;
    expect((await post("carol", `/api/v1/service-orders/${order}/documents/${video}/check`, { received: true })).statusCode).toBe(403);
    const pass = s.items.find((i: any) => i.label === "Passport").itemId;
    expect(code(await post("alice", `/api/v1/service-orders/${order}/documents/${pass}/check`, { received: true }))).toBe("rule.required_doc_not_manual");
    s = j(await post("alice", `/api/v1/service-orders/${order}/documents/${video}/check`, { received: true, note: "Sent on WhatsApp" }));
    const v = s.items.find((i: any) => i.label === "Work video");
    expect(v.status).toBe("received");
    expect(v.checkedByName).toBe("alice");
    s = j(await post("alice", `/api/v1/service-orders/${order}/documents/${video}/check`, { received: false }));
    expect(s.items.find((i: any) => i.label === "Work video").status).toBe("missing");
    await expect(admin.query("DELETE FROM required_document_checks")).rejects.toThrow();
  });

  it("reminders are logged; the overview lists open requests with what they miss and the contact to use", async () => {
    await post("alice", `/api/v1/candidates/${cand}/contacts`, { kind: "whatsapp", value: "+977 980 000 0001" });
    await post("alice", `/api/v1/candidates/${cand}/contacts`, { kind: "email", value: "ram@example.test" });
    expect((await post("carol", `/api/v1/service-orders/${order}/reminders`, { channel: "whatsapp", items: ["Work video"] })).statusCode).toBe(403);
    const r = await post("alice", `/api/v1/service-orders/${order}/reminders`, { channel: "whatsapp", items: ["Work video", "Passport"] });
    expect(r.statusCode).toBe(201);
    expect(j(r).reminders[0]).toMatchObject({ channel: "whatsapp", items: ["Work video", "Passport"], sentByName: "alice" });

    const o = j(await get("carol", `/api/v1/missing-documents?legalEntityId=${E1}`)).items;
    const mine = o.find((x: any) => x.orderId === order);
    expect(mine.missing).toEqual(["Passport", "Work video", "Introduction video in English"]);
    expect(mine.lastReminderAt).toBeTruthy();
    expect(mine.whatsapp).toContain("980");
    expect(mine.email).toBe("ram@example.test");
    expect(j(await get("carol", `/api/v1/missing-documents?legalEntityId=${E1}&serviceId=${other}`)).items).toHaveLength(0);
  });

  it("a removed item stops counting; a service with no list misses nothing", async () => {
    const list = j(await get("owner", `/api/v1/services/${svc}/required-documents`)).items;
    const intro = list.find((i: any) => i.label === "Introduction video in English");
    expect((await patch("owner", `/api/v1/required-documents/${intro.id}`, { serviceId: svc, label: intro.label, docKind: null, active: false })).statusCode).toBe(200);
    expect(j(await docs("alice")).missing).not.toContain("Introduction video in English");
    expect(j(await get("alice", `/api/v1/services/${svc}/required-documents`)).items).toHaveLength(6);
    const o2 = j(await post("alice", `/api/v1/candidates/${cand}/service-orders`, { serviceId: other })).id;
    expect(j(await get("alice", `/api/v1/service-orders/${o2}/documents`)).missing).toEqual([]);
  });
});
