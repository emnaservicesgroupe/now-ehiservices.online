# 08 — Testing Strategy & Acceptance Matrix

Principle: **a feature is not done until its acceptance test passes from a clean checkout on synthetic data.** Every test names the requirement ID(s) it proves; results land in `11_IMPLEMENTATION_STATUS.md` with an evidence link. Production candidate data is never used.

## 1. Pyramid & tooling

| Layer | Tool | Scope | Gate |
|---|---|---|---|
| Unit | Vitest | `money`, workflow guards, policy `can()`, normalisers (phone/name/date), extractors' parsers | every PR |
| Property | fast-check | money arithmetic (any scale), count == list == export, idempotency, ledger balance | every PR |
| Integration | Vitest + Testcontainers (real Postgres/Redis/MinIO) | repositories, RLS as app role, transactions, outbox → worker, concurrency | every PR |
| API contract | Supertest + OpenAPI diff | auth, DTO allow-lists, field masks, error shape | every PR |
| Authorization matrix | generated from route table × roles × scopes | allow/deny across list, direct URL, search, count, export, file, chat, AI | every PR (fast subset) / nightly (full) |
| E2E | Playwright (chromium, webkit, mobile emu) AR + EN | scenarios A1–A9 below | main + nightly |
| Visual | Playwright screenshots 360/768/1280/1920, LTR+RTL | design regressions | every PR on UI |
| A11y | axe-core in e2e + manual screen-reader checklist | WCAG 2.2 AA | every PR |
| Performance | k6 + `EXPLAIN` budgets | NFR table | nightly / pre-release |
| Security (defensive) | Semgrep, OSV, gitleaks, Trivy-scan, header checks, EICAR upload | `05` §9 | every PR / weekly |
| Resilience | kill api/worker/redis mid-job; restart; restore drill | idempotency, recovery | pre-release |

## 2. Acceptance scenarios (S1 §12 + additional checks)

Each scenario records: **expected result · role · route · persisted outcome · evidence** (screenshot + SQL assertion + request IDs).

| ID | Scenario | Proves |
|---|---|---|
| **A1** | Fresh staging DB → company + job → publish from CRM → visible publicly → apply on mobile → same file in CRM + private tracking → repeat submit ⇒ one person, one application → pause vacancy ⇒ public action closes, earlier application intact | BR-01/03/10, job projection |
| **A2** | Manual + AI intake incl. Arabic/French evidence, four parent fields, conflicting fields, originals, thumbnail, duplicate retry, later uploads; **card opens before OCR completes**; one Submit while OCR runs, no second save; edit-conflict preserved; passport **renewal** → same file no., old version kept; manual-only staff intake; safe per-file retry | BR-03/04/06 |
| **A3** | Scope matrix: owner, staff A/B, manager, finance, agency + branch, employer, candidate × UI/API/search/count/export/media | BR-02/40, RBAC |
| **A4** | Multi-line worker request → openings; submit to two employers; reject one independently; colours, audit, primary application, dashboard drill-down | BR-10..13 |
| **A5** | Guest link → video-only (no PII anywhere); *Selected* twice ⇒ one pending request, no reservation; competing owner approvals ⇒ one winner; release; expiry; revoke ⇒ playback stops; later disclosure needs separate grant | BR-20..22 |
| **A6** | Schedule/reschedule/cancel from card **and** calendar ⇒ one event, correct deduped reminders; **visa confirmation changes only the due milestone** | BR-14/33 |
| **A7** | Finance regression (§3) + printed AR/EN docs + Albania form vs supplied template | BR-30..36 |
| **A8** | Synthetic import fixtures; repeat import ⇒ no duplicates; restart services; **restore backup in isolation** (rows, checksums, balances, attachments); mobile/tablet/desktop/RTL/loading/error/empty | NFR, DR |
| **A9** | Each enabled integration; ChatGPT and Claude MCP separately; unavailable ones marked *blocked* while others proceed | BR-42, AI |
| **A10** | Agency contact-only submissions: several candidates share one agency contact; routing correct; **no false duplicate identities** | BR-02/41 |
| **A11** | Dashboard counters == database; All/Male/Female counts + filters + pagination + export consistent; Unknown stays under All | BR-05, §7 |

### Translating the Arabic document's 24 acceptance tests (S2 §23)

