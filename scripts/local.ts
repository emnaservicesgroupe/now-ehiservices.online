/**
 * LOCAL ONLY. Sets up, starts, stops and resets a persistent local copy of Globe Bridge on this computer.
 *
 *   pnpm local:db        start a private PostgreSQL on 127.0.0.1:54329 (data in .local-only/pgdata)
 *   pnpm local:setup     create the database gb_local, run migrations, create the Super Admin, write .local-only/
 *   pnpm local:demo      add clearly synthetic demo data (staff of several roles, a few made-up candidates)
 *   pnpm local:start     start the API (:4000), the CRM (:3000) and the website (:3001)
 *   pnpm local:status / local:stop / local:reset
 *
 * Hard rules built into this file: it connects only to 127.0.0.1/localhost, it never runs in production mode, it never opens a
 * connection to any other host, and the only database it can ever drop is the local `gb_local` (and only for `local:reset --yes`).
 * Everything it generates (passwords, keys) lives in .local-only/, which is excluded from Git.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { Client } from "pg";
import { migrate } from "../packages/database/src/index";
import { hashPassword } from "../apps/api/src/security";

const ROOT = path.resolve(import.meta.dirname, "..");
const HOME = process.env["LOCAL_ROOT"] ?? path.join(ROOT, ".local-only");
const PORT_DB = 54329;
const DB = "gb_local";
const ENV_FILE = path.join(HOME, "local.env");
const LOGIN_FILE = path.join(HOME, "OWNER_LOGIN.txt");
const PID_FILE = path.join(HOME, "pids.json");
const LOG_DIR = path.join(HOME, "logs");
const PGDATA = path.join(HOME, "pgdata");
const OWNER_EMAIL = "owner@globebridge.local";

const fail = (m: string): never => { console.error(`local: ${m}`); process.exit(1); };
if (process.env["NODE_ENV"] === "production") fail("refusing to run in production mode");

/** The only database this tool may talk to: a PostgreSQL on this same computer. */
const adminUrl = process.env["LOCAL_ADMIN_URL"] ?? `postgres://postgres@127.0.0.1:${PORT_DB}/postgres`;
const isLocalHost = (h: string) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(h);
{
  const u = new URL(adminUrl);
  if (!isLocalHost(u.hostname)) fail(`the database host must be this computer (127.0.0.1 or localhost), not "${u.hostname}". Refusing to continue.`);
}
const withDb = (name: string, user?: string, pass?: string) => {
  const u = new URL(adminUrl);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};
const ensureHome = () => { mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 }); };
const readEnvFile = (): Record<string, string> => {
  if (!existsSync(ENV_FILE)) return {};
  return Object.fromEntries(readFileSync(ENV_FILE, "utf8").split("\n").filter((l) => l.includes("=") && !l.startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
};
const writeSecret = (file: string, text: string) => { writeFileSync(file, text, { mode: 0o600 }); chmodSync(file, 0o600); };
const rnd = (n = 18) => randomBytes(n).toString("base64url");
const portOpen = (port: number) => new Promise<boolean>((res) => {
  const s = net.connect(port, "127.0.0.1");
  s.once("connect", () => { s.destroy(); res(true); });
  s.once("error", () => res(false));
});
const waitHttp = async (url: string, label: string) => {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(url)).status < 500) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  fail(`${label} did not start; see ${LOG_DIR}`);
};

