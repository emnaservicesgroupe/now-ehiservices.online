# 01 — Master Requirements & Analysis

> Status: **Phase 0 analysis — approved for planning, not yet owner-signed.**
> Nothing in this repository is implemented software yet. Every feature below is `Not Started`
> until `11_IMPLEMENTATION_STATUS.md` says otherwise.

## 1. Sources and precedence

| # | Source | Role |
|---|--------|------|
| S1 | *Globe Bridge – New CRM and Website Master Prompt* (greenfield) | **Authority.** Wins on any conflict. |
| S2 | *GLOBE BRIDGE — Project & Executive Requirements v1.0* (Arabic, 17 Nov 2026) | Business rules, screen map, acceptance tests (T-01…T-24). |
| S3 | *Candidate application, employer selection & visa workflow update* | Status catalogue, multi-employer applications, visa procedure, milestone-triggered payments. |
| S4 | *Financial integration & candidate management update* | Employer/agency/direct pricing, ledger, photo thumbnails, financial status colours. |
| S5 | *Master Platform Prompt V3.0* | Tech stack (NestJS/Next/Prisma/BullMQ), repo layout, AI agents, entity list. |
| S6 | `I-Form_1.docx` (Albania application form) | Template fields — see §6 and `03_DATABASE_SCHEMA.md` §9. |

**Precedence rule.** S1 > S6 (template) > S2/S3/S4 (business rules) > S5 (technology suggestions).
S3 and S4 are written as upgrades to "my existing CRM". S1 supersedes that: this is a **new build**; the
legacy CRM, its database, storage and domains are read-only references and are never touched, linked
or deployed into. Their *rules* are kept; their *"inspect the existing code"* steps are dropped.

## 2. Product in one paragraph

A single platform for Globe Bridge Solutions SHPK / EMNA GLOBAL combining: a public bilingual (AR-RTL / EN) recruitment
site; a private staff CRM; and candidate, agency and employer portals — all on **one authoritative
backend and one PostgreSQL database**, with private document/video storage, a workflow engine for
country-specific recruitment and visa routes, an accounting ledger tied to recruitment milestones,
and scoped AI assistance (document extraction, MCP for ChatGPT/Claude).

## 3. Actors

Owner / Super Admin · Administrator · Department Manager · Recruitment Manager · Recruiter / Staff ·
Inside-Albania Officer · Visa Officer · Accountant / Finance Manager · Read-only Auditor ·
Agency Owner / Agency Employee / Sub-agency · Employer (contact) · Candidate · Guest (employer
video link) · AI Agent (acts *as* a user, never above them) · System (workers, webhooks).

## 4. Capability map (administrative navigation → module)

| Nav item (S1 §2) | Bounded context | Phase |
|---|---|---|
| Dashboard | `reporting` | P2 (thin) → P3 → P9 |
| Candidates | `candidates` | P2 |
| Acquisition | `acquisition` (campaigns, UTM, funnel) | P4 |
| Service cases | `cases` | P2 |
| Departments | `org` | P1 |
| Employers & job openings, Worker requests, Offer Desk | `employers`, `jobs` | P2/P3 |
| Agencies, Share candidates & reservations | `agencies`, `selection` | P2/P3 |
| Video library | `media` + `selection` | P3 |
| Job search | `jobsearch` | P8 |
| Calendar & tasks | `scheduling` | P2 (basic) / P5 |
| Intake review, Telegram intake | `intake` | P2 / P7 |
| Files & records, Migration archive | `documents`, `archive` | P2 / P9 |
| Agreements | `agreements` | P6 |
| Inbox & chat, Communications hub, Company outreach | `comms`, `outreach` | P7 |
| AI & alerts | `ai`, `alerts` | P8 |
| Finance, Daily reports, Payroll | `finance`, `payroll` | P2 (advance+receipt) / P6 |
| Staff & roles, Attendance, My profile | `iam`, `hr` | P1 / P6 |
| Settings, Platform status | `settings`, `platform` | P1 |

## 5. Consolidated business rules (the invariants)

These are the rules every module and test must honour. IDs are referenced by tests.

**Identity & intake**
- **BR-01** One person = one candidate identity and one file number; many *service cases* per candidate; one employer *application* per (case, employer, order, profession line). Legacy numbers are aliases only after an approved import.
- **BR-02** Never merge by name or shared agency contact. Duplicates are matched on passport (country+number), national ID, normalised phone/email, name+DOB. Cross-staff duplicates show only *"An existing candidate record may already exist. Please contact administration."* — no name, owner or agency.
- **BR-03** One intake service for manual, website, agency, Telegram and AI entry. One **Submit**; request-ID + DB uniqueness make retries idempotent. The card opens before OCR finishes; OCR/upload states live on the card.
- **BR-04** OCR/AI output is a **draft with evidence**. A manually entered or previously verified value is never overwritten by async extraction. Printed passport expiry is used verbatim — never "issue date + 5 years".
- **BR-05** Gender/sex is never inferred from name, photo or nationality. Unknown ≠ excluded: it appears under **All** and is reviewable.
- **BR-06** Originals are immutable. Replacement creates a new document version. Editing a candidate never deletes attachments.

