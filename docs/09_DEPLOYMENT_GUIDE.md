# 09 — Deployment, Load Balancing, Backup & Release

Status: **design.** Nothing here has been run against a real server. The only verified facts are in §1.

## 1. Verified facts (read-only checks, this session)

| Fact | Result | Consequence |
|---|---|---|
| Hostinger VPS | 1 running instance: **KVM 2 — 2 vCPU / 8 GB RAM / 100 GB disk / Ubuntu 24.04 LTS** | Docker + Compose is possible (root access). Resource-tight (see `02` §9). |
| Hostinger managed web hosting | **none** | No shared-hosting constraints to design around; the VPS is the only compute target. |
| Domain portfolio | 3 active entries (one is a free domain) | Confirm `ehiservices.online` (site + `crm.`) and `emnavisaservices.com` (mail) are in the account and who controls DNS **before** any DNS/mail change (needs authorisation). |
| VPS contents | **unknown** | Could host the legacy CRM. S1 forbids deploying into an occupied target → inspect (read-only) first, or provision a fresh VPS. |
| Tooling in the dev sandbox | Node v22.23.5, pnpm 10.28.0, Docker 29.9.3 | Phase-1 scaffold can be built and tested here. |

## 2. Environments & hostnames (configurable, nothing hard-coded)

| Env | Public | CRM | API | Notes |
|---|---|---|---|---|
| dev | `localhost:3000` | `localhost:3001` | `localhost:4000` | Docker Compose, fake adapters, Mailpit |
| staging | `staging.<domain>` (HTTP basic-auth *plus* IP allow-list or SSO) | `crm.staging.<domain>` | `api.staging.<domain>` | **separate VPS recommended**; isolated credentials & synthetic data |
| prod | `ehiservices.online` (+`www`) | `crm.ehiservices.online` | `api.ehiservices.online` (MCP, webhooks) | proposed in S1 §4; portal paths `/candidate`, `/employer`, `/agency`, jobs `/jobs` |

MCP endpoint is published **only** when configured + authenticated.

## 3. Load balancing & scaling model

```
Client → Traefik :443 (TLS, HSTS, rate-limit, security headers)
          ├─ router web  → [web#1, web#2]   health: GET /healthz (every 10 s, 3 strikes out)
          ├─ router crm  → [crm#1]          noindex, staff rate-limit
          └─ router api  → [api#1, api#2]   health: GET /readyz (DB+Redis reachable)
```

- **Algorithm:** round-robin with health checks (apps are stateless; no sticky sessions needed — sessions live in Postgres/Redis).
- **Scale-out:** `docker compose up -d --scale api=4` (limited by CPU/RAM; measured, not assumed).
- **Workers** scale independently (`--scale worker=2`) with per-queue concurrency caps (FFmpeg ≤ 1 concurrent on 2 vCPU).
- **What this does and does not give you:** zero-downtime deploys, instance-level fault tolerance, independent scaling of tiers. It does **not** give host-level HA — a single VPS is a single point of failure. Path to real HA: second host + external L4 balancer, Postgres primary/replica, MinIO distributed or managed S3 (see `02` §9). We state this plainly rather than claim "high availability".