| S2 test | Mapped to |
|---|---|
| 1–3 isolation, agency creator link, sub-agency | A3, T-RBAC-01..03 |
| 4 mismatching agency e-mail rejected in UI/server/import/bulk | T-COMM-01 (BR-41) |
| 5 employer can't see name; price/margin stay hidden | A5, T-RBAC-04 |
| 6 video shows no name (text or audio) / not published if cannot sanitise | A5 + human review checklist |
| 7 approval for one employer doesn't open another; revoke blocks later access | A5 |
| 8 concurrent reservations ⇒ not two exclusive | A5 (k6/Vitest race) |
| 9 profile edit keeps files; new version keeps old | A2 |
| 10 duplicate import ⇒ no duplicate fees/candidates | A8 |
| 11 price change doesn't alter old agreement | A7 |
| 12 payment webhook replay ⇒ one posting + one receipt | T-FIN-05 |
| 13 refund updates balance/report/commission, keeps trace | T-FIN-06 |
| 14 per-currency totals = report detail; FX shown | T-FIN-07 |
| 15 deposit ≠ realised profit | A7 |
| 16 Inside-Albania link ⇒ assigned user; disabling keeps request | T-ROUTE-01 |
| 17 OTP expired/reused/limited/resend | T-AUTH-04 |
| 18 passport expiry from printed date; 7/6-month alerts don't repeat | T-ALERT-01 |
| 19 Drive update ⇒ version; lost access ⇒ error not deletion | T-INT-DRIVE |
| 20 10-candidate batch send ⇒ allowed content to approved address only | T-COMM-02 |
| 21 green marker records submission, doesn't close remaining steps | A4 |
| 22 AI refuses out-of-scope; ignores instructions inside documents | T-AI-01/02 |
| 23 Arabic print correct; signed contract frozen | A7 |
| 24 backup restore returns data+files+links+ledger | A8 |

## 3. Finance regression pack (must-pass fixtures)

1. Agency sale €2,500 · supplier cost €1,500 · incoming advance €1,000 · outgoing advance €500 ⇒ receivable **€1,500**, payable **€1,000**, expected margin **€1,000**, net cash **€500**; visa approval ⇒ net cash unchanged, instalment `due`.
2. EUR: agency sale €1,000 · recruiter €200 · employer €300 ⇒ margin **€500**; switch to *free* employer ⇒ employer cost **€0** (explicit), others unchanged.
3. S4 example: employer €1,500, advance €500, visa-stage €1,000 ⇒ on visa approval milestone `due` €1,000, **not paid**, accountant notified once.
4. Partial/multiple payments; overpayment ⇒ credit balance; refund ⇒ linked reversal; duplicate submit ⇒ one row; concurrent retry ⇒ one posting.
5. TND `1.234` exactness; sums per currency; mixed currencies never added without a recorded rate.
6. Free vs **Price Not Set**; website candidate with no price shows *Price Not Set*, never 0.
7. Default price change after approval ⇒ old agreements byte-identical; new cases get new default.
8. Agency-sourced candidate does not also create direct revenue; split configured ⇒ both counted once.
9. Journal always balances; attempt to edit confirmed transaction ⇒ DB error.
10. Canada TFW: attempt to charge worker recruitment fee ⇒ blocked by legal-fee rule (rule marked *requires legal sign-off* in production).

## 4. Concurrency & idempotency tests
Double-click Submit; same `Idempotency-Key` ×N; two owners approve same reservation; two staff transition same stage (optimistic lock 409 with diff); worker crash after side-effect but before ack (replay safe); webhook duplicate; import re-run; reminder scheduler overlap.

## 5. Data & fixtures
Synthetic generator (`packages/database/seed`) produces: users per role, agencies tree (3 levels + sibling + restricted), employers, jobs (inside/outside), candidates (AR/FR/EN names, multipart names), generated passport/birth-certificate **images and PDFs** (fake data, watermark "SYNTHETIC"), consent records, videos (short synthetic clips with spoken fake names to test sanitisation gate). Deterministic seed for reproducibility.

## 6. CI pipeline

`lint+typecheck → unit/property → integration (containers) → build images → authz matrix → e2e smoke (Playwright, AR+EN, mobile) → security gates (gitleaks, Semgrep, OSV, Trivy scan) → artifact + SBOM`. Nightly: full e2e, visual, k6 smoke, restore drill on staging. A red gate blocks merge; no skipped/quarantined tests to get green.

## 7. Reporting
`tests/REPORT.md` generated per run: requirement ID → test IDs → pass/fail → evidence path; surfaced in `11_IMPLEMENTATION_STATUS.md`. Labels used for every feature: **verified** (test passed on staging with evidence) · **implemented but unverified** · **blocked** (exact dependency named).
