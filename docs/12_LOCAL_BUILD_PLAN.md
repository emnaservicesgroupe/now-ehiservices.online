# 12 — Local build plan (from the owner's "Local Implementation Prompt", 2026-12-11)

**Status of this file:** a reconciliation, not a promise. It says which parts of the owner's local-implementation prompt this repository already covers, which it now covers, and what is next. Nothing here is deployed.

## Ground rules taken from the prompt (and kept)

- **Local only.** No hosting, DNS, mail, WhatsApp or server change, no live data. Hosting starts only when the owner, after testing, says so in plain words. (Nothing has ever been deployed from this repository; the Hostinger API has only been read.)
- Synthetic data only. No real passports or documents sent to any AI provider; external sends are mocked in tests.
- Money, dates and permissions are decided by code and the database, never by the screen or an AI.

## Which codebase

The prompt was written for a **different** codebase (`emna-gb-source`: Express 5 + Nunjucks, 151 migrations, 550 test files). That archive was **not delivered** to this session, so none of it was read or changed. This repository is a separate build (Fastify API, Next.js CRM and website, PostgreSQL with row-level security). The prompt's *requirements* are applied here; its *file-level instructions* are not (they cannot be checked without the archive). If the owner wants the old source worked on too, it needs to be provided and gets its own plan.

## Prompt phases against this repository

| Prompt phase | State here | Next local step |
|---|---|---|
| A — safe sharing with employers (cancel mid-send, withdrawn consent, hidden name/phone/e-mail everywhere) | **Done for links; two gaps found and fixed (0035).** Safety suite added. Not applicable yet: queued e-mail (no mail adapter). **Not built: consent withdrawal (D-45)** | Decide D-45; when a mail adapter exists, add the queued-message cases |
| B — AI candidate intake (OCR, review screen, no overwriting human text) | Not started (INT-01…05) | Intake service with a mock provider first; real providers only with owner consent per document type |
| C — public application form (draft, server-side completeness, passport as PDF, dynamic checklist per job and country) | **Slice C1 built** (WEB-03): draft → submit flow on the public site, server re-checks every required field and document, passport = PDF only, files land in the staff inbox. **Slice C2 built** (`0037`): *Approve and create candidate* now builds the candidate from the application (details, parents' names, destination by path, files as version 1 of each document, photo + thumbnail). Still open: the checklist is a fixed default per route, not the admin-managed one from 0030; no e-mail OTP (no mail adapter, D-27); linking an existing candidate copies nothing (a possible later option: offer the files as new versions) | Draft → submit flow, with the server rechecking every required field and document |
| D — Albania I-Form | Filled from the owner's own template, tested (FRM-01). **Marked `DRAFT – NOT OFFICIAL FORM`** (D-44, decided) | Replace the label only when the official blank form is supplied and approved |
| E — jobs and offers on the website | Jobs, public job pages and apply link exist (JOB-00, WEB-02) | Add the Draft → Review → Approved → Published → Closed → Archived lifecycle and the tailor / women-only-when-the-employer-states rule |
| F — agencies, recruitment companies, employers | Agencies, recruiters, per-deal prices exist (0018, 0026, 0027) | Check the three entities stay separate; sub-agency tree is not built |
| G — staff, roles, salaries, expenses | Team access, spending, salaries exist (0029, 0032) | Payroll runs, advances, commissions, attendance (PAY-01, ATT-01) |
| H — pick 10 or 20 candidates, company report, export centre | Bulk share and a printable company report exist (DOC-05, DOC-07) | Export centre with per-field choices and real removal of hidden data from files |
| I — portals (employer, agency, candidate) | Employer portal and no-login tracking page exist (0033, 0034) | Candidate sign-in portal with file number |
| J — AI agent and MCP | Not started | Read-only local MCP with a few tools, per-request permission check, no tunnel |
| K — dashboard (greeting, world clocks, drill-down) | Real counts that open the same lists exist (DASH-01); clocks not started (DASH-02) | Greeting, owner-chosen clocks with daylight saving |
| L — chat and contact | Internal chat not started (COM-05). **Public contact details are now on the site** | Internal chat with scoped members and scanned attachments |

## Phase A results (sharing with employers, 2026-12-11)

Tests written first, then the fix. What the suite proves, on every public door of a link (page, photo, requests, select, upload): revoked and expired links answer "not found" alike and log nothing; hidden e-mail and phone never appear in any answer, before or after approval; a link reaches only its own candidates, never another candidate's photo or requests, and never another employer's request; answers are never cached by a shared cache and never echo the token. The candidate tracking page (the other no-login door) was already safe and is now locked by a test: it shows only a first name and file number, closes on expiry and when the person is archived.

Two real gaps were found and fixed in migration `0035_share_link_safety.sql`: (1) a link kept working after its employer was deactivated; (2) an archived or merged candidate's photo was still served and the person could still receive an employer's files. Checked by removing the migration (the tests fail) and restoring it.

Not covered, and why: messages waiting in a queue (no mail adapter yet, D-27) and withdrawn candidate consent (no consent record exists, D-45).

## Done in the earlier change (passport and contact details)

1. **Passport as a scanned PDF only.** The server decides the type from the file's own bytes: a picture is refused for `passport_scan` even if it is named `.pdf`; other document types still accept pictures. The file picker shows only PDF for passports and explains why (English and Arabic). Test added and proved able to fail (rule switched off → test fails).
   *Limit, as the prompt itself says:* a PDF's metadata cannot prove it came from a scanner. Quality checks (pages, clarity, cropping) and a "scanner source unverified" flag are **not built yet**.
2. **Official contact details on the website** (contact page and footer, English and Arabic): WhatsApp **+355 68 445 1527** as a click-to-chat link (it opens a chat; it does not read or sync any conversation) and **info@globebridgesolutions.cloud**. No message is sent from the system. Browser test added for both languages.

## Conflicts and open points found in the prompt

- **Photo size:** the prompt gives 36 mm wide × 47 mm high (matches what is built) and mentions another "35 × 45" in the old source. Built as 36 × 47; D-23 still needs the owner's final confirmation before an official form is issued.
- **I-Form wording (D-44, decided 2026-12-11):** the prompt says the I-Form file is a field list and that the filled form must be labelled `DRAFT – NOT OFFICIAL FORM` until an official blank form is supplied. The owner agreed; the label is now on every filled form.
- **Domains:** the prompt names `crm.` and `demo.globebridgesolutions.cloud` as **live** systems. This repository does not touch them. D-35 (which domain is the public site, which is the CRM) stays open.
- **Still not supplied:** company address and registration number (rest of D-36), the e-mail provider (D-37), the official blank I-Form, the agreement texts.

## Proposed order (each slice local, tested, its own pull request)

1. ~~Sharing regression suite (phase A)~~ — done, see "Phase A results"; consent withdrawal waits on D-45.
2. ~~Public application form with server-side completeness (phase C)~~ — slices C1 and C2 done (see WEB-03).
3. Dashboard greeting and world clocks (phase K).
4. Internal chat (phase L).
5. AI intake with a mock provider, then the read-only local MCP (phases B and J).
6. Payroll, advances, commissions, attendance (phase G).

Acceptance is the prompt's list of 20 scenarios; each is ticked in `docs/11_IMPLEMENTATION_STATUS.md` only when its test passes.
