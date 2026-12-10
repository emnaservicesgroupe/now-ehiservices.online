# 02 — System Architecture

## 1. Principles

1. **One authoritative backend, one database.** Website, CRM, portals, workers and MCP all call the same API/application services. No second source of truth for money, status or permissions.
2. **Modular monolith.** Strict module boundaries now; extract a module later only when measured load justifies it. No microservices, no Kubernetes at launch.
3. **Authorisation is a data-layer concern.** Every query is built through a scope predicate; PostgreSQL RLS is defence-in-depth, not the only line.
4. **Stateless app tiers.** Web/API instances hold no session or file state → horizontally scalable behind a load balancer.
5. **Async by default for slow things.** Upload scan, OCR, video transcode, e-mail, reminders, imports run on workers via a transactional outbox.
6. **Adapters for everything external.** OCR, LLM, mail, WhatsApp, payments, storage, calendar. A missing credential degrades one adapter, never the platform.
7. **Deterministic core, advisory AI.** Money, dates, permissions and status are code; AI only drafts, explains, extracts (with evidence) and never decides.

## 2. Decisions (ADR log)

| ADR | Decision | Why | Rejected alternatives | Status |
|---|---|---|---|---|
| 001a | **AMENDS 001 (2026-12-09): the API is built directly on Fastify 5, not NestJS.** Module boundaries, the single backend, and OpenAPI-later are unchanged. | NestJS adds a decorator/DI runtime on an 8 GB host and hides control flow in security-critical paths (auth, idempotency, error mapping). Plain functions + explicit dependency objects keep those paths short, testable and auditable; every module takes its dependencies as an argument, so moving to NestJS later is mechanical. | Stay on NestJS as first written | **Implemented; owner to confirm (D-01)** |
| 001 | **NestJS (Fastify) API** as the single backend; **Next.js** for UI only | S1 wants one authoritative backend consumed by site, CRM, portals, MCP, webhooks; DI modules map to bounded contexts; OpenAPI for free; workers share code | Next.js-only with server actions (couples UI deploys to business logic, awkward for MCP/webhooks/workers) | Proposed → owner confirm |
| 002 | **Two Next.js apps**: `web` (public + candidate/agency/employer portals) and `crm` (staff, `crm.` host) | Different threat profiles, caching, indexing, scaling; CRM never indexed, never CDN-cached | One app with host routing (shared blast radius) | Proposed |
| 003 | **PostgreSQL 17 + PgBouncer (transaction mode)** | Constraints, RLS, partial/exclusion indexes, FTS, `numeric`/bigint money | Mongo/MySQL | Accepted |
| 004 | **Drizzle ORM + hand-written SQL migrations** (not Prisma) | Need RLS policies, partial unique indexes, CHECK/EXCLUDE constraints, triggers, `SET LOCAL` per transaction — SQL-first migrations are clearer; Drizzle gives typed queries without hiding SQL | Prisma (weak on partial/exclusion constraints, RLS session vars) | Proposed |
| 005 | **Redis 7 + BullMQ**: queues, rate limits, revocation list, pub/sub cache invalidation | S5 | RabbitMQ (extra service) | Accepted |
| 006 | **S3-compatible private storage**: MinIO on VPS (dev/staging/prod-v1), offsite replica to external S3 | S1 private storage + signed URLs; Hostinger offers no object storage product via the API we checked | Local filesystem (no versioning/signing/multipart) | Needs offsite provider + budget |
| 007 | **Traefik v3** as reverse proxy + load balancer + ACME TLS | Docker-provider discovery, health-checked backends, rolling updates, middlewares (rate limit, headers) | nginx+certbot (fine, more manual) | Proposed |
| 008 | **JWT access (EdDSA, ≤10 min) + opaque rotating refresh in HttpOnly cookie, server-side session row** | S1/S5: revocable sessions; immediate revoke of privileged access via `jti`/session denylist + `token_version` | Long-lived JWT; stateless-only sessions | Accepted |
| 009 | **Outbox pattern** for domain events → BullMQ | No lost events on commit; idempotent consumers | Dual write | Accepted |
| 010 | **Money = bigint minor units + `currency` + `scale` table**; ledger double-entry, append-only | S1 exactness incl. TND 3-dec | float / numeric without currency | Accepted |
| 011 | **Workflow engine = data-driven state machines** (`workflow_templates` → `stages` → `transitions`), versioned, with guards implemented in code | Country-specific routes without redeploys; central validation | Hard-coded enums per country | Accepted |
| 012 | **i18n via ICU message catalogues**; AR (RTL) + EN at launch; SQ/FR/RO extensible; logical CSS properties only | S1 | Left/right physical CSS | Accepted |
| 013 | **Malware scan: ClamAV sidecar**; **video: FFmpeg worker**; **OCR: provider adapter** (local Tesseract baseline, cloud/LLM optional) | Passport data → provider choice has privacy impact (see `05`) | Single vendor lock-in | Needs provider decision |