// ── local:db ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
function findPgBin(): string | undefined {
  const dirs = [process.env["LOCAL_PG_BIN"], ...["16", "17", "18", "15"].flatMap((v) => [`/opt/homebrew/opt/postgresql@${v}/bin`, `/usr/local/opt/postgresql@${v}/bin`, `/usr/lib/postgresql/${v}/bin`]),
    "/Applications/Postgres.app/Contents/Versions/latest/bin"].filter(Boolean) as string[];
  const onPath = spawnSync("which", ["initdb"], { encoding: "utf8" }).stdout.trim();
  if (onPath) dirs.unshift(path.dirname(onPath));
  return dirs.find((d) => existsSync(path.join(d, "initdb")));
}
async function dbStart() {
  ensureHome();
  if (await portOpen(PORT_DB)) { console.log(`PostgreSQL is already answering on 127.0.0.1:${PORT_DB}`); return; }
  const bin = findPgBin();
  if (!bin) fail("PostgreSQL was not found. Install it first (macOS: `brew install postgresql@16`), then run this again. Or point LOCAL_ADMIN_URL at your own local PostgreSQL superuser.");
  if (!existsSync(path.join(PGDATA, "PG_VERSION"))) {
    const r = spawnSync(path.join(bin!, "initdb"), ["-D", PGDATA, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { stdio: "inherit" });
    if (r.status !== 0) fail("initdb failed");
  }
  const sock = path.join(HOME, "sock");
  mkdirSync(sock, { recursive: true });
  const r = spawnSync(path.join(bin!, "pg_ctl"), ["-D", PGDATA, "-o", `-p ${PORT_DB} -k ${sock} -c listen_addresses=127.0.0.1`, "-l", path.join(LOG_DIR, "postgres.log"), "-w", "start"], { stdio: "inherit" });
  if (r.status !== 0) fail(`could not start PostgreSQL; see ${path.join(LOG_DIR, "postgres.log")}`);
  console.log(`PostgreSQL started on 127.0.0.1:${PORT_DB} (data: ${PGDATA}). It only accepts connections from this computer.`);
}
function dbStop() {
  const bin = findPgBin();
  if (!bin || !existsSync(path.join(PGDATA, "PG_VERSION"))) return;
  spawnSync(path.join(bin, "pg_ctl"), ["-D", PGDATA, "-m", "fast", "stop"], { stdio: "inherit" });
}

// ── local:setup ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function setup() {
  ensureHome();
  const root = new Client({ connectionString: adminUrl });
  await root.connect().catch(() => fail(`cannot reach PostgreSQL at ${new URL(adminUrl).host}. Run \`pnpm local:db\` first.`));
  if (!(await root.query("SELECT 1 FROM pg_database WHERE datname = $1", [DB])).rowCount) await root.query(`CREATE DATABASE ${DB}`);
  await root.end();

  const admin = new Client({ connectionString: withDb(DB) });
  await admin.connect();
  try {
    await migrate(admin); // additive and checksummed; running it again changes nothing
    const env = readEnvFile();
    const appPw = env["APP_PASSWORD"] ?? rnd(), authPw = env["AUTH_PASSWORD"] ?? rnd();
    await admin.query(`ALTER ROLE gb_app LOGIN PASSWORD '${appPw}'`);
    await admin.query(`ALTER ROLE gb_auth LOGIN PASSWORD '${authPw}'`);

    let priv = env["JWT_PRIVATE_KEY"], pub = env["JWT_PUBLIC_KEY"];
    if (!priv || !pub) {
      const k = generateKeyPairSync("ed25519");
      priv = (k.privateKey.export({ type: "pkcs8", format: "pem" }) as string).trim().replace(/\n/g, "\\n");
      pub = (k.publicKey.export({ type: "spki", format: "pem" }) as string).trim().replace(/\n/g, "\\n");
    }
    const lines = {
      APP_PASSWORD: appPw, AUTH_PASSWORD: authPw,
      DATABASE_URL: withDb(DB, "gb_app", appPw), AUTH_DATABASE_URL: withDb(DB, "gb_auth", authPw),
      JWT_PRIVATE_KEY: priv, JWT_PUBLIC_KEY: pub,
      MFA_ENC_KEY: env["MFA_ENC_KEY"] ?? randomBytes(32).toString("base64"), PII_ENC_KEY: env["PII_ENC_KEY"] ?? randomBytes(32).toString("base64"),
      ALLOWED_ORIGINS: "http://localhost:3000,http://localhost:3001,http://127.0.0.1:3000,http://127.0.0.1:3001",
      COOKIE_SECURE: "false", PORT: "4000", RATE_LIMIT_PUBLIC: "60", RATE_LIMIT_LOGIN: "20", API_URL: "http://127.0.0.1:4000",
    };
    writeSecret(ENV_FILE, `# Generated by pnpm local:setup. Local only. Never commit, never share.\n${Object.entries(lines).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);

    // The first owner: created once, with a strong random passphrase kept only in this folder.
    if ((await admin.query("SELECT 1 FROM users WHERE is_owner LIMIT 1")).rowCount) {
      console.log("A Super Admin already exists; its login file was not touched.");
    } else {
      const passphrase = `${rnd(12)}-${rnd(12)}-Aa1!`;
      await admin.query("BEGIN");
      if (!(await admin.query("SELECT 1 FROM legal_entities LIMIT 1")).rowCount) await admin.query("INSERT INTO legal_entities (name) VALUES ('Globe Bridge Solutions SHPK')");
      const u = await admin.query("INSERT INTO users (email, display_name, is_owner, mfa_required) VALUES ($1,'Owner (local test)',true,true) RETURNING id", [OWNER_EMAIL]);
      const id = u.rows[0].id as string;
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, await hashPassword(passphrase)]);
      await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind, reason) VALUES ($1,'*:*','all','initial owner (local)')", [id]);
      await admin.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail) VALUES (NULL,'owner.provisioned','user',$1,'{}')", [id]);
      await admin.query("COMMIT");
      writeSecret(LOGIN_FILE, [
        "Globe Bridge — LOCAL test Super Admin. This file stays on this computer (it is excluded from Git).", "",
        `Address : http://localhost:3000`, `Email   : ${OWNER_EMAIL}`, `Password: ${passphrase}`, "",
        "First sign-in: the system forces two-factor setup. Scan the QR code with an authenticator app (Google Authenticator, 1Password, Authy…).",
        "To change the password afterwards, use Account → Security inside the CRM.", "",
      ].join("\n"));
      console.log(`Super Admin created. Login details: ${LOGIN_FILE}`);
    }
    console.log(`Database ${DB} is ready (migrations applied). Configuration: ${ENV_FILE}`);
  } finally { await admin.end().catch(() => undefined); }
}

