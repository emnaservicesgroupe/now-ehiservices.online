/**
 * LOCAL ONLY. Sets up, starts, stops and resets a persistent local copy of Globe Bridge on this computer.
 *
 *   pnpm local:db        start a private PostgreSQL on 127.0.0.1:54329 (data in .local-only/pgdata)
 *   pnpm local:setup     create the database gb_local, run migrations, create the Super Admin, write .local-only/
 *   pnpm local:demo      add clearly synthetic demo data (staff of several roles, a few made-up candidates)
 *   pnpm local:start     start the API (:4000), the CRM (:3000) and the website (:3001)
 *   pnpm local:status / local:stop / local:reset
 *   pnpm local:login           print the saved owner and demo logins on this computer's terminal
 *   pnpm local:owner-password  set a NEW owner password (random; with --choose you type your own). Also clears a lockout; --reset-mfa also lets two-factor be set up again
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
import readline from "node:readline";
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
const waitHttp = async (url: string, label: string, onFail?: () => void) => {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(url)).status < 500) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  onFail?.();
  fail(`${label} did not start; see ${LOG_DIR}`);
};
const SERVICES = [["API", "api", 4000], ["CRM", "crm", 3000], ["website", "web", 3001]] as const;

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

/** `passphrase` is null when the owner typed their own: that password is never written to disk in clear. */
const writeOwnerLogin = (email: string, passphrase: string | null) => writeSecret(LOGIN_FILE, [
  "Globe Bridge — LOCAL test Super Admin. This file stays on this computer (it is excluded from Git).", "",
  `Address : http://localhost:3000`, `Email   : ${email}`, `Password: ${passphrase ?? "(the one you chose yourself; it is not saved here)"}`, "",
  "First sign-in: the system forces two-factor setup. Scan the QR code with an authenticator app (Google Authenticator, 1Password, Authy…).",
  "Cannot scan? Choose \"Can't scan? Enter this key manually\" and type the key into an authenticator or the macOS Passwords app.",
  "Lost the password, or locked out after wrong tries: run `pnpm local:owner-password`.", "",
].join("\n"));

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
      writeOwnerLogin(OWNER_EMAIL, passphrase);
      console.log(`Super Admin created. Login details: ${LOGIN_FILE}  (print them with: pnpm local:login)`);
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
  // Another program on these ports would otherwise answer in place of this install, and the page that opens would be the OTHER program's
  // (an old copy, or a leftover test run). Say so, instead of printing "Running locally".
  const busy: string[] = [];
  for (const [label, , port] of SERVICES) if (await portOpen(port)) busy.push(`${label} (port ${port})`);
  if (busy.length) {
    fail(`not started: another program is already using ${busy.join(", ")}. What opens in the browser would be that program, not this install.\n` +
      "  Find it:  lsof -nP -iTCP:3000 -iTCP:3001 -iTCP:4000 -sTCP:LISTEN\n  Stop it:  kill <PID from the list>   (an old copy of Globe Bridge or a leftover `pnpm e2e` run is the usual cause)\n  Then run `pnpm local:start` again.");
  }
  for (const app of ["crm", "web"]) if (!existsSync(path.join(ROOT, "apps", app, ".next"))) fail(`the ${app} app is not built: run \`pnpm build:apps\` first`);

  const childEnv = { ...process.env, ...env, NODE_ENV: "development" } as NodeJS.ProcessEnv;
  const launch = (name: string, cmd: string, args: string[], cwd: string, e: NodeJS.ProcessEnv): ChildProcess => {
    const out = openSync(path.join(LOG_DIR, `${name}.log`), "a");
    const p = spawn(cmd, args, { cwd, env: e, detached: true, stdio: ["ignore", out, out] });
    p.unref(); closeSync(out);
    return p;
  };
  const api = launch("api", "npx", ["--no-install", "tsx", "apps/api/src/main.ts"], ROOT, childEnv);
  writeFileSync(PID_FILE, JSON.stringify({ api: api.pid })); // written at once, so `pnpm local:stop` can always clean up
  await waitHttp("http://127.0.0.1:4000/readyz", "the API", stop);
  const crm = launch("crm", "npx", ["--no-install", "next", "start", "-p", "3000"], path.join(ROOT, "apps/crm"), childEnv);
  const web = launch("web", "npx", ["--no-install", "next", "start", "-p", "3001"], path.join(ROOT, "apps/web"), childEnv);
  writeFileSync(PID_FILE, JSON.stringify({ api: api.pid, crm: crm.pid, web: web.pid }));
  await waitHttp("http://127.0.0.1:3000/login", "the CRM", stop);
  await waitHttp("http://127.0.0.1:3001/en", "the website", stop);
  // A port can answer while OUR process has already died: make sure the one that answers is the one just started.
  for (const [label, key] of [["API", "api"], ["CRM", "crm"], ["website", "web"]] as const) {
    const p = { api, crm, web }[key];
    if (!p.pid || !alive(p.pid)) { stop(); fail(`the ${label} stopped right after starting, so the page that answered is not this install. See ${path.join(LOG_DIR, `${key}.log`)}`); }
  }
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
  for (const [, name, port] of SERVICES) {
    const up = await portOpen(port), mine = Boolean(pids[name] && alive(pids[name]!));
    // "running" only when the process this install started is the one alive; a busy port with no such process belongs to something else.
    const state = up && mine ? "running" : up ? "PORT USED BY ANOTHER PROGRAM (not this install; see `pnpm local:start`)" : mine ? "started but not answering (see .local-only/logs)" : "stopped";
    console.log(`${name.padEnd(4)} ${state}  (port ${port}${mine ? `, pid ${pids[name]}` : ""})`);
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
  rmSync(path.join(HOME, "DEMO_STAFF_LOGIN.txt"), { force: true }); // its passwords belonged to the database just removed
  console.log("Local test database removed. Run `pnpm local:setup` to start again.");
}