## 3. Logical architecture

```mermaid
flowchart LR
  subgraph Clients
    V[Visitor / Candidate]:::c
    S[Staff / Owner]:::c
    P[Agency / Employer]:::c
    X[ChatGPT / Claude via MCP]:::c
  end
  subgraph Edge
    T[Traefik: TLS, rate-limit, LB, health checks]
  end
  subgraph Apps
    W[web - Next.js<br/>public site + portals]
    C[crm - Next.js<br/>staff workspace]
    A1[api #1 NestJS]
    A2[api #2 NestJS]
    WK[worker NestJS<br/>BullMQ consumers]
  end
  subgraph Data
    PG[(PostgreSQL 17<br/>RLS, FTS)]
    PB[PgBouncer]
    R[(Redis 7)]
    M[(MinIO / S3 private)]
    AV[ClamAV]
  end
  subgraph External
    OCR[OCR / LLM adapters]
    MAIL[Mail / WhatsApp / Telegram / Meta]
    GD[Google Drive / Calendar]
    OFF[(Offsite backup)]
  end
  V & P --> T --> W
  S --> T --> C
  X --> T --> A1
  W & C --> T --> A1 & A2
  A1 & A2 --> PB --> PG
  A1 & A2 --> R
  A1 & A2 --> M
  WK --> PB
  WK --> R
  WK --> M
  WK --> AV
  WK --> OCR & MAIL & GD
  PG -. WAL + dumps .-> OFF
  M -. replicate .-> OFF
  classDef c fill:#EAF3FC,stroke:#0A2342
```

`web` and `crm` call the API **server-side** (BFF pattern through route handlers) using the user's cookie session; browsers never hold a bearer token in JS-readable storage.

## 4. Backend module map (NestJS)

```
apps/api/src/modules/
  iam/            users, sessions, MFA, invitations, OTP, API tokens
  authz/          policy engine, scope predicates, grants, delegation, field masks
  org/            legal_entities, branches, departments, teams, staff
  candidates/     identity, contacts, passports, family, visa history, duplicates
  intake/         one intake service (manual|web|agency|telegram|ai), quarantine, idempotency
  documents/      documents, versions, requirements, checklists, signed access
  media/          videos, transcoding, sanitized copies, consent
  cases/          service_cases, assignments, ownership history
  workflow/       templates, stages, transitions, guards, stage_events
  employers/      employers, contacts, worker requests/orders/lines
  jobs/           Offer Desk, publication, slugs, public projection
  applications/   employer applications, interviews, primary application
  selection/      guest links, selection requests, reservations, disclosure grants
  agencies/       tree (closure table), delegated scopes, statements
  visa/           visa procedures, permits, appointments, travel, arrival
  scheduling/     calendar events, tasks, reminders (deduped)
  pricing/        price books, versions, snapshots, overrides
  finance/        agreements, milestones, transactions, ledger, receipts, refunds, FX
  payroll/        staff, advances, commissions, expenses, attendance
  agreements/     templates, versions, PDF render, signed copies
  comms/          mail/WhatsApp/Telegram/Meta adapters, threads, outbox, internal chat
  outreach/       company hub, campaigns, rate limits
  ai/             provider abstraction, agents, tool allowlists, MCP server, approvals
  alerts/         rules (deterministic), dedupe, notifications
  reporting/      dashboards, saved views, exports, imports
  audit/          append-only audit, security events
  platform/       settings, feature flags, health, integrations status
```