// ── local:start / stop / status ────────────────────────────────────────────────────────────────────────────────────────────
const readPids = (): Record<string, number> => (existsSync(PID_FILE) ? JSON.parse(readFileSync(PID_FILE, "utf8")) : {});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function start() {
  ensureHome();
  const env = readEnvFile();
  if (!env["DATABASE_URL"]) fail("not set up yet: run `pnpm local:setup` first");
  const dbHost = new URL(env["DATABASE_URL"]!).hostname;
  if (!isLocalHost(dbHost)) fail(`DATABASE_URL points at "${dbHost}", which is not this computer. Refusing to start.`);
  if (!(await portOpen(PORT_DB))) fail("PostgreSQL is not running. Run `pnpm local:db` first.");
  const pids = readPids();
  if (Object.values(pids).some(alive)) fail("already running (see `pnpm local:status`); run `pnpm local:stop` first");
  for (const app of ["crm", "web"]) if (!existsSync(path.join(ROOT, "apps", app, ".next"))) fail(`the ${app} app is not built: run \`pnpm build:apps\` first`);

  const childEnv = { ...process.env, ...env, NODE_ENV: "development" } as NodeJS.ProcessEnv;
  const launch = (name: string, cmd: string, args: string[], cwd: string, e: NodeJS.ProcessEnv): ChildProcess => {
    const out = openSync(path.join(LOG_DIR, `${name}.log`), "a");
    const p = spawn(cmd, args, { cwd, env: e, detached: true, stdio: ["ignore", out, out] });
    p.unref(); closeSync(out);
    return p;
  };
  const api = launch("api", "npx", ["--no-install", "tsx", "apps/api/src/main.ts"], ROOT, childEnv);
  await waitHttp("http://127.0.0.1:4000/readyz", "the API");
  const crm = launch("crm", "npx", ["--no-install", "next", "start", "-p", "3000"], path.join(ROOT, "apps/crm"), childEnv);
  const web = launch("web", "npx", ["--no-install", "next", "start", "-p", "3001"], path.join(ROOT, "apps/web"), childEnv);
  await waitHttp("http://127.0.0.1:3000/login", "the CRM");
  await waitHttp("http://127.0.0.1:3001/en", "the website");
  writeFileSync(PID_FILE, JSON.stringify({ api: api.pid, crm: crm.pid, web: web.pid }));
  console.log("\nRunning locally:\n  CRM      http://localhost:3000\n  Website  http://localhost:3001  (Arabic: /ar, English: /en)\n  API      http://127.0.0.1:4000\nLogin details: " + LOGIN_FILE + "\nStop with: pnpm local:stop");
}
function stop() {
  const pids = readPids();
  for (const [name, pid] of Object.entries(pids)) {
    if (!pid || !alive(pid)) continue;
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
    console.log(`stopped ${name}`);
  }
  rmSync(PID_FILE, { force: true });
}
async function status() {
  const pids = readPids();
  for (const [name, port] of [["api", 4000], ["crm", 3000], ["web", 3001]] as const) {
    console.log(`${name.padEnd(4)} ${(await portOpen(port)) ? "running" : "stopped"}  (port ${port}${pids[name] ? `, pid ${pids[name]}` : ""})`);
  }
  console.log(`db   ${(await portOpen(PORT_DB)) ? "running" : "stopped"}  (port ${PORT_DB})`);
}

