# 11 — Requirements-to-Test Matrix & Implementation Status

**Status: Phase 0 complete; Phase 1 begun.** Delivered and tested so far: `packages/money` and `packages/permissions` (42 unit/property tests), and `packages/database` (migration runner + foundation migration with row-level security; 22 integration tests on real PostgreSQL). Strict typecheck clean. No API or UI yet, so no feature is **verified** end-to-end; rows below say exactly what exists.
Labels allowed per feature (S1 §12): **verified** · **implemented but unverified** · **blocked** (exact dependency). Lifecycle: Not Started → In Progress → Implemented → Tested → Verified → Ready for Production.
`Src` = source (S1 master prompt §, S2 Arabic doc §, S3 workflow add-on, S4 finance add-on, S5 V3 spec §, F form). Gate = phase exit gate in `07`.

## Foundation & security
| ID | Requirement | Src | Phase | Acceptance test | Status |
|---|---|---|---|---|---|
| FND-01 | Clean-checkout bootstrap (fresh DB + synthetic seed) | S1§12 | P1 | CI `bootstrap` job | **In Progress** — migrations + checksummed runner (`pnpm db:migrate`) done and tested; synthetic seed, Docker dev stack, app scaffolds pending |
| FND-02 | Docker dev/prod stacks, health checks, non-root | S1§3 | P1 | compose smoke | **Implemented; partly verified** — Dockerfiles + Traefik/Compose written; **static Compose security properties asserted** (`pnpm verify:compose`: only Traefik exposed, DB internal-only, caps dropped, read-only FS, socket via read-only filter proxy, credentials as files, startup order); the built API/migrator bundles and Next standalone servers **run natively in production mode** (`pnpm verify:bundle`). **Images not built and the stack not started: no Docker daemon in the authoring sandbox** → first `up --build` is a deploy-day check. No backup/PgBouncer/Redis/worker yet |
| FND-03 | CI: lint, types, tests, SCA, secret scan | S1§3 | P1 | pipeline green | **In Progress** — CI runs typecheck, 190 tests on Postgres 17, dependency audit, both Next builds, bundle verification, Compose validation and the 90-check browser suite. Lint and secret scanning: not yet |
| FND-04 | One-time first-owner provisioning | S1§3 | P1 | bundle check | **Implemented + tested** (`provision-owner`): passphrase from a file, ≥ 12 chars, MFA forced, Argon2 hash only, refuses a second run. Password change/reset: not started |
| UI-01 | Design system (tokens, status chips with measured contrast, RTL-safe components) | S1§19 | P1 | axe in browser suite | **Implemented + tested** (`packages/ui`; axe finds no serious/critical violations on every page in EN and AR) — found and fixed a real focusable-hidden-drawer defect. Storybook/visual-regression: not started. Self-hosted Inter/IBM Plex Arabic fonts: not yet (system font stack) |
| CRM-01 | Staff CRM shell: login, forced MFA, permission-aware navigation, dashboard (real counts), candidates (list/filters/create/edit with conflict handling), employers + applications, website inbox; AR/EN, mobile | S1§7 | P2 | 77-check browser suite | **Implemented + tested in a real browser** against the real API + PostgreSQL, incl. staff isolation, double-click safety, edit-conflict, session restore, no token in web storage, application colours/reasons/history, Arabic RTL. Only 4 modules exist (candidates, employers, website inbox, security); every other sidebar group of S1§7 is intentionally not shown until it works |
| IAM-01 | Argon2id, invitations, OTP (expiry/reuse/limit/resend) | S1§3,S2§23-17 | P1 | T-AUTH-04 | **In Progress** — Argon2id hashing, generic-error login (no account enumeration), lockout: **implemented + tested** (API suite, real Postgres). Lockout is per (account, client IP) after 5 failures, so knowing a colleague's e-mail cannot lock them out from their own device; an account-wide lock after 50 failures from any mix of addresses is the backstop against distributed guessing (`ACCOUNT_MAX_FAILED_ATTEMPTS`). Login/refresh/public-form rate limits are counted in PostgreSQL (hashed keys), so all API replicas share one limit. Invitations and email OTP: not started (need the mail provider, D-xx) |
| IAM-02 | Admin MFA (TOTP/WebAuthn) + step-up | S1§3 | P1 | T-AUTH-01 | **In Progress** — TOTP (RFC 6238 vectors verified), encrypted-at-rest secret, single-use time-steps (replay refused), enforcement for `mfa_required` users (blocked from every business route until enrolled): **implemented + tested**. WebAuthn, step-up for sensitive actions, recovery codes, disabling MFA: not started |
| IAM-03 | Rotating refresh, reuse detection, revocable sessions | S1§3,S5§3 | P1 | T-AUTH-02 | **Implemented + tested** — opaque 256-bit token stored only as SHA-256, HttpOnly/Secure/SameSite=Strict cookie scoped to `/api/v1/auth`, atomic one-time rotation, 10 s concurrent-tab grace, reuse after grace burns the whole family (mutation-checked), logout and admin revoke take effect on already-issued access tokens immediately. Device/session list UI: not started |
| IAM-04 | JWT EdDSA short-lived, iss/aud/exp/sig, immediate privileged revoke | S1§3 | P1 | T-AUTH-03 | **Implemented + tested** — Ed25519, 10 min, iss/aud/exp/signature enforced (forged-key and expired tokens rejected), every request re-checks session + `token_version` in the DB so revocation is instant. Key rotation (`kid`) and production key custody: not started |
| IAM-05 | Registration → OTP → **owner approval** for agency/employer portals | S1§3 | P2 | A1/A3 | Not Started |
| AZ-01 | Deny-by-default RBAC with action/record/dept/branch/field scope | S1§3 | P1 | T-RBAC-01..06 | **Policy engine implemented + unit-tested** (`packages/permissions`, 21 tests); SQL scope predicates, RLS and API guards not started |
| AZ-02 | Scope predicate in list/search/count/export/nested/storage/chat/AI | S1§3 | P1–P3 | A3 | Not Started |
| AZ-03 | RLS defence-in-depth, app role non-bypass | S5§33 | P1 | RLS suite | **Implemented + integration-tested on real Postgres 16** (22 tests: isolation, fail-closed, disabled/expired/revoked, shared, delegation live-validation, insert-forgery, no DELETE, SQL≡TS parity; mutation-checked). CI uses Postgres 17 — first CI run pending. Policy covers `candidates` only; other tables follow the same pattern as modules land. Known perf TODO: per-row SECURITY DEFINER call → precompute actor scope set before list endpoints ship |
| AZ-04 | Delegation ⊆ delegator, revocation, ownership history | S1§3 | P1 | T-RBAC-05 | **Delegation + live re-validation implemented + unit-tested**; ownership history (DB) not started |
| AZ-05 | Owner-only: assignment, shared views, final reservation, pricing, protected disclosure | S1§3 | P2–P6 | T-RBAC-06 | **Reservation/disclosure/permission-manage owner-only rule implemented + tested** (non-delegable); rest not started |
| AZ-06 | Per-user workspace + explicit Shared workspace | user, S5§19 | P3 | A3 | Not Started |
| AUD-01 | Append-only audit; no secrets/PII in logs | S1§3 | P1 | log redaction test | **Append-only table implemented + tested** (UPDATE/DELETE/TRUNCATE blocked even for owner role; app role insert-only). Hash chain, audit writer service, log redaction: not started |
| SEC-01 | Upload validation + malware scan + versions + signed short URLs | S1§6 | P1 | EICAR, IDOR tests | Not Started |
| SEC-02 | Defensive review programme + findings register | S1§11 | P1–P9 | `05` §9 | Not Started |