**Boundary rules** (enforced by `eslint-plugin-boundaries` / `dependency-cruiser` in CI):
- A module may import another module's *public service interface* and *events* only — never its tables or repositories.
- Only `authz` produces SQL scope predicates; repositories **must** take a `ScopedQuery` (compile-time: no `db.select()` on scoped tables outside repositories).
- Only `finance` writes `transactions`/`journal_*`; other modules emit events (`milestone.reached`) and finance reacts.
- Only `workflow` writes `stage_events` and statuses.

## 5. Request pipeline (every API call)

```
Traefik → rate-limit/headers → API
  1. authenticate  (cookie/refresh → access JWT: sig, iss, aud, exp, jti; session not revoked; token_version)
  2. resolve actor (user, roles, scopes, delegations, active entity, locale, tz)
  3. validate input (Zod/class-validator, whitelist-only → no mass assignment)
  4. authorize action  (policy: can(actor, 'candidate:update', resourceRef))
  5. open tx → SET LOCAL app.actor_id / app.scope_hash (RLS)
  6. build scoped query (scope predicate from authz)
  7. execute use-case → emits domain events into outbox (same tx)
  8. project response through field mask for actor's role   ← no raw entity ever serialised
  9. audit (sensitive actions) → commit → return
```

Search, counts, exports, nested relations, storage URLs, WebSocket channels and AI tools all go through steps 2–8; there is no side door.

## 6. File & media pipeline

```
client ──presigned multipart──▶ MinIO  quarantine/  (never readable by clients)
   │ completes → API records document_version(status=uploaded, sha256 pending)
   ▼ outbox event
worker: size/MIME sniff (magic bytes) → ClamAV → checksum → promote to private/  → thumbnails
        images: EXIF strip, rotate, 47×36-ratio crop helper, 48 px / 160 px thumbs
        video:  FFmpeg → HLS/MP4 ladder → poster → *sanitized* copy only when review passes
        scans/PDF: render pages → OCR adapter → extraction draft (never auto-verified)
   ▼
document_version(status=clean|rejected, scan_result, derivatives[])  → UI polls/SSE
```

- Reads are by **short-lived signed URL (≤ 5 min)** minted by the API *after* an authorisation check; URLs contain no PII; object keys are opaque UUIDs.
- Resumable uploads: S3 multipart with persisted part state; client can resume after a network drop (S2 §6).
- Employer/guest video playback uses a separate **sanitized rendition** and per-view tokens; revoke = delete grant, tokens fail on next segment request (HLS key/URL TTL ≤ 60 s).
- Retries use `Idempotency-Key`; a unique `(candidate_id, sha256, kind)` stops duplicate attachments.

## 7. Async processing

Outbox row written in the business transaction → relay publishes to BullMQ → consumers are **idempotent** (keyed by `event_id`).

| Queue | Jobs | Retry / DLQ |
|---|---|---|
| `files` | scan, checksum, thumbnail, EXIF strip | 5× exp. backoff → DLQ + alert |
| `media` | transcode, sanitize, poster | 3× → DLQ |
| `ocr` | extract (adapter), classify | 3× → mark `needs_manual` |
| `mail` | send, poll, bounce handling | provider-aware; "sent" only on provider ack |
| `reminders` | calendar reminders, expiry thresholds, overdue sweeps | cron + dedupe key |
| `finance` | milestone → instalment due, FX snapshot, statement build | exactly-once via unique keys |
| `imports` | CSV/XLSX dry-run & commit | row-level results, resumable |
| `exports` | filtered/large exports, expiry cleanup | signed link, TTL |
| `ai` | agent runs with cost budget | budget stop → human review |

## 8. Search, realtime, caching

- **Search:** PostgreSQL FTS (`simple` + `unaccent`) + `pg_trgm` for names/phones/passports (normalised, indexed). Arabic and Latin forms stored side by side; searches always include the scope predicate. No external search engine at launch.
- **Realtime:** SSE (notifications, upload/OCR state, dashboard counters) with Redis pub/sub fan-out; channel = `user:{id}`; payloads are IDs/ counts only — clients refetch through the normal authorised API.
- **Caching:** `Cache-Control: private, no-store` on every authenticated response; no CDN in front of `crm.` or portals. Only public job/marketing pages use ISR/CDN. Counters may be memoised in Redis **keyed by scope hash**, invalidated by outbox events.

## 9. Deployment topology (target: Hostinger KVM 2 VPS + Docker Compose)

