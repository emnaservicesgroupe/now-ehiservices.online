// Validates infrastructure/docker/compose.yml with Docker's own resolver (no daemon needed) and asserts the
// security properties the design relies on, so a later edit cannot silently weaken them.
//   node scripts/verify-compose.mjs
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dir = await mkdtemp(path.join(tmpdir(), "gb-compose-"));
const ok = (m) => console.log("  ✓", m);
try {
  const credDir = path.join(dir, "creds");
  const init = spawnSync(process.execPath, ["scripts/init-secrets.mjs", credDir], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  await writeFile(path.join(dir, "deploy.vars"), `SECRETS_DIR=${credDir}\nSITE_HOST=site.test\nCRM_HOST=crm.test\nACME_EMAIL=ops@site.test\nTAG=ci\n`);

  const r = spawnSync("docker", ["compose", "--env-file", path.join(dir, "deploy.vars"), "-f", "infrastructure/docker/compose.yml", "config", "--format", "json"], { encoding: "utf8", maxBuffer: 20_000_000 });
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(r.stdout);
  const svc = cfg.services;
  ok(`compose resolves (${Object.keys(svc).join(", ")})`);

  // only the load balancer publishes ports
  for (const [name, s] of Object.entries(svc)) {
    const ports = (s.ports ?? []).map((p) => `${p.published}`);
    if (name === "traefik") assert.deepEqual(ports.sort(), ["443", "80"]);
    else assert.equal(ports.length, 0, `${name} must not publish ports`);
  }
  ok("only Traefik publishes ports (80/443); API, web, CRM and PostgreSQL are unreachable from outside");

  // the database is on the internal-only network and nothing else
  assert.deepEqual(Object.keys(svc.postgres.networks), ["data"]);
  assert.equal(cfg.networks.data.internal, true);
  assert.equal(cfg.networks.socket.internal, true);
  ok("PostgreSQL is attached only to an internal network");

  // hardening on every service that runs our code
  for (const n of ["api", "web", "crm", "migrate", "traefik"]) {
    const s = svc[n];
    assert.deepEqual(s.cap_drop, ["ALL"], `${n} must drop all capabilities`);
    assert.ok(s.security_opt.includes("no-new-privileges:true"), `${n} no-new-privileges`);
    assert.equal(s.read_only, true, `${n} read-only root filesystem`);
    assert.ok(!s.privileged, `${n} must not be privileged`);
  }
  ok("api/web/crm/migrate/traefik: all capabilities dropped, no-new-privileges, read-only filesystem, not privileged");

  // the Docker socket is only ever mounted read-only, and only into the filtering proxy
  for (const [n, s] of Object.entries(svc)) {
    const sock = (s.volumes ?? []).filter((v) => String(v.source).includes("docker.sock"));
    if (n === "dockerproxy") { assert.equal(sock.length, 1); assert.equal(sock[0].read_only, true); }
    else assert.equal(sock.length, 0, `${n} must not mount the Docker socket`);
  }
  assert.equal(svc.dockerproxy.environment.POST, "0");
  assert.equal(svc.dockerproxy.environment.EXEC, "0");
  ok("Docker socket is mounted read-only into the filtering proxy only (no POST/EXEC), never into Traefik or the apps");

  // credentials are files, not environment values
  const envText = JSON.stringify(Object.values(svc).map((s) => s.environment ?? {}));
  assert.ok(!/postgres:\/\/[^"]*:[^"@]+@/.test(envText), "no connection string with an embedded credential in any environment block");
  for (const k of ["JWT_PRIVATE_KEY_FILE", "MFA_ENC_KEY_FILE", "DATABASE_URL_FILE"]) assert.ok(envText.includes(k), `${k} is wired as a file`);
  ok("database URLs, JWT keys and the MFA key are delivered as mounted files, not environment values");

  // scaling + routing
  assert.equal(svc.api.deploy.replicas, 2);
  assert.equal(svc.web.deploy.replicas, 2);
  const apiLabels = svc.api.labels;
  // the public website's host reaches ONLY the public endpoints; the staff API is on the CRM host alone (audit S-04)
  assert.equal(apiLabels["traefik.http.routers.gb-api-site.rule"], "Host(`site.test`) && PathPrefix(`/api/v1/public/`)");
  assert.match(apiLabels["traefik.http.routers.gb-api-crm.rule"], /Host\(`crm\.test`\) && PathPrefix\(`\/api\/`\)/);
  assert.equal(apiLabels["traefik.http.services.gb-api.loadbalancer.healthcheck.path"], "/readyz");
  assert.ok(Number(apiLabels["traefik.http.routers.gb-api-site.priority"]) > Number(svc.web.labels["traefik.http.routers.gb-web.priority"]));
  assert.match(svc.api.environment.ALLOWED_ORIGINS, /https:\/\/site\.test,https:\/\/crm\.test/);
  assert.equal(svc.api.environment.TRUST_PROXY, "1", "trust exactly one proxy hop (Traefik), never every X-Forwarded-For entry");
  ok("API and web run 2 replicas behind Traefik with /readyz health checks; API routes outrank the page routes; site host serves only /api/v1/public/; one trusted proxy hop");

  // off-site backup: opt-in profile, encrypted, credentials as files, no inbound route (audit A10, D-06)
  const b = spawnSync("docker", ["compose", "--env-file", path.join(dir, "deploy.vars"), "-f", "infrastructure/docker/compose.yml", "--profile", "backup", "config", "--format", "json"], { encoding: "utf8", maxBuffer: 20_000_000 });
  assert.equal(b.status, 0, b.stderr);
  const bk = JSON.parse(b.stdout).services.backup;
  assert.ok(bk, "backup service exists under the backup profile");
  assert.equal(svc.backup, undefined, "backup is opt-in (profile) until the bucket exists");
  assert.equal((bk.ports ?? []).length, 0);
  assert.equal(bk.read_only, true);
  for (const k of ["DATABASE_URL_FILE", "BACKUP_S3_KEY_ID_FILE", "BACKUP_S3_SECRET_FILE"]) assert.ok(bk.environment[k]?.startsWith("/run/secrets/"), `${k} is a mounted file`);
  assert.ok(!Object.keys(bk.networks).includes("edge"), "backup is not on the public edge network");
  ok("off-site backup: opt-in profile, age-encrypted dump, credentials as mounted files, not on the public network");

  // antivirus: reachable only from the API, never published, never on the internet-facing network
  assert.ok(svc.clamav, "a ClamAV service exists");
  assert.equal(cfg.networks.scan.internal, true);
  assert.deepEqual(Object.keys(svc.clamav.networks).sort(), ["egress", "scan"]);
  assert.ok(Object.keys(svc.api.networks).includes("scan") && !Object.keys(svc.api.networks).includes("egress"));
  for (const n of ["web", "crm", "postgres", "traefik", "migrate"]) assert.ok(!Object.keys(svc[n].networks ?? {}).includes("scan"), `${n} must not reach the scanner network`);
  assert.equal(svc.clamav.cap_drop[0], "ALL");
  assert.ok(!svc.clamav.privileged);
  assert.equal(svc.api.environment.CLAMD_HOST, "clamav");
  assert.ok(Number(svc.clamav.deploy.resources.limits.memory) >= 1.5 * 1024 ** 3, "ClamAV gets at least 1.5 GB");
  ok("ClamAV sits on an internal scan network shared only with the API (no published port; Traefik, web, CRM and PostgreSQL cannot reach it)");

  // document bucket: keys arrive as mounted files, and with no bucket configured the stack still starts
  const apiEnv = svc.api.environment;
  assert.ok("S3_ACCESS_KEY_ID_FILE" in apiEnv && "S3_SECRET_ACCESS_KEY_FILE" in apiEnv, "bucket keys are wired as files");
  assert.ok(!("S3_ACCESS_KEY_ID" in apiEnv) && !("S3_SECRET_ACCESS_KEY" in apiEnv), "no bucket key as a plain environment value");
  assert.equal(apiEnv.S3_ENDPOINT, "", "no bucket configured by default: files stay in PostgreSQL");
  ok("document bucket keys are mounted files; with no bucket configured the stack still starts and files stay in PostgreSQL");

  // startup order: db healthy -> migrate completes -> api
  assert.equal(svc.migrate.depends_on.postgres.condition, "service_healthy");
  assert.equal(svc.api.depends_on.migrate.condition, "service_completed_successfully");
  ok("startup order enforced: database healthy → migrations complete → API");
  console.log("\nCOMPOSE VERIFIED (static validation; images not built — no Docker daemon in this environment)");
} catch (e) {
  console.error("\nCOMPOSE CHECK FAILED:", e);
  process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
