# 07 — Implementation Roadmap (phases & plans)

**How to read this.** Phases are ordered by *risk reduction*, not by module list: we build the foundation, then one complete thin **Albania vertical slice** (proves every layer: public site → CRM → portals → partners → selection → money → receipt), then deepen. This follows S1 §2 "Build sequence" and maps to the 0–9 phase lists of S2/S5.

Effort is **relative sizing** (S/M/L/XL), not dates. Per S2 §22, a calendar and price are not committed until team size, data volume and external accounts are known (decision D-02). A phase may not start until the previous *exit gate* is green, **except** work marked ∥ (parallel).

```mermaid
flowchart LR
  P0[P0 Decide & verify] --> P1[P1 Foundation]
  P1 --> P2[P2 Albania vertical slice]
  P2 --> P3[P3 Core CRM depth]
  P2 --> P4[P4 Public site & portals]
  P3 --> P5[P5 Workflow engine, visa & routes]
  P3 --> P6[P6 Finance, agreements, payroll]
  P4 --> P5
  P5 --> P7[P7 Integrations]
  P6 --> P7
  P7 --> P8[P8 AI, OCR & MCP]
  P5 & P6 & P8 --> P9[P9 Hardening, DR, launch]
```

---

## P0 — Decide, verify, scaffold the plan  (size S) — *this deliverable*
**Deliver:** analysis & ADRs (`docs/01–06`), open-decision list (`10`), requirements matrix (`11`), verified hosting facts (done: KVM 2 VPS, no managed hosting).
**Remaining actions (owner):** answer the 🔴 blockers in `10_OPEN_DECISIONS.md` (D-01…D-06, D-10, D-17, D-23); confirm VPS is not occupied/legacy-hosting; provide official I-Form template file, legal entity details & logos; name the Inside-Albania officer account.
**Exit gate G0:** owner signs ADR-001/002/004/007 + D-01…D-06 (architecture, team/load, VPS occupancy, sizing, staging, offsite backup); staging environment decided.

## P1 — Foundation  (size L)
**Scope**
1. Monorepo (pnpm + Turborepo), TS strict, lint/format, commit hooks (gitleaks), `.env.example`.
2. Docker: `docker-compose.yml` (dev) with Postgres, PgBouncer, Redis, MinIO, ClamAV (fake in dev), Mailpit; `docker-compose.prod.yml` + Traefik; healthchecks; non-root images.
3. `packages/database`: migration runner, roles (owner/app/migrator), RLS scaffolding, audit/outbox/idempotency tables, synthetic seed framework (repeatable).
4. IAM: users, argon2id, invitations, OTP, sessions + rotating refresh, EdDSA JWT + JWKS, MFA (TOTP+WebAuthn), rate limits, revocation list.
5. `authz`: permission catalogue, roles seed, scope predicates, field masks, delegation, **route×role test harness**.
6. `org`: legal entities, branches, departments, staff; settings; feature flags.
7. Private storage: MinIO buckets, presigned multipart, quarantine→scan→promote worker, signed read URLs.
8. `packages/ui` + design tokens + AppShell (AR/EN, RTL, responsive), Storybook, axe CI.
9. CI: typecheck, unit, integration (Testcontainers), SCA, gitleaks, Semgrep, build images, e2e smoke.
10. Observability baseline (logs, metrics, health), audit viewer (owner).

**Exit gate G1 (all automated):** fresh clone → `pnpm i && docker compose up && pnpm db:reset && pnpm seed` yields login for synthetic owner/staff A/B; **T-RBAC-01..03 pass**; RLS test as app role; refresh-reuse revokes family; EICAR rejected; Arabic RTL shell renders; CI green < 15 min.
**Risks:** over-building (limit to what the slice needs); RLS + pooling (`SET LOCAL` in transaction mode) — spike first.

## P2 — Albania vertical slice  (size XL) — *the proof*
Thin but real, production-quality code for the whole chain (S1 §2.2):

| Step | Capability delivered (minimum) |
|---|---|
| 1 | Create employer + worker request/line; **Offer Desk** publishes synthetic job (draft→published); slug + OG preview |
| 2 | **Public site (mobile)**: job list/detail (AR/EN), apply form w/ OTP, uploads (passport/photo/CV), file number, verified next-step screen |
| 3 | **One intake service** + duplicate check + Inside-Albania routing (configured account → owner queue), idempotent retry |
| 4 | CRM: candidate card (identity, documents, thumbnails, states), Candidates list (filters, counts, All/Male/Female, saved view), intake-review queue |
| 5 | **Candidate portal** (verified): stage, documents, appointments |
| 6 | Agency + employer registration → owner approval → portal access; link agency & employer to candidate (no send) |
| 7 | Interview scheduling (one event, card + calendar), reminders (deduped) |
| 8 | **Employer Guest Link** (verified contact, job+line, expiry, revoke) → **video-only** sanitized catalogue → *Selected ×2 ⇒ 1 request* |
| 9 | **Owner approves reservation** (atomic, no overbooking, competing approvals) |
| 10 | Minimal finance: agreement snapshot, **register confirmed advance**, **receipt** (A4, AR/EN), dashboard tiles + drill-down |
| 11 | Pause job ⇒ public action closes, existing application remains |