## Public website & intake
| ID | Requirement | Src | Phase | Acceptance test | Status |
|---|---|---|---|---|---|
| WEB-01 | Mobile-first AR-RTL/EN site, SEO, sitemap, OG, slug redirects, noindex for private | S1§4 | P2/P4 | Lighthouse + header test | **In Progress** — static bilingual site (home, services, employers, agencies, about, privacy, contact), hreflang, sitemap, robots (indexing OFF unless `ALLOW_INDEXING=true` + `SITE_URL`), CSP/HSTS headers; accessibility + RTL + mobile-overflow checked in the browser suite; no invented statistics/testimonials (asserted). **Copy is a draft for owner approval** (docs/10 D-34); no jobs page (no jobs exist yet); Lighthouse budget not measured |
| WEB-07 | Website contact form → CRM inbox with recorded consent | S1§4 | P2 | browser + API suite | **Implemented + tested** — anonymous write only through a `SECURITY DEFINER` function, consent version+time stored, honeypot, per-IP rate limit, 24h de-duplication, CSRF/origin check, submitted evidence immutable at column level, staff triage under RLS (permission `inquiry:view/update`). Email OTP verification not built → leads are labelled "email not verified" |
| WEB-02 | Searchable jobs; only published & eligible; paused/expired close apply | S1§4 | P2 | A1 | **Implemented + tested** — `/en|ar/jobs` (search by title/city, country filter, 20 per page) and `/jobs/[id]`, read only through `gb.public_job_rows()` / `gb.public_job_countries()` (migration 0009, SECURITY DEFINER): published, not archived, deadline not passed, employer active. The employer's name is never exposed; the salary only when staff tick "show salary" (off by default). Paused/filled/expired jobs vanish and their page answers 404. "Apply" opens the contact form with the job prefilled. **Not yet:** JobPosting structured data, direct application with documents |
| JOB-00 | Job orders per employer (CRM) | docs/03 §2.4 | P2 | API suite + browser suite | **Implemented + tested** — `jobs` (migration 0009) under FORCE RLS: visible with `job:view` **and** sight of the employer; title EN/AR, ISO country, city, positions, salary range + currency (min ≤ max, amount needs a currency), gross/net, hours, accommodation, meals, inside/outside-Albania eligibility, deadline, publication status draft/open/paused/filled/expired (first publication stamped by the database), archive not delete. An employer application may link to an open job of the same employer (position defaults to the job title; closed jobs refused by the database). CRM: Jobs page (list, search, status filter, create/edit inline, EN/AR) and an optional job picker when submitting a candidate |
| WEB-03 | Phone-friendly application (progress, resume, uploads, OTP, file no.) | S1§4 | P2 | A1 | Not Started |
| WEB-04 | Employer enquiry + agency/employer registration | S1§4 | P4 | A1/A3 | Not Started |
| WEB-05 | **Tourist-visa seven-item checklist on the verified route only** | S1§4 | P4 | content test + D-17 | **Blocked** (D-17) |
| WEB-06 | Privacy-aware funnel analytics (no PII) | S1§5 | P4 | payload inspection test | Not Started |
| INT-01 | One intake service (manual/web/agency/Telegram/AI); idempotent; quarantine | S1§6 | P2–P3 | A2 | Not Started |
| INT-02 | Add Candidate + inline **AI Chat · Upload documents**, shared form state, no 2nd wizard | S1§6 | P3/P8 | A2 | Not Started |
| INT-03 | One Submit; card opens before OCR; per-file states/retry | S1§6 | P3 | A2 | Not Started |
| INT-04 | Passport renewal → same file no., old version kept, wrong-person hold | S1§6 | P3/P8 | A2 | Not Started |
| INT-05 | Resolve agency/employer by authorised ID; no silent creation | S1§6 | P3 | A2 | Not Started |
| INT-06 | Inside-Albania routing to configured account else owner queue; approve once | S1§5 | P2 | T-ROUTE-01 | Not Started |
| DUP-01 | Duplicate engine; masked cross-staff message; reversible merge | S2§4,S5§12 | P2–P3 | A2/A10 | **Implemented** — detection, review queue and reversible merge implemented + tested. Migration 0011: triggers on candidates, contacts and passports run `gb.scan_duplicates` on every write (passport country+number hash, personal phone/WhatsApp/e-mail, full name + date of birth; never a name alone or an agency's official contact), one `duplicate_reviews` row per pair, signals accumulate. Staff see matches they can already see plus only the fixed BR-02 message for the rest (no id, name, owner or count). Reviewers (`duplicate:review`, owner by default) get the CRM queue with both sides, decide same person / not the same person (versioned, audited); a dismissed pair reopens only on a new kind of signal. Migration 0012: people holding `duplicate:merge` (owner by default) merge a "same person" pair by choosing the file to keep; the other is archived with `merged_into` pointing at it and nothing is moved (BR-06). Refused while the file to merge away has applications in progress, or would form a chain. Undo restores it; history stays in `candidate_merges`; the decision is locked while merged. `duplicates.test.ts` + browser suite §11–12. |

## Candidates, cases, workflow, visa
| ID | Requirement | Src | Phase | Acceptance test | Status |
|---|---|---|---|---|---|
| CAN-01 | One identity/file no., aliases, many service cases | S1§5 | P2 | A1/A2 | **In Progress** — API: create (race-safe sequential file no. `GB-YYYY-NNNNNN`, creator/owner/assignee taken from the session, mass-assignment rejected, `Idempotency-Key` required and concurrency-tested), get, patch with optimistic locking (409 + current version), audit record per write: **implemented + tested**. Aliases, service cases, passport/personal fields: not started |
| CAN-02 | Table+card, configurable cols, saved views, filters, counts, pagination, export | S1§5 | P2–P3 | A11 | **In Progress** — API list: keyset pagination (no duplicates/gaps), sex + employer-status + nationality + destination + profession-words + passport (expired / within 7 months / no date) filters that combine (passport dates judged on the Tirana calendar day), name/file-no search with LIKE wildcards escaped, exact scope-respecting `total`, latest photo id: **implemented + tested**. UI: **Card view (default) and Table view with a switch** (remembered per device, phones always get cards), whole card opens the candidate, photo/initials, uppercase name, file no., destination, profession · nationality, employer-status chip, passport-expired / expires-soon chip, filter row with exact count and Clear filters: **tested in a real browser** (EN + AR RTL, accessibility). Profession is free text and nationality a short fixed list until the managed reference lists exist (docs/10). Not yet: configurable columns, saved views, recruitment/visa-status filters (those workflows do not exist yet), passport NUMBER (needs field-level protection first), export |
| CAN-03 | All/Male/Female with verified gender; Unknown under All | S1§5 | P2 | A11 | Not Started |
| CAN-04 | Thumbnails 44–48 px, preview, fallback, refresh after upload | S4§10 | P2 | photo e2e | **Implemented + tested** (storage aside) — private photo upload on the candidate card (JPEG/PNG decided from the bytes and really decoded, ≥100×100 px, ≤3 MB, versions kept, same picture twice = one version); a small 3:4 JPEG thumbnail (~10 KB, phone-sideways EXIF fixed, metadata stripped) is made once at upload and used by the table (44 px first column) and cards (64 px), loaded lazily and cached by photo id; initials when there is no photo; the list never downloads full-size photos (asserted in the browser). Not yet: click-to-enlarge preview, malware scan, S3/MinIO storage (photos live in PostgreSQL, 3 MB cap), the I-Form still embeds the original (EXIF rotation not applied there) |
| CAN-05 | Family (4 parent fields, spouse, children), visa history, Albania entries | S1§6,F | P3 | A2 | **In Progress** — the 4 parent fields are on the candidate (0006); `family_members` (migration 0010) records spouse, children, siblings and other relatives (dependent flag, names-as-printed flag, no future birth dates, archive not delete) under FORCE RLS that follows the candidate. Contacts (phone/WhatsApp/e-mail, international form enforced in SQL, one primary per kind, duplicate signal across candidates) and passports (number AES-256-GCM encrypted with a key outside the DB, HMAC duplicate index = one live current passport per number+country, masked by default, full number only with `candidate:view_identity` and audited, check/reject with `candidate:verify`, the current passport's expiry copied to the candidate) in `candidate-details.test.ts` + browser suite §10. Visa history and Albania entries: Not Started |
| CAN-06 | Attribution distinct: creator / channel / commercial source / agency owner / assignee | S1§5 | P2 | data test | Not Started |
| FRM-01 | Albania I-Form: download from the candidate card for Albania-destination candidates (inside Albania or abroad), filled with name, father, mother, age and photo | S1§7,F | P2 | I-Form tests | **Implemented + tested** — fills the company's own Word template (rows found by their printed label; refuses a changed template instead of writing in the wrong box), values escaped, photo fitted without distortion, missing data listed and left blank (never invented), Albania-only (422 otherwise), needs `candidate:export`, hidden candidates stay 404, every download audited; opened and rendered in LibreOffice for a visual check; downloaded and byte-checked in the browser suite. Not filled (no data yet): CV, diplomas, passport copy, contact details, children, visas, spouse. Open: D-23, D-39..D-41 |
| DASH-01 | Owner dashboard: every stat drills to the same authorised list; unique vs applications | S1§5 | P2→P9 | A11 | **In Progress** — candidates (unique people) and applications are counted separately, from real records under the viewer's own scope; each application card links to the filtered candidate list. Finance, visa, interview and arrival counters: not started |
| DASH-02 | Europe/Tirane default tz, Mon–Sun week, world clocks | S2§13 | P3 | tz test | Not Started |
| WF-01 | Data-driven workflow engine, central validated transitions, history | S3,S5§13 | P5 | A4 | **In Progress** — employer-application status machine only: one TypeScript definition (`packages/workflows`) mirrored in a PostgreSQL transition table enforced by a trigger (parity test fails the build on drift); append-only history with who/when/reason/role; owner-only correction that keeps the wrong entry; optimistic locking, lost-race → 409: **implemented + tested** (DB-bypass attempts included). Not yet: visa / service-case / payment machines, country-specific configurable workflows, admin-editable workflow builder |
| WF-02 | Five independent state machines | S5§13 | P5 | A4 | Not Started |
| WF-03 | Status colours/labels; overdue separate | S1§7,S3 | P2/P5 | visual + A4 | **In Progress** — application statuses use one colour map (green = applied/accepted, yellow = waiting, blue = interview, orange = documents/on hold, red = rejected/withdrawn/cancelled), always with a text label, AR+EN, checked in the browser. Visa/payment/recruitment-stage colours and overdue indicators: not started |
| APP-01 | Submit ≠ assign; duplicate prevention; persisted; shown everywhere | S1§7,S3 | P2/P5 | A1/A4 | **Implemented + tested** (regression for the reported "status not saved" bug): "Applied" exists only after an explicit submit; status forced to `applied` by the database; duplicate (candidate+employer+position, case/space-insensitive) refused; idempotent double-click; read straight from the database after reload; shown on the candidate page, the candidate table (+ filter) and dashboard counters. Employer-portal acceptance, notifications and accounting milestones are not built (no portals / finance yet) |
| APP-02 | Independent multi-employer apps; primary application | S3 | P5 | A4 | **Implemented + tested** — each application has its own status/history; one employer rejecting leaves the others untouched; at most one primary per candidate, only an accepted one, auto-cleared if it leaves "accepted". The candidate's main status following the primary application and "conflicting active visa procedures" are not built (no visa module yet) |
| APP-03 | Employer-specific procedures/uploads → review queue | S1§7 | P5 | A5 | Not Started |
| VISA-01 | Visa procedure; decision only by authorised confirmation | S3 | P5 | A6 | Not Started |
| VISA-02 | Versioned route checklists with source + verified date; country-specific | S1§7,S2§7 | P5 | route tests | Not Started |
| CAL-01 | One event edited from card & calendar; deduped reminders | S1§7 | P2/P5 | A6 | Not Started |
| ARCH-01 | Read-only Migration archive (empty), transition review | S1§11 | P9 | A8 | Not Started |

## Partners, selection, reservation
| ID | Requirement | Src | Phase | Acceptance test | Status |
|---|---|---|---|---|---|
| ORG-01 | Agency tree, delegated scopes, no sibling, no cycles, creator-assigned | S1§3,S2§4 | P3 | T-RBAC-02/03 | **Access + cycle rules implemented + unit-tested** (pure functions); closure table/DB triggers, creator-assignment not started |
| ORG-02 | Agency official contacts locked; recipient override audited | S1§9,S2§8 | P3/P7 | T-COMM-01, A10 | Not Started |
| EMP-01 | Worker requests (orders, profession lines, counters) → openings; Offer Desk lifecycle | S1§7 | P2–P3 | A4 | Not Started |
| SEL-01 | Guest link: verified contact, job+line, expiry, revoke, delivery states | S1§8 | P2 | A5 | Not Started |
| SEL-02 | Video-only, opaque ref; no PII in names/captions/metadata/responses | S1§8 | P2–P3 | A5 | Not Started |
| SEL-03 | Selected ⇒ request; **owner-only atomic approval**; no overbooking; retries reuse | S1§8 | P2 | A5 | Not Started |
| SEL-04 | Disclosure = separate owner-approved grant; consent; expiry | S1§8 | P3 | A5 | Not Started |
| VID-01 | Resumable upload, processing states, diagnostic "why not visible", sanitised copy | S2§6 | P3 | A5/A2 | Not Started |

## Finance & documents
| ID | Requirement | Src | Phase | Acceptance test | Status |
|---|---|---|---|---|---|
| FIN-01 | Money in minor units; per-currency scale (TND 3); FX snapshot | S1§10 | P6 | property tests | **Implemented + unit/property-tested** (`packages/money`, 21 tests); not yet wired to DB/ledger |
| FIN-02 | Four independent price components; free ≠ unset | S1§10 | P6 | A7 | Not Started |
| FIN-03 | Rate resolution order; overrides with reason; snapshots/amendments | S1§10 | P6 | A7 | Not Started |
| FIN-04 | Idempotent transactions; confirmed immutable; reversals/refunds/credits | S1§10 | P2/P6 | A7 | Not Started |
| FIN-05 | Milestone makes instalment **due**, never paid; notify accountant once | S3§12 | P6 | A6/A7 | Not Started |
| FIN-06 | Receipt only for confirmed money, sequential numbers | S1§10 | P2/P6 | A7 | Not Started |
| FIN-07 | Double-entry ledger, reconciliation, per-currency reports | S2§10 | P6 | A7 | Not Started |
| FIN-08 | Expected margin vs contracted vs cash (regression example) | S1§10 | P6 | A7 | **Calculation implemented + tested** (`summarizeDeal`: €2,500/1,500/1,000/500 ⇒ 1,500/1,000/1,000/500; free employer; TND; overpayment credit); persistence/UI not started |
| FIN-09 | Legal-fee guard per country/programme | S2§7 | P6 | A7 #10 | Not Started (needs D-22) |
| AGR-01 | Agreement templates/versions, A4 PDF AR/EN/SQ, signed copies immutable | S1§10 | P6 | A7 | **Blocked** (D-20 texts) |
| FORM-01 | Albania I-Form from official template, verified fields only | S1§10,F | P6 | A7 | **Blocked** (D-23 file) |
| PAY-01 | Payroll, staff advances ≠ candidate advances, commissions once | S1§10 | P6 | payroll tests | Not Started |
| ATT-01 | Attendance: idle lock, breaks, tab dedupe | S1§10 | P6 | attendance tests | Not Started |
| DOC-01 | Document types incl. reserved ICAN; versions; checklist per route | S2§6 | P3 | A2 | Not Started (D-16) |

## Integrations & AI
| ID | Requirement | Src | Phase | Acceptance test | Status |
|---|---|---|---|---|---|
| COM-01 | Mail adapter; recipient policy; "sent" only on confirmation | S1§9 | P7 | T-COMM | **Blocked** (D-27) |
| COM-02 | WhatsApp Business | S1§9 | P7 | contract test | **Blocked** (D-28) |
| COM-03 | Telegram intake | S1§9 | P7 | contract test | **Blocked** (D-29) |
| COM-04 | Meta (FB/IG) inbox | S1§9 | P7 | contract test | **Blocked** (D-31) |
| COM-05 | Internal chat (scoped, attachments scanned) | S2§16 | P7 | A3 | Not Started |
| DRV-01 | Google Drive sync, versions, lost-access reporting | S2§17 | P7 | T-INT-DRIVE | **Blocked** (D-30) |
| CAL-02 | Google Calendar optional sync | S1§7 | P7 | adapter test | **Blocked** (D-30) |
| IMP-01 | CSV/XLSX import w/ mapping, dry-run, row errors, idempotent | S1§11 | P7 | A8 | Not Started |
| EXP-01 | Exports: selected / all-pages / scope; expiry; formula guard | S1§11 | P3 | T-SEC-12 | Not Started |
| AI-01 | OCR/extraction with evidence; async never overwrites | S1§6 | P8 | A2 | Not Started (D-25) |
| AI-02 | Provider config server-side; agents allow-listed; approvals; kill switch | S1§9 | P8 | T-AI | Not Started |
| AI-03 | Remote MCP per-user OAuth; draft + upload-link fallback; owner screen | S1§9 | P8 | A9 | **Blocked** (D-33) |
| ALR-01 | Deterministic alerts, deduped (passport 7/6/3/1 mo, stalled, overdue) | S2§18 | P8 | T-ALERT-01 | Not Started |
| JOB-01 | Job search/CV matching with explanation; review before outreach | S2§15 | P8 | A9 | Not Started |
| OUT-01 | Company outreach: rate limits, dedupe, no unsolicited send | S5§30 | P7 | outreach tests | Not Started |

## Quality, ops, delivery
| ID | Requirement | Src | Phase | Acceptance test | Status |
|---|---|---|---|---|---|
| OPS-01 | Backups (PITR + objects), offsite encrypted, **restore drill** | S1§12,S2§6 | P9 | A8 | Not Started (D-06) |
| OPS-02 | Release/rollback runbooks; zero-downtime deploy | S1§12 | P9 | staging rehearsal | Not Started |
| OPS-03 | Monitoring/alerts/health; platform-status screen | S5§36 | P1/P9 | probes | Not Started |
| PERF-01 | NFR targets validated by load test | S5§36 | P9 | k6 | Not Started |
| A11Y-01 | WCAG 2.2 AA, RTL parity | S1§3 | all | axe + manual | Not Started |
| DOC-02 | Owner handover: Arabic summary + English technical record + onboarding flow | S1§12 | P9 | review | **In Progress** (`docs/SUMMARY_AR.md`) |
| PLAN-01 | Phase 0 analysis & plans (this folder) | user | P0 | owner review | **Implemented — awaiting owner review** |
