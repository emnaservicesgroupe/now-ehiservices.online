// One command: brings up PostgreSQL-backed API + CRM + website (built apps, `next start`), runs the browser suite, tears down.
//   pnpm e2e            (needs: a superuser connection URL in TEST_DATABASE_URL; apps built with `pnpm build:apps`)
// Local: playwright resolved from NODE_PATH (preinstalled). CI: `npm i -g playwright` + NODE_PATH=$(npm root -g).
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl) throw new Error("TEST_DATABASE_URL (superuser connection) is required");
const tmp = await mkdtemp(path.join(tmpdir(), "gb-e2e-"));
const loginFile = path.join(tmp, "dev-login.json");
const shots = process.env.E2E_SHOTS ?? path.join(tmp, "shots");
const procs = [];
const run = (cmd, args, opts = {}) => {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
  const out = [];
  p.stdout.on("data", (d) => out.push(String(d)));
  p.stderr.on("data", (d) => out.push(String(d)));
  p.out = out;
  procs.push(p);
  return p;
};
const waitFor = async (url, label, p) => {
  for (let i = 0; i < 120; i++) {
    if (p.exitCode !== null) throw new Error(`${label} exited early:\n${p.out.join("")}`);
    try { if ((await fetch(url)).status < 500) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${label} did not become ready:\n${p.out.join("")}`);
};

let code = 1;
try {
  const api = run("npx", ["--no-install", "tsx", "apps/api/src/dev-stack.ts", adminUrl, loginFile]);
  await waitFor("http://127.0.0.1:4000/readyz", "API", api);
  const env = { ...process.env, API_URL: "http://127.0.0.1:4000" };
  const crm = run("npx", ["--no-install", "next", "start", "-p", "3000"], { cwd: "apps/crm", env });
  const web = run("npx", ["--no-install", "next", "start", "-p", "3001"], { cwd: "apps/web", env });
  await waitFor("http://127.0.0.1:3000/login", "CRM", crm);
  await waitFor("http://127.0.0.1:3001/en", "website", web);

  const t = spawn("npx", ["--no-install", "tsx", "tests/e2e/crm.e2e.ts", loginFile, shots], { stdio: "inherit", env: process.env });
  code = await new Promise((r) => t.on("exit", (c) => r(c ?? 1)));
  if (code === 0) console.log(`screenshots: ${shots}`);
} catch (e) {
  console.error(e);
} finally {
  for (const p of procs) { try { p.kill("SIGTERM"); } catch {} }
  if (!process.env.E2E_SHOTS && code === 0) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(code);
}