**Exit gate G2:** the 11-step Playwright scenario passes on *phone viewport* + desktop, in AR and EN, from a clean checkout and also on staging; evidence recorded (expected vs actual, role, route, persisted rows). This is acceptance scenario **A1** + parts of **A5/A6**.
**Risks:** video sanitisation scope creep → ship *exclude-unless-sanitised* policy first, transcode/blur tooling later in P3; guest-link verification channel (mail provider) → Mailpit/dev adapter + one real adapter behind D-26.

## P3 — Core CRM depth  (size XL)
- Candidate full model (family, passport lifecycle & **renewal-as-version**, visa history, employment, education), **AI-free manual intake complete** (bottom-bar **AI Chat · Upload documents** *shell* with manual/doc autofill state machine, locks, conflict badges).
- Duplicate engine v2 + review UI + reversible merge; ownership history & transfers with persistent badge; owner queues/counters (candidate requests, employer documents, interview changes, Inside-Albania approvals, unassigned, failed transfers).
- Agencies: **closure-table tree**, delegated scopes, sub-agencies, restricted agencies, statements skeleton; employers & contacts; worker requests ⇄ openings conversion (multi-line); Offer Desk full lifecycle & history.
- Candidates list v2: table/card, configurable columns, saved views, exports (selected / filtered-all-pages / scope) with expiry & formula-injection guard; **count == list == export** property tests.
- Documents centre: types (incl. reserved *ICAN*), versions, review states, requirements/checklists per route; **video library** (resumable upload, processing states, "why isn't it showing" diagnostic).
- Dashboard v2 (all S1 §5 tiles, filters, tz), staff **My / Shared workspace**, notifications.
- Settings: departments, routes, professions (multilingual + synonyms + request-new), pricing/FX tables, notification rules.

**Exit gate G3:** scenarios **A2** (manual + document-assisted intake, duplicate retry, card-before-OCR) and **A3** (full scope matrix: owner, staff A/B, manager, finance, agency/branch, employer, candidate across UI+API+search+count+export+media) pass.

## P4 — Public website & portals completion  (size L) ∥ with P3 after G2
- Full public site: home, jobs search/filter, job pages (SEO/OG/sitemap/redirect on slug change), Albania Inside/Outside, country/service pages (Romania, Canada, tourist), employers, agencies, about, contact, privacy/terms; owner-editable copy (CMS-lite via settings/content tables).
- **Tourist-visa "Documents to prepare"** — the seven items (valid passport · passport-sized photo · employment certificate · payslips *if applicable* · bank statements *last 12 months* · travel insurance · letter of undertaking) as a versioned checklist, shown **only** on the verified route; **before shipping, ask the owner the one question: which service/destination/applicant route is this list for?** (S1 §4, D-17). Public guidance only; no document collection on the page.
- Employer enquiry form; agency/employer registration + OTP + approval queue; portals polish (agency submissions with locked official contact, statements; employer jobs/requests/verified disclosures; candidate tracking).
- Funnel analytics (privacy-aware: no personal data in payloads), campaign/UTM attribution, Facebook-link campaign attribution.

**Exit gate G4:** Lighthouse mobile ≥ 90 perf/SEO/a11y on key pages (measured, staging); a11y axe zero serious; AR/EN parity; no draft/portal URL indexable (test).

## P5 — Workflow engine, applications, visa & country routes  (size XL)
- `workflow_templates/versions` UI (owner), transition guards, reason rules, evidence attach, concurrency-safe transitions, `stage_events`.
- Employer applications: submit (document checks), independent states, interview scheduling, accept/reject (portal + staff), additional documents, hold/withdraw/reopen, **primary application**, conflicting-procedure block.
- Visa module: procedures, permits, appointments, decision **confirmation permission**, travel/arrival; route templates: Albania Inside/Outside, Romania, Italy, Canada (job search vs post-offer; LMIA/exemption distinctions), tourist visa, work permit, residence — **versioned checklists with official source + verified date** (no rules hard-coded).
- Dashboard drill-downs for stages; overdue/idle engine (time since creation / stage / last real action; opening ≠ action).

**Exit gate G5:** scenario **A4** (multi-line request → openings → two employers → independent reject → colours/audit/primary/dashboard drill) and **A6** (schedule/reschedule/cancel from both views = one event; **visa confirmation only changes the due milestone**).

## P6 — Finance, agreements, payroll  (size XL) ∥ with P5 after G3
- `packages/money` (decimal-safe, per-currency scale, FX snapshot) with property tests.
- Price books (job → dest/dept/prof → partner default), previews, free vs unset, override reasons, **agreement snapshots + amendments**, legal-fee guard.
- Transactions (idempotent), milestones triggered by stage events (**due, never paid**), receipts (confirmed only), invoices, refunds, credit balances, expenses, bank/cash reconciliation, double-entry ledger with deferred balance trigger.
- Agreements: templates (AR/EN/SQ), placeholders, A4 PDF, version/amendment, signed-copy upload (immutable); **Albania I-Form renderer** (mapped preview now; final fidelity needs the official template file — see D-23).
- Payroll: staff contracts, salary payments, **staff advances ≠ candidate advances**, commissions (basis/trigger, no double pay), attendance (5-min idle lock, breaks 10/15/30/60, overdue-break notice once, cross-tab dedupe).
- Reports: per currency, no silent sums, customer/supplier balances, margin vs cash, agency statements, internal profitability (restricted).