// ── local:login: show the saved logins (they exist only on this computer) ──────────────────────────────────────────────────
function login() {
  const files = [LOGIN_FILE, path.join(HOME, "DEMO_STAFF_LOGIN.txt")].filter((f) => existsSync(f));
  if (!files.length) fail("there is no login file yet. Run `pnpm local:setup` first, or `pnpm local:owner-password` if the database already exists.");
  for (const f of files) console.log(`── ${f}\n${readFileSync(f, "utf8")}`);
  console.log("Type the email and the password yourself if the browser fills in old ones (the yellow fields): a saved login from another run is the usual reason for \"Email or password is incorrect\".");
}

/** The owner types the password they want (at least 12 characters, the same rule as the CRM's own password setup), twice. It is only ever seen here. */
async function chooseOwnerPassword(): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator](); // buffers lines, so a piped answer works as well as typing
  const ask = async (q: string) => { process.stdout.write(q); const n = await lines.next(); return n.done ? null : String(n.value); };
  try {
    for (let i = 0; i < 3; i++) {
      const a = await ask("Type the owner password you want (at least 12 characters; it is shown as you type): ");
      if (a === null) break;
      if (a.length < 12 || a.length > 256) { console.log("Use between 12 and 256 characters (a short phrase is fine)."); continue; }
      const b = await ask("Type it again: ");
      if (b === null) break;
      if (a !== b) { console.log("They did not match. Try again."); continue; }
      return a;
    }
  } finally { rl.close(); }
  return fail("no valid password was entered, so nothing was changed.");
}

// ── local:owner-password: a NEW owner password, and a cleared lockout ──────────────────────────────────────────────────────
async function ownerPassword() {
  const admin = new Client({ connectionString: withDb(DB) });
  await admin.connect().catch(() => fail("cannot reach the local database. Run `pnpm local:db`, then `pnpm local:setup`."));
  try {
    const owner = (await admin.query("SELECT id, email, status FROM users WHERE is_owner ORDER BY created_at LIMIT 1")).rows[0] as { id: string; email: string; status: string } | undefined;
    if (!owner) return fail("there is no owner account in the local database yet: run `pnpm local:setup`.");
    const resetMfa = process.argv.includes("--reset-mfa");
    const chosen = process.argv.includes("--choose");
    const passphrase = chosen ? await chooseOwnerPassword() : `${rnd(12)}-${rnd(12)}-Aa1!`;
    const hash = await hashPassword(passphrase);
    await admin.query("BEGIN");
    await admin.query(
      `INSERT INTO user_credentials (user_id, password_hash, password_changed_at, failed_attempts, locked_until) VALUES ($1,$2,now(),0,NULL)
       ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, password_changed_at = now(), failed_attempts = 0, locked_until = NULL`, [owner.id, hash]);
    await admin.query("DELETE FROM login_throttle WHERE user_id = $1", [owner.id]); // the per-address lock after wrong tries
    if (resetMfa) await admin.query("DELETE FROM mfa_factors WHERE user_id = $1", [owner.id]); // two-factor is set up again at the next sign-in
    await admin.query("UPDATE users SET token_version = token_version + 1 WHERE id = $1", [owner.id]); // signs out any open session
    await admin.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail) VALUES (NULL,'owner.password_reset_local','user',$1,$2)", [owner.id, JSON.stringify({ resetMfa })]);
    await admin.query("COMMIT");
    ensureHome();
    writeOwnerLogin(owner.email, chosen ? null : passphrase);
    console.log(`New owner password set. Address: http://localhost:3000\n  Email   : ${owner.email}\n  Password: ${chosen ? "the one you just typed" : passphrase}\n(details in ${LOGIN_FILE})`);
    if (owner.status !== "active") console.log(`Warning: this account's status is "${owner.status}", so it may still be refused.`);
    console.log(resetMfa ? "Two-factor was cleared: you will be asked to set it up again at the next sign-in." : "Two-factor was not changed. If you lost the authenticator, run again with --reset-mfa.");
  } catch (e) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally { await admin.end().catch(() => undefined); }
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
const table: Record<string, () => void | Promise<void>> = { db: dbStart, "db-stop": dbStop, setup, demo, start, stop, status, reset, mcp, login, "owner-password": ownerPassword };
if (!cmd || !table[cmd]) fail(`usage: tsx scripts/local.ts <${Object.keys(table).join("|")}>`);
await table[cmd!]!();
