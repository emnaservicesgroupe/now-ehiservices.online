# Test results

Run date: 2026-12-12. Local run only; nothing was deployed and no production system was contacted.

## Environment
| Item | Value |
|---|---|
| OS | Linux (cloud sandbox), no Docker daemon |
| Node / pnpm | v22.23.5 / 10.28.0 |
| Database | PostgreSQL 16.15, local, 127.0.0.1:54329, one database per test file (`gb_test*` only) |
| Browser | Chromium via Playwright (+ axe accessibility), desktop and phone viewports, English and Arabic (RTL) |
| Local OCR | Tesseract 5.3.4 with Arabic and English data, Poppler `pdftoppm` (installed in the sandbox; the OCR tests and browser steps used the real engine) |
| Not run | macOS Chrome, load/performance tests, external penetration test, real ClamAV, real R2/S3, real mail/WhatsApp |

## Summary
| Suite | Files | Tests / checks | Passed | Failed | Skipped |
|---|---|---|---|---|---|
| Unit + API + database (`pnpm vitest run`) | 51 | 550 | 550 | 0 | 0 |
| Browser (`pnpm e2e`) | 1 | 282 checks | 282 | 0 | 0 |
| Type check (`pnpm typecheck`, strict) | all packages | — | clean | — | — |
| Dependency audit (`pnpm audit --prod`) | — | — | no known vulnerabilities | — | — |

## Unit, API and database tests, per file
| File | Tests |
|---|---|
| apps/api/src/agencies.test.ts | 6 |
| apps/api/src/agency-deals.test.ts | 3 |
| apps/api/src/agent.test.ts | 13 |
| apps/api/src/api.test.ts | 49 |
| apps/api/src/assignments.test.ts | 4 |
| apps/api/src/assistant.test.ts | 11 |
| apps/api/src/calendar.test.ts | 5 |
| apps/api/src/candidate-details.test.ts | 13 |
| apps/api/src/candidate-consent.test.ts | 8 |
| apps/api/src/candidate-documents.test.ts | 15 |
| apps/api/src/candidate-shares-safety.test.ts | 9 |
| apps/api/src/candidate-shares.test.ts | 5 |
| apps/api/src/chat.test.ts | 8 |
| apps/api/src/company.test.ts | 13 |
| apps/api/src/dashboard.test.ts | 4 |
| apps/api/src/document-services.test.ts | 13 |
| apps/api/src/duplicates.test.ts | 8 |
| apps/api/src/employer-requests.test.ts | 6 |
| apps/api/src/export-candidates.test.ts | 9 |
| apps/api/src/export-file.test.ts | 8 |
| apps/api/src/finance.test.ts | 8 |
| apps/api/src/forms.test.ts | 30 |
| apps/api/src/inside-albania.test.ts | 7 |
| apps/api/src/intake-ocr.test.ts | 8 (real Tesseract; skipped where it is not installed) |
| apps/api/src/intake.test.ts | 9 |
| apps/api/src/interviews.test.ts | 5 |
| apps/api/src/jobs.test.ts | 13 |
| apps/api/src/ledger.test.ts | 8 |
| apps/api/src/logos.test.ts | 3 |
| apps/api/src/mcp-server.test.ts | 9 |
| apps/api/src/payroll.test.ts | 17 |
| apps/api/src/portal.test.ts | 9 |
| apps/api/src/prices.test.ts | 6 |
| apps/api/src/recruiters.test.ts | 4 |
| apps/api/src/recruitment.test.ts | 22 |
| apps/api/src/required-documents.test.ts | 4 |
| apps/api/src/services.test.ts | 7 |
| apps/api/src/spending.test.ts | 5 |
| apps/api/src/team.test.ts | 4 |
| apps/api/src/tracking.test.ts | 2 |
| apps/api/src/website-applications.test.ts | 17 |
| packages/database/src/rls.test.ts | 22 |
| packages/money/src/money.test.ts | 21 |
| packages/normalize/src/normalize.test.ts | 6 |
| packages/permissions/src/permissions.test.ts | 27 |
| packages/workflows/src/application.test.ts | 7 |
| packages/workflows/src/mrz.test.ts | 14 |
| tests/unit/assistant.test.ts | 20 |
| tests/unit/clocks.test.ts | 8 |
| tests/unit/countries.test.ts | 2 |
| tests/unit/date-input.test.ts | 16 |
| **Total** | **48 files** | **503** | | | |

## How the tests were made trustworthy
- Security and business-rule tests were **mutation-checked**: the rule was broken on purpose, the matching test had to fail, then the rule was restored. A test that survived a break was treated as hollow and replaced by a stronger one (see `SECURITY_FINDINGS_AR.md`, S-04, S-08, S-09).
- Database tests run against a real PostgreSQL with row-level security, as the same restricted roles the application uses.
- Test data is synthetic. The passport zones in tests are built with the published check-digit rule or come from the ICAO Doc 9303 specimen (a fictional person).

## Known gaps in testing
- The browser suite ran on Linux Chromium, not on macOS Chrome.
- No load, soak or failover test; no backup-restore drill on a real host.
- ClamAV and R2 are exercised through stand-ins that follow their documented protocols, not the real services.
- Local product commands were run here (`local:reset`, `local:setup`, `local:demo`, `local:start`, `local:status`, `local:stop`; API, CRM and website answered 200 in both languages), but `local:db` itself (it starts a private PostgreSQL) was not exercised: this sandbox runs as root, which PostgreSQL's initdb refuses, so an existing local PostgreSQL was used through `LOCAL_ADMIN_URL`. On the owner's own computer `local:db` runs as a normal user.
- The Docker images have never been built in this environment (no daemon); the application bundles were built and run natively.
- A real mail sender, the WhatsApp Business API, an OCR engine and an AI provider are untested, because none is connected.

- Phase G: nine deliberate breakages of the payroll migration (owner gate, the one-live-commission index, the over-repayment check, the advance row lock, the statement and report filters, the visibility policy, cancelling a paid commission, the fixed-currency check) and nine of the company/template code (owner gate, official-needs-a-note, version immutability, DRAFT line, official flag on download, public leak of the tax number, stale-save check, test-fill check, macro check) were each caught by a failing test. The advance row-lock breakage first **survived** an ordinary race test (the two requests do not reliably overlap), so a deterministic lock test was added and now catches it. One tenth breakage (the API-level owner check on saving company details) is an equivalent mutant: the database refuses non-owners by itself, so behaviour does not change; both guards stay.
- One browser check (passport reader, "after filling, the birth date reads as the same") failed once on a slower CI machine because it read the row before the page had updated. The check is as strict as before; it now waits for the row to read "Same" and for the Fill button to go.

## Reproduce
```bash
pnpm install
TEST_DATABASE_URL=postgres://<local user>@127.0.0.1:<port>/gb_test_local pnpm vitest run
pnpm typecheck
pnpm audit --prod
pnpm build:apps && TEST_DATABASE_URL=… pnpm e2e
```
