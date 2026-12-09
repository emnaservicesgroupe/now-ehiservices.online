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
`infrastructure/docker/compose.reference.yml` — Traefik + web×2 + crm + api×2 + worker + PgBouncer + Postgres + Redis + MinIO + ClamAV + backup, with: internal-only `app`/`data` networks, no published DB ports, read-only root FS, dropped capabilities, `no-new-privileges`, non-root users, memory/CPU limits, healthchecks, graceful stop (30 s). *Syntax parsed and variable-interpolated; the last validation step (loading secret files) was not run because secrets are, correctly, not in git. Images for the four apps do not exist until Phase 1.* Pin third-party images by digest in Phase 1; put Traefik behind a docker-socket proxy before production.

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
