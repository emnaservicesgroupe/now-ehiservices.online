import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { hashPassword } from "./security";
import sharp from "sharp";

// Logos (item 5): company logo (owner only), agency / recruiter / employer logos (whoever may edit the record).
const adminUrl = process.env["TEST_DATABASE_URL"];
if (!adminUrl && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
if (adminUrl && !/\/gb_test[a-z0-9_]*(\?|$)/.test(adminUrl)) throw new Error("Refusing to run: TEST_DATABASE_URL must point at a database named gb_test*");

const DB = "gb_test_logos";
const ORIGIN = "https://crm.test";
const BROWSER = { "x-gb-csrf": "1", origin: ORIGIN };
const PW = "Tr0ub4dor&3-correct-horse";

const withDb = (url: string, name: string, user?: string, pass?: string) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};

describe.skipIf(!adminUrl)("API: logos", () => {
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

  let agency = "";
  let mgmt = "";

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
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,false)", [id, `${k}@logo.test`, k, k === "owner"]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
    }
    const grant = (u: string, p: string) => admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u, p]);
    await grant(ids.owner, "*:*");
    for (const p of ["candidate:view", "candidate:update", "candidate:create", "ledger:create", "ledger:view"]) await grant(ids.alice, p);
    for (const p of ["agency:view", "agency:create", "agency:update"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'assigned')", [ids.alice, p]);
    await grant(ids.carol, "candidate:view");
    agency = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id, owner_user_id) VALUES ($1,'Agency A','NP',$2,$3) RETURNING id",
      [E1, ids.owner, ids.alice])).rows[0].id;
    mgmt = (await admin.query("INSERT INTO agencies (legal_entity_id, name, country, creator_user_id) VALUES ($1,'Agency M','NP',$2) RETURNING id",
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
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: BROWSER, payload: { email: `${k}@logo.test`, password: PW } });
      tokens[k] = j(r).accessToken;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await admin?.end();
  });

  const png = (w: number, hgt: number) => sharp({ create: { width: w, height: hgt, channels: 4, background: { r: 10, g: 30, b: 80, alpha: 0.5 } } }).png().toBuffer();
  const up = (who: Who, url: string, bytes: Buffer, type = "image/png") =>
    app.inject({ method: "POST", url, headers: h(who, { "content-type": type }), payload: bytes });

  it("only the owner changes the company logo; everyone signed in sees a small PNG; the same file twice changes nothing", async () => {
    const url = `/api/v1/logos/entity/${E1}`;
    expect((await get("alice", url)).statusCode).toBe(404);
    const big = await png(1200, 600);
    expect(code(await up("alice", url, big))).toBe("forbidden");
    const r = await up("owner", url, big);
    expect(r.statusCode).toBe(201);
    expect((await up("owner", url, big)).statusCode).toBe(200);
    const s = await get("carol", url);
    expect(s.statusCode).toBe(200);
    expect(s.headers["content-type"]).toBe("image/png");
    const meta = await sharp(s.rawPayload).metadata();
    expect(meta.width).toBe(320); // 1200x600 fits 480x160 as 320x160
    expect(meta.height).toBe(160);
    expect(meta.hasAlpha).toBe(true);
    const o = await app.inject({ url: `${url}?size=original`, headers: h("alice") });
    expect(o.rawPayload.equals(big)).toBe(true);
    expect((await admin.query("SELECT count(*)::int AS n FROM logos WHERE subject_id=$1", [E1])).rows[0].n).toBe(1);
  });

  it("staff change the logo of the agency they handle, not of one they cannot see; others cannot see it", async () => {
    const pic = await png(300, 300);
    expect((await up("alice", `/api/v1/logos/agency/${agency}`, pic)).statusCode).toBe(201);
    expect((await get("alice", `/api/v1/logos/agency/${agency}`)).statusCode).toBe(200);
    expect((await up("alice", `/api/v1/logos/agency/${mgmt}`, pic)).statusCode).toBe(404);
    expect((await get("carol", `/api/v1/logos/agency/${agency}`)).statusCode).toBe(404);
    expect((await get("owner", `/api/v1/logos/agency/${agency}`)).statusCode).toBe(200);
    expect((await up("alice", `/api/v1/logos/agency/${randomUUID()}`, pic)).statusCode).toBe(404);
  });

  it("refuses files that are not real images, mislabelled or tiny; remove keeps history; rows cannot be edited", async () => {
    const url = `/api/v1/logos/agency/${agency}`;
    expect(code(await up("alice", url, Buffer.from("not an image at all, sorry")))).toBe("logo.invalid");
    expect(code(await up("alice", url, await png(200, 200), "image/jpeg"))).toBe("logo.type_mismatch");
    expect(code(await up("alice", url, await png(20, 20)))).toBe("logo.too_small");
    expect((await app.inject({ method: "DELETE", url, headers: h("carol") })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url, headers: h("alice") })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url, headers: h("alice") })).statusCode).toBe(204);
    expect((await get("alice", url)).statusCode).toBe(404);
    expect((await admin.query("SELECT count(*)::int AS n FROM logos WHERE subject_id=$1", [agency])).rows[0].n).toBe(2);
    await expect(admin.query("UPDATE logos SET uploaded_at = now() WHERE subject_id=$1", [agency])).rejects.toThrow();
  });
});