**Exit gate G6:** scenario **A7** (regression: €2,500/€1,500/€1,000/€500 ⇒ €1,500 rec., €1,000 pay., €1,000 margin, €500 cash; partial/multiple, free/unset, refund, duplicate submit, **TND 3-dec**, mixed currencies not summed, old agreements unchanged after default change, simultaneous retry ⇒ one posting) + printed AR/EN documents verified; independent finance review of the ledger design.

## P7 — Integrations  (size L; **each adapter independently blockable**)
Mail (IMAP/SMTP or provider API), internal chat, WhatsApp Business (Cloud API), Telegram intake, Meta (FB/IG messages), Google Drive (OAuth, changes feed, versions, lost-access), Google Calendar (optional), Company outreach (rate-limited, dedupe, suppression), import/export engine (CSV/XLSX mapping, dry-run, row errors, idempotent retry; synthetic fixtures), webhook framework (signatures, replay protection).
**Rule:** "sent" only from provider confirmation; no live external send without owner authorisation; integration screen shows *Connected / Not configured / Blocked-by (exact dependency)*.
**Exit gate G7:** each adapter has a contract test + a fake provider; real-provider tests only where credentials exist; blocked ones documented with the exact owner action.

## P8 — AI, OCR & MCP  (size L)
Provider abstraction (OpenAI/Anthropic server-side), OCR adapter (local baseline), document classifier, passport/birth-certificate/CV extractors with **per-field evidence**, async-never-overwrite locks, renewal-to-same-file, wrong-person hold; deterministic alert rules (expiry 7/6/3/1 months, missing docs, stalled files, overdue payments, duplicate payments, inconsistent balances, missing price) with dedupe; agents with tool allow-lists, approvals, budgets, kill switch; **remote MCP** per-user OAuth, `create_draft`, `upload_link`, owner connections screen + tests for ChatGPT and Claude separately; job-search/CV-match with review-before-outreach.
**Exit gate G8:** scenario **A9** + prompt-injection corpus + AI-scope tests; Arabic/French/English extraction accuracy measured on synthetic documents (report numbers, no claim without measurement).

## P9 — Hardening, DR & launch  (size L)
Load tests (k6) against NFR targets; defensive security review closure; backup (WAL + base + MinIO sync) and **restore drill into isolated stack** (A8), restart/chaos (kill api/worker mid-job), blue/green rehearsal on staging, runbooks (release, rollback, restore, incident), owner onboarding invitation + secure setup flow, training material, requirements-to-test matrix final, Arabic summary for Mohamed; production on the **owner-approved target** with clean DB. Historical import (if ever approved) = separate, validated workflow (archive read-only, reconcile counts/checksums/balances).
**Exit gate G9 (launch readiness):** every requirement labelled **verified / implemented-but-unverified / blocked**; restore drill passed within RTO; all P0/P1 findings closed; owner go/no-go signed.

---

## Cross-cutting work-streams (continuous)
| Stream | Practice |
|---|---|
| Quality | TDD for money, workflow, authz; tests named by requirement ID; no feature "done" without its acceptance test |
| Security | Phase-gate defensive review (`05` §9) |
| Docs | ADR per significant decision; `11` updated each PR |
| Migrations | expand/contract; every migration reversible or has a documented restore path |
| Design | Storybook per state; visual regression LTR/RTL |
| Performance | `EXPLAIN` reviewed for every list/count; budgets in CI |
| Data | synthetic fixtures only (Arabic/French/English documents generated) |

## Definition of Done (every story)
Requirement ID referenced · server-side authz + field mask · audit event where sensitive · idempotent writes · empty/loading/error states (AR+EN, RTL checked) · unit + integration + (if user-facing) e2e · migration reviewed · no PII in logs · `11_IMPLEMENTATION_STATUS.md` row updated with evidence link.

## Top project risks
| Risk | Impact | Mitigation |
|---|---|---|
| Scope breadth (≈30 modules) | Never reaches a working core | Vertical slice first (P2); strict gates; park P7/P8 behind adapters |
| Single 8 GB VPS cannot run prod + ClamAV + FFmpeg + monitoring | Instability, OOM | Size to KVM 4+ or split hosts (D-04); worker concurrency caps |
| Legal/fee/retention rules unknown | Non-compliant launch | Legal review gate; feature-flagged country rules; no production fee rules without sign-off |
| External credentials unavailable | Integrations stall | Adapters + fakes; "blocked" labels; independent modules continue |
| Video anonymisation hard | Employer de-anonymisation | Exclude-unless-sanitised default; human review; consent log; honest UX copy |
| Template fidelity (I-Form) | Rejected forms | Obtain the official file early; mapped preview until then |
| Single-host DR | Data loss | Offsite encrypted backups + restore drills before launch |