## 4. Reference stack
**`infrastructure/docker/compose.yml` (implemented).** Traefik v3 (TLS via Let's Encrypt, HTTP→HTTPS redirect, health-checked load balancing) in front of `web`×2, `crm`×1, `api`×2, with PostgreSQL 17 on an internal-only network and a one-shot `migrate` job that applies migrations and then gives the `gb_app`/`gb_auth` roles their logins from files. Properties asserted by `pnpm verify:compose` (so an edit cannot silently weaken them): only Traefik publishes ports; the database has no route to the internet; every app container drops all capabilities, is `no-new-privileges` and read-only; the Docker socket is mounted **read-only into a filtering proxy only** (no POST/EXEC), never into Traefik or the apps; database URLs, JWT keys and the MFA key are mounted **files**, never environment values; startup order is database healthy → migrations complete → API. `/api/` routes outrank page routes on both public hosts, so the browser only ever talks to its own origin.

**Deploy (single VPS):**
```bash
node scripts/init-secrets.mjs /opt/globe-bridge/secrets          # generates all credentials as 0600 files; refuses to overwrite
cp infrastructure/docker/deploy.vars.example /opt/globe-bridge/deploy.vars   # set SITE_HOST, CRM_HOST, ACME_EMAIL
docker compose --env-file /opt/globe-bridge/deploy.vars -f infrastructure/docker/compose.yml up -d --build
```
Then create the **first owner account** (one-time; the command refuses to run if an owner already exists; you choose your own passphrase of ≥ 12 characters and supply it as a file so it never touches shell history or `docker inspect`; MFA is forced at first sign-in):
```bash
install -m 600 /dev/null /opt/globe-bridge/owner-passphrase && $EDITOR /opt/globe-bridge/owner-passphrase   # type your passphrase, save
docker compose --env-file /opt/globe-bridge/deploy.vars -f infrastructure/docker/compose.yml run --rm \
  -e OWNER_EMAIL=you@example.com -e OWNER_NAME="Your Name" -e ENTITY_NAME="Globe Bridge Solutions SHPK" \
  -e OWNER_PASSWORD_FILE=/run/owner-passphrase -v /opt/globe-bridge/owner-passphrase:/run/owner-passphrase:ro \
  migrate node provision-owner.mjs
shred -u /opt/globe-bridge/owner-passphrase
```
Finally point the DNS A records for the site and CRM hosts at the VPS (currently `ehiservices.online` is a Hostinger parked page pointing at `2.57.91.91`, which is **not** the VPS `187.77.108.1`) and take the first backup. A change-password and password-reset flow is not built yet (docs/11 `IAM-01`).

**Not yet done (be aware before relying on it):** the images were **not built or run in the authoring environment (no Docker daemon)** — the bundles and Next.js standalone servers they contain were built and run natively in production mode (`pnpm verify:bundle`; standalone layout checked), so the remaining risk is in the Dockerfile mechanics, which the first `up --build` on a real host will confirm. Base images are tag-pinned, not digest-pinned (do this in CI before production). No backup service, PgBouncer, Redis, worker or MinIO yet — they are added when the modules that need them land (nothing ships an unused service). **ClamAV is in the stack** (D-43): an internal container (about 2 GB of memory, signatures downloaded on first start, a few minutes) that only the API can reach; **production refuses to start without it** unless `DOCUMENT_SCAN=off` is set on purpose, and while it is not answering, document uploads are refused rather than waved through. **Document bucket (optional):** to keep document files in a private Cloudflare R2 (or other S3-compatible) bucket instead of PostgreSQL, create the bucket, put its two access keys in `s3_access_key_id` and `s3_secret_access_key` inside the secrets directory (`scripts/init-secrets.mjs` creates them empty and is safe to re-run on an existing directory), set `S3_ENDPOINT` and `S3_BUCKET` in `deploy.vars`, and redeploy. Never make the bucket public: the API is its only reader, so every download passes the permission check and is audited. Documents saved before the bucket was switched on stay in PostgreSQL and keep working. Neither ClamAV nor R2 could be exercised in the authoring environment — the first real upload after deploying is the check. One host is not high availability: replicas give crash tolerance and zero-downtime rolling updates, not protection against losing the machine — backups and a rehearsed restore do that.

## 5. Provisioning checklist (when authorised)

1. Confirm VPS is empty/approved; snapshot via Hostinger.
2. OS hardening: non-root sudo user, SSH keys only, `ufw` (22 restricted, 80, 443), unattended-upgrades, fail2ban (config only), time sync, swap sized, disk encryption status noted.
3. Docker engine + compose plugin, log rotation, `userns` or rootless where practical.
4. DNS (needs owner authorisation): A/AAAA for `@`, `www`, `crm`, `api`, `staging*`. **Mail records untouched** unless separately authorised.
5. Secrets: generate on the server into `/opt/globe-bridge/secrets` (mode 0600), never in the repo or image; JWT Ed25519 key pair + rotation plan; DB role passwords; MinIO keys; encryption data-keys; backup `age` key held offline by the owner.
6. First deploy to staging → smoke → e2e → load → restore drill → owner sign-off → production.

## 6. Release procedure (blue/green on one host)

```
1. CI builds images (tag = git SHA), scans, signs, pushes to registry
2. On server: scripts/release.sh <sha>
     a. pg snapshot (pg_basebackup marker + WAL position) + MinIO versioning on
     b. run EXPAND migrations (backward-compatible only) as `migrator` role
     c. start new containers beside old ones; wait for health
     d. Traefik shifts traffic (labels); old drained (30 s) then stopped
     e. post-deploy smoke (synthetic probes through public URL)
     f. CONTRACT migrations in a later release after soak
3. Failure at any step → scripts/rollback.sh: previous tag live again; if data migration ran, restore point noted in release log
```
Feature flags protect risky behaviour (kill switches for AI, integrations, guest links).

## 7. Backup & recovery

| Item | Method | Frequency | Retention | Offsite |
|---|---|---|---|---|
| PostgreSQL | base backup + continuous WAL archiving (PITR) | base daily, WAL continuous | 30 d (owner/legal to confirm) | encrypted (age) to external S3 |
| Object storage (documents/video) | bucket versioning + `mc mirror` | continuous / hourly | per document-kind policy | external S3 (separate credentials) |
| Config & compose | git | per change | — | git remote |
| Secrets | owner-held offline escrow | on change | — | offline |

- **RPO ≤ 1 h / RTO ≤ 4 h** are *targets*; they are credible only once WAL archiving is live and a **restore drill** has met them. Monitoring alerts if the newest WAL/base is older than 2 h / 26 h.
- **Restore drill (monthly + before launch):** provision isolated stack → restore base+WAL to a chosen time → restore objects → run integrity script (row counts per table, document checksum sample/full, journal balance per currency, open balances by currency vs. report) → boot app against restored data → smoke e2e → record duration vs RTO.
- 100 GB disk budget: videos and WAL will exhaust it — enable offsite lifecycle early; alert at 70/80/90 %.

## 8. Observability & operations
Prometheus + Grafana (or hosted free tier to save RAM), Loki or journald shipping, Uptime probes on public URLs and `/readyz`, alert routes to owner phone/e-mail (D-18). Dashboards: API latency/error budget, queue depth/DLQ, DB connections/locks, disk, backups age, cert expiry, integration health, login anomalies. Platform-status screen in CRM mirrors these (read-only).

## 9. Runbooks to write in Phase 9
`release.md` · `rollback.md` · `restore.md` · `rotate-keys.md` · `revoke-all-sessions.md` · `integration-outage.md` · `disk-full.md` · `onboard-owner.md` (secure first-login: invitation → MFA enrol → recovery codes → break-glass escrow) · `leaver.md`.

## 10. Hosting alternatives (if the VPS is rejected or occupied)
Same containers run unchanged on another VPS, or on a PaaS that supports long-running containers + private networking (Render/Fly/…); the platform is portable because it depends only on Postgres, Redis, S3-API storage and a TLS-terminating proxy. Vercel suits the two Next.js apps but **not** the stateful pieces (Postgres, MinIO, workers, ClamAV) — mixing is possible but adds latency, cost and a second trust boundary; not recommended for v1.