**Applications, stages, visa**
- **BR-10** *Assigning* an employer ≠ *submitting*. Only a successful, authorised submit (after required document checks) creates the application and moves it to `Submitted`.
- **BR-11** Application, recruitment case, visa procedure, customer payment and supplier payment are **five independent state machines**. No single status field.
- **BR-12** A rejection affects only that application. The primary application is chosen by an authorised user; the case headline follows it. Conflicting concurrent visa procedures are blocked unless explicitly authorised.
- **BR-13** Every transition is validated centrally, atomic, concurrency-safe, and writes an immutable history row (old, new, actor, role, time, reason, evidence). Rejected/refused/withdrawn/cancelled **require a reason**.
- **BR-14** Uploading a visa document never approves a visa. An authorised user confirms the *official decision*.
- **BR-15** Overdue is a separate alert; it never rewrites the real stage.

**Selection & disclosure**
- **BR-20** Employer guest links are **video-only**, opaque reference ("Candidate 024"), scoped to employer + job + profession line, expiring, revocable, verified recipient. No name, contact, photo outside the video, CV, ID or price anywhere (including filenames, captions, metadata, API responses).
- **BR-21** *Selected* creates a **request**. Only the **Owner/Super Admin** approves a reservation; approval is atomic, checks eligibility + remaining headcount, and cannot overbook. Retries reuse the same request.
- **BR-22** A reservation grants **no** identity or document access. Any HR disclosure is a *separate* owner-approved grant naming recipient, consent, exact fields/files/versions and expiry.

**Money**
- **BR-30** Integer minor units + currency; per-currency scale (TND = 3 decimals). No floats. Currencies are never added without a recorded rate + date.
- **BR-31** Four independent price components: agency selling price, approved direct-candidate price, recruiter buying cost, employer/supplier buying cost. *Free* (explicit zero) ≠ *unset* (shown as "Price Not Set").
- **BR-32** Price resolution order: exact job offer → destination/department/profession → partner default. Overrides need reason + audit. Approved agreements are **snapshots**; default changes affect future agreements only.
- **BR-33** Recruitment milestones make instalments **due**; they never create or post a payment. Receipts only for confirmed transactions. Posted entries are corrected by reversal/adjustment, never edited or deleted.
- **BR-34** Expected margin ≠ contracted revenue ≠ cash. Worked example (must be a test): agency sale €2,500, supplier cost €1,500, incoming advance €1,000, outgoing advance €500 → receivable €1,500, payable €1,000, expected margin €1,000, net cash €500; visa approval alone leaves net cash unchanged.
- **BR-35** Agency-sourced candidate must not also create a direct-candidate sale. Split payments only when explicitly configured.
- **BR-36** Legal-fee guard: configurable per country/programme/payer/effective date; prohibited fees (e.g. recruitment fees charged to Canadian TFW workers) cannot be created or relabelled. Needs qualified legal review before enabling any country rule.

**Agencies & comms**
- **BR-40** Parent/child agency relation never grants access by itself; access flows only from explicit delegated grants. No sibling visibility. Cycles and cross-scope moves rejected; stable IDs; creator history preserved.
- **BR-41** Agency-sourced correspondence goes only to the agency's verified official email/phone, enforced server-side (UI, API, import, bulk, CC/BCC). Candidate personal contact is stored separately and never becomes an implicit recipient.
- **BR-42** "Sent" is recorded only from a confirmed send/delivery event. Opening WhatsApp/mail is not "sent". No unsolicited messages; no external send without authorisation.
- **BR-43** An agency created by an employee is assigned to that employee; delegation cannot exceed the delegator's authority.

**Routing**
- **BR-50** Public *Inside Albania* applications go to the **configured active account** of the Inside-Albania officer (a setting, never a hardcoded name/ID), else the owner queue; staff prepare, authorised admin approves conversion once.
- **BR-51** Employee disabled → work moves to the owner queue; history preserved.

## 6. Albania I-Form (S6) — what the template demands

17 numbered items plus two unnumbered: name/surname; CV; diploma/certificate + reference letter; passport copy; **photo 47 mm × 36 mm (jpg)**; father's name; mother's name; mobile; number of children; home address; previous stays in Albania; other visas (last 3 years, scanned); e-mail; visas issued/refused; first/second visa country + issue/expiry; children in care + underage count; children's name/birth/gender; spouse first/family name, DOB, birthplace; number of previous entries; last visa copy.

Consequences for the model (detail in `03_DATABASE_SCHEMA.md` §9): `family_members` (spouse, children), `visa_history`, `albania_entries`, `refusal` flag, photo spec constants. **Rendering must keep the supplied layout**; until the official template file is the render source we ship a mapped preview and mark final rendering *blocked* (S1 §10). Personal email/phone are omitted only on outputs where requested.

## 7. Conflicts and ambiguities found — and how the plan resolves them