// ── local:mcp: the CRM as an MCP server for an assistant on THIS computer (stdio, no port) ───────────────────
async function mcp() {
  ensureHome();
  const env = readEnvFile();
  if (!env["DATABASE_URL"]) fail("not set up yet: run `pnpm local:setup` first");
  if (!isLocalHost(new URL(env["DATABASE_URL"]!).hostname)) fail("DATABASE_URL is not this computer. Refusing to start.");
  if (!(await portOpen(PORT_DB))) fail("PostgreSQL is not running. Run `pnpm local:db` first.");
  const email = process.argv[3] ?? "recruiter@globebridge.local";   // a staff account, never the owner: the server refuses an owner
  const child = spawn("npx", ["--no-install", "tsx", "apps/api/src/mcp-main.ts"], { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env, MCP_USER_EMAIL: email, NODE_ENV: "development" } as NodeJS.ProcessEnv });
  child.on("exit", (code) => process.exit(code ?? 0));
}

// ── local:reset: removes the LOCAL test database only ──────────────────────────────────────────────────────────────────────
async function reset() {
  if (!process.argv.includes("--yes")) fail("this deletes the local test database " + DB + " and its login file. Run again with --yes to confirm.");
  stop();
  const root = new Client({ connectionString: adminUrl });
  await root.connect();
  await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); // the fixed local name; nothing else can be dropped by this tool
  await root.end();
  rmSync(ENV_FILE, { force: true });
  rmSync(LOGIN_FILE, { force: true });
  console.log("Local test database removed. Run `pnpm local:setup` to start again.");
}

// ── local:demo: synthetic data only, clearly labelled ──────────────────────────────────────────────────────────────────────
async function demo() {
  const admin = new Client({ connectionString: withDb(DB) });
  await admin.connect().catch(() => fail("run `pnpm local:setup` first"));
  try {
    const entity = (await admin.query("SELECT id FROM legal_entities ORDER BY created_at LIMIT 1")).rows[0]?.id as string | undefined;
    if (!entity) return fail("no legal entity: run `pnpm local:setup` first");
    if ((await admin.query("SELECT 1 FROM users WHERE email = 'recruiter@globebridge.local'")).rowCount) { console.log("The demo data is already there."); return; }
    const pw = `${rnd(10)}-Aa1!`;
    const hash = await hashPassword(pw);
    const staff = [
      ["recruiter@globebridge.local", "Recruiter (demo)", ["candidate:view", "candidate:create", "candidate:update", "candidate:share", "document:view", "document:upload", "application:view", "job:view", "employer:view"], ["created", "assigned"]],
      ["viewer@globebridge.local", "Read-only (demo)", ["candidate:view"], ["assigned"]],
    ] as const;
    const lines: string[] = [];
    const staffIds: string[] = [];
    for (const [email, name, perms, scopes] of staff) {
      const id = randomUUID();
      staffIds.push(id);
      await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,false,false)", [id, email, name]);
      await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [id, hash]);
      for (const p of perms) for (const s of scopes) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,$3)", [id, p, s]);
      lines.push(`${email}`);
    }
    const owner = (await admin.query("SELECT id FROM users WHERE is_owner LIMIT 1")).rows[0].id as string;
    const demoCandidates: [string, string, string, string][] = [["Demo", "Candidate One", "welder", "TN"], ["Demo", "Candidate Two", "tailor", "MA"], ["Demo", "Candidate Three", "driver", "EG"]];
    // The owner made them; the first two are handed to the recruiter and the third to the read-only account, so each demo login sees its own
    // files and not the other's (staff isolation is part of what the owner is invited to try).
    for (const [i, [g, f, prof, nat]] of demoCandidates.entries()) {
      await admin.query(`INSERT INTO candidates (legal_entity_id, file_no, given_names, family_name, creator_user_id, owner_user_id, assignee_user_id, profession, nationality, destination_country)
                         VALUES ($1, gb.next_file_no($1), $2, $3, $4, $4, $5, $6, $7, 'AL')`, [entity, g, `${f} (synthetic)`, owner, staffIds[i < 2 ? 0 : 1], prof, nat]);
    }
    writeSecret(path.join(HOME, "DEMO_STAFF_LOGIN.txt"), `Synthetic demo staff (local only). Password for all of them: ${pw}\n${lines.join("\n")}\nThe made-up candidates are named "Demo … (synthetic)": the recruiter sees two of them, the read-only account one, the owner all three.\n`);
    console.log(`Demo data added (3 synthetic candidates, 2 demo staff accounts). Login details: ${path.join(HOME, "DEMO_STAFF_LOGIN.txt")}`);
  } finally { await admin.end().catch(() => undefined); }
}

const cmd = process.argv[2];
const table: Record<string, () => void | Promise<void>> = { db: dbStart, "db-stop": dbStop, setup, demo, start, stop, status, reset, mcp };
if (!cmd || !table[cmd]) fail(`usage: tsx scripts/local.ts <${Object.keys(table).join("|")}>`);
await table[cmd!]!();
