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
| B — AI candidate intake (OCR, review screen, no overwriting human text) | **Partly built, locally.** A deterministic passport-zone (MRZ) reader checks every check digit, compares with the file and offers to fill **only empty fields**; it writes nothing itself and never replaces what a person entered (`packages/workflows/src/mrz.ts`, `apps/api/src/intake.ts`). **Blocked:** reading a photo or a birth certificate needs an OCR engine (none installed) or an external provider (owner consent) | Install a local OCR engine, or approve a provider per document type |
| C — public application form (draft, server-side completeness, passport as PDF, dynamic checklist per job and country) | **C1 and C2 built:** draft → submit, server re-checks every field and document, passport = scanned PDF; approving creates the candidate with its details, files and photo. The checklist is fixed per route, not managed per job and country; no e-mail OTP (no mail sender) | Owner-managed checklists; OTP once a mail provider exists |
| D — Albania I-Form | Filled from the owner's own template, tested (FRM-01). **Marked `DRAFT – NOT OFFICIAL FORM`** (D-44, decided) | Replace the label only when the official blank form is supplied and approved |
| E — jobs and offers on the website | **Built:** Draft → Review → Approved → Published → Paused/Closed → Archived; a second person with `job:approve` approves; a live job's text is locked until paused; tailor/seamstress is one category with no sex rule; a women-only/men-only rule is stored only with the employer's own statement (0042) | — |
| F — agencies, recruitment companies, employers | Agencies, recruiters, per-deal prices exist (0018, 0026, 0027) | Check the three entities stay separate; sub-agency tree is not built |
| G — staff, roles, salaries, expenses | Team access, spending, salaries (0029, 0032); commissions, advances, payroll statement, people report (0046); company details and I-Form template versions (0047) | Attendance (ATT-01) only — its rules were never given |
| H — pick 10 or 20 candidates, company report, export centre | **Built:** bulk share (up to 20), printable company report with photos and no contact details, CSV/Excel export with chosen columns, hidden fields absent (not blank) and spreadsheet-formula protection | PDF packages |
| I — portals (employer, agency, candidate) | **All three built:** employer link portal (0033), agency portal (0032), no-login tracking page (0034) and the candidate portal with file number + access code (0043) | Access codes are handed over by staff (no mail sender) |
| J — AI agent and MCP | **Built:** deterministic alerts under the signed-in person's own rights, a read-only local MCP server (stdio only, no tunnel) and an Ask-AI screen with a mock provider (0039) | A real provider only with the owner's consent |
| K — dashboard (greeting, world clocks, drill-down) | **Built:** greeting, owner-chosen clocks by IANA zone (summer time follows the zone), every number opens the list it was counted from (0038) | — |
| L — chat and contact | **Internal chat built (0044):** direct and group, scanned attachments, read receipts, search, visibility by membership only (not even the owner reads a conversation they are not in). Public contact details are on the site | Group rules beyond `chat:group` |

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

## Status on 2026-12-12 (autonomous local build)

Phases A, C, D, E, H, I, J, K and L are built and tested locally; B is built for the typed passport zone only (OCR blocked); G (commissions, advances, payroll statement, people report, company details, replaceable I-Form template) is built and tested, and only attendance is not built. The evidence is in `docs/delivery/ACCEPTANCE_MATRIX_AR.md`, the test counts in `docs/delivery/TEST_RESULTS.md`, and what needs the owner in `docs/delivery/OWNER_APPROVAL_REQUIRED.md`.

## Order that remains (each slice local and tested)

1. Attendance (ATT-01) — needs the owner's rules; commissions now need the owner to enter his own rules in the CRM (none are assumed).
2. OCR for passport photos and birth certificates — needs a local engine or the owner's consent for a provider.
3. Candidate consent record for sharing (D-45) — needs the owner's decision on where consent is taken.
4. After the owner has tested locally and says so: hosting (separate, explicit approval).