| ID | Conflict | Resolution in this plan | Owner confirm? |
|----|----------|-------------------------|---|
| C-01 | S1 says Next.js + one backend; S5 says NestJS API + Next.js apps | **ADR-001**: NestJS modular-monolith API + 2 Next.js apps + worker. Single authoritative backend preserved. | Yes |
| C-02 | "Applied to Employer" (green) vs "Waiting for Employer Review" (yellow) vs "Submitted · Awaiting Employer Response" (green) | One *stage* `Submitted` (green) + independent *employer_response* sub-state (`awaiting`=yellow, `accepted`=green, `rejected`=red). Green ≠ accepted (S1 §7). | No |
| C-03 | Photo "47 mm x 36 mm" (form) vs "36 mm wide × 47 mm high" (S1) | Store as `width_mm=36, height_mm=47` (portrait); render per template; confirm against the official file. | **Yes** |
| C-04 | S3/S4 "update my existing CRM" vs S1 greenfield | S1 wins; business rules ported, legacy untouched. | No |
| C-05 | Reservation approver: "administration" (S2/S5) vs Owner only (S1) | **Owner/Super Admin only**; non-delegable. | No |
| C-06 | S2 step 6: name/data appear "after approval" vs S1: reservation grants no identity | S1 stricter: identity only via a separate disclosure grant. | No |
| C-07 | Agency portal contact: S2 allows personal candidate email stored separately; S1 forbids personal contacts on the agency portal | Portal = agency official contacts only (read-only). Staff CRM may store personal contacts with permission. | No |
| C-08 | Currencies: S1 = EUR, ALL, TND, CAD, USD; S5 adds RON, GBP | `currencies` table, all seven seeded; scale per currency. | No |
| C-09 | S2 hard-codes a person for Inside-Albania routing; S1 forbids hardcoding | Setting `routing.inside_albania.assignee_user_id` + fallback queue. | Provide user |
| C-10 | "Staging with isolated credentials" vs one VPS | One KVM 2 VPS cannot safely host both prod and staging (see `09_DEPLOYMENT_GUIDE.md`). Dev = local Docker; staging needs a second small VPS or prod is deployed only after a rehearsal window. | **Yes** |
| C-11 | "Load balancer" + "scalable" vs single-host hosting | LB = Traefik across multiple app containers (zero-downtime, instance scaling). True host-level HA is **not** claimed; documented upgrade path. | Yes |
| C-12 | Gold #BF9646 as brand accent | Contrast on white is **2.74:1** (fails AA for text). Gold is for fills/borders; text uses `gold-700 #8A6A24` (5.04:1). Measured, see `06`. | No |
| C-13 | "ICAN" undefined | Reserved configurable document type, unusable in checklists until named. | **Yes** |
| C-14 | Legal entity / brand naming differs across sources (SHPK vs EMNA GLOBAL; two mail domains) | `legal_entities` table; documents pick the issuer; branding configurable. | **Yes** (legal text) |
| C-15 | Dates for expiry alerts: 7/6/3/1 months, "no repeat without config" | Per-threshold dedupe key `(document, threshold)`; thresholds configurable. | No |

## 8. Gaps no source covers (added to scope)

1. **Consent & retention** model per document type; data-subject access/deletion workflow. Albanian personal-data law and GDPR for EU data subjects — *qualified legal review required before production*; no compliance claim is made.
2. **Observability & SLOs** (none specified): proposed targets in `02`/`09`, to be validated by load test.
3. **Capacity sizing** — staff count, candidate volume, video volume unknown. Defaults proposed in `10_OPEN_DECISIONS.md`.
4. **Disaster recovery ownership** — who restores, how often tested.
5. **Provider choices** — OCR/LLM, e-mail/SMS, payment gateway, object-storage offsite, malware scanner: none chosen; all behind adapters.
6. **Content ownership** — owner-approved public copy and legal text for every locale; no invented testimonials or statistics (S5 §6).

## 9. Non-functional targets (proposed; unverified until load-tested)

| Area | Target |
|---|---|
| Availability | 99.5 % monthly for CRM/portals on single-host; 99.9 % only after multi-host (not promised). |
| RPO / RTO | ≤ 1 h / ≤ 4 h (S2) — **only credible with WAL archiving + tested restore**; confirm budget. |
| Latency | p95 API ≤ 400 ms for list/read at design load; public job pages TTFB ≤ 600 ms. |
| Design load (placeholder) | 30 staff, 5 000 candidates/yr, 300 concurrent public visitors, video ≤ 200 MB each. |
| Accessibility | WCAG 2.2 AA, keyboard complete, RTL parity. |
| Browsers | Last 2 versions evergreen + iOS Safari 16+, Android Chrome. |
| Security | OWASP ASVS L2 as the review baseline (defensive review only). |

## 10. Out of scope / externally blocked

Anything needing a vendor credential, official template, legal text or owner approval is built behind an
adapter and marked **blocked** with the exact dependency (S1 §1): WhatsApp Business/Meta, Telegram bot token,
Google OAuth, OCR/LLM keys, payment gateway, official I-Form template file, legal agreement text,
DNS/mail-routing changes, purchases, external sends, historical data import.