Verified facts about the account (read-only API check, this session): **one running VPS — KVM 2, 2 vCPU, 8 GB RAM, 100 GB disk, Ubuntu 24.04 LTS**; **no managed web-hosting plans**; three domains in the portfolio. Whether the VPS is already occupied (e.g. by the legacy CRM) is **unknown and must be verified before any deployment** (S1 §1).

```
internet ─▶ Traefik (80/443)  ── networks: edge / app / data (data is internal-only)
              ├─ web    ×2   (rolling, healthcheck /healthz)
              ├─ crm    ×1-2
              ├─ api    ×2   (stateless)
              └─ (no public port for pg/redis/minio/clamav)
            worker ×1-2 · pgbouncer · postgres · redis · minio · clamav · backup · prometheus/loki/grafana
```

### Resource budget (planning estimates — **must be load-tested**)

| Service | RAM | Note |
|---|---|---|
| PostgreSQL | 2.0 GB | shared_buffers 1 GB |
| Redis | 0.25 GB | |
| MinIO | 0.5 GB | |
| API ×2 | 1.0 GB | |
| web ×2 + crm ×1 | 1.5 GB | |
| Worker (ffmpeg bursts) | 1.0 GB | CPU-bound; 2 vCPU is the real limit |
| ClamAV | 1.2 GB | signature DB resident |
| Traefik + PgBouncer | 0.2 GB | |
| Monitoring stack | 1.0 GB | or push to a hosted free tier |
| **Total** | **≈ 8.7 GB** | **exceeds 8 GB** |

**Conclusion:** KVM 2 is fine for development-grade staging and a small pilot, but a production target with ClamAV + FFmpeg + monitoring should be **KVM 4 (16 GB)** or split into *app VPS* + *data/worker VPS*. Disk (100 GB) is the other limit: video and backups need external object storage early. Decision recorded in `10_OPEN_DECISIONS.md` (D-04).

### Scaling path (no rewrite)
1. Vertical: KVM 2 → KVM 4/8.
2. Split worker + MinIO to a second VPS (same compose images; change env).
3. Managed Postgres (or primary + streaming replica) → read-only reporting on replica.
4. Second app host behind a second Traefik / external L4 load balancer; sessions already externalised in Postgres/Redis.
5. Only then evaluate Kubernetes.

### Zero-downtime release
`docker compose up -d --no-deps --scale api=4 api` → healthcheck gate → drain old containers; migrations are **expand/contract** (backward-compatible first, destructive later); `release.sh` takes a DB snapshot first; rollback = previous image tag + (if needed) PITR.

## 10. Observability

Structured JSON logs (pino) with request ID, actor ID, **no PII/passport/tokens** (redaction list is a tested allow-list); metrics (Prometheus) for request latency, queue depth, job failures, login failures, 4xx/5xx by route; traces (OpenTelemetry) optional; alerts: queue backlog, DLQ non-empty, backup age > 26 h, cert expiry < 14 d, disk > 80 %, failed-login spikes, integration auth lost. Platform status page in CRM reads the same signals.

## 11. Repository layout

```
globe-bridge/
  apps/ web/ crm/ api/ worker/
  packages/ ui/ database/ validation/ permissions/ workflows/ money/ localization/ config/ api-client/
  infrastructure/ docker/ traefik/ monitoring/ backup/ scripts/
  tests/ unit/ integration/ e2e/ security/ performance/
  docs/  (this folder)
  .github/workflows/ ci.yml
  docker-compose.yml  docker-compose.prod.yml  .env.example
```

`packages/money` and `packages/permissions` are the **only** places money arithmetic and policy definitions live; UI imports them for display/hints but the server remains authoritative.

## 12. Environments

| Env | Where | Data | Notes |
|---|---|---|---|
| dev | developer laptop / Codespace, `docker compose up` | synthetic seed only | all adapters in *fake* mode |
| ci | GitHub Actions | ephemeral Postgres/Redis/MinIO | tests, lint, SCA, secret scan, build |
| staging | access-controlled hostname; **second VPS recommended** | synthetic, isolated credentials | restore rehearsals, e2e, load tests |
| prod | KVM VPS (sized per D-04) | clean DB at launch | only after staging proof + owner approval |

No production data in dev/staging/CI. Secrets via environment/secret files outside git; `.env.example` has no values that work.
