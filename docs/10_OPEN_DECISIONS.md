# 10 — Open Decisions & Required Owner Inputs

Every item has a **proposed default** so work is never blocked: the default is what the team will build unless the owner answers otherwise. 🔴 = blocks a phase gate, 🟡 = needed before launch, 🟢 = can change later, ✅ = decided by the owner.

## A. Architecture & hosting

| ID | Question | Proposed default | Blocks |
|---|---|---|---|
| D-01 ✅ | Confirm architecture ADR-001/002 (NestJS API + 2 Next.js apps + worker) vs Next.js-only | **Decided 2026-12-09:** NestJS API + 2 Next.js apps + worker | G0 |
| D-02 🔴 | Team size / who builds, expected users, candidates per year, video volume, concurrent visitors | 30 staff · 5 000 candidates/yr · 200 MB videos | sizing, calendar |
| D-03 🔴 | **Is the existing KVM 2 VPS free to use, or does it host the legacy CRM / other sites?** | Treat as occupied until inspected | any deploy |
| D-04 ✅ | Production sizing: stay on KVM 2, upgrade to KVM 4, or app VPS + data VPS? | **Decided 2026-12-09:** KVM 4 (16 GB) for production (purchase still needs explicit approval, §E) | G9 |
| D-05 ✅ | Staging environment: second small VPS (recommended) or local-only until pre-launch rehearsal? | **Decided 2026-12-09:** separate staging VPS; reuse the existing KVM 2 if D-03 finds it free, otherwise a second small VPS | G1 e2e on staging |
| D-06 ✅ | Off-site backup / object storage provider & budget | **Decided 2026-12-09:** Cloudflare R2 (no egress fees); Backblaze B2 as fallback | G9 |
| D-07 ✅ | Container registry (GHCR vs Hostinger-hosted) | **Decided 2026-12-09:** GitHub Container Registry | CI |
| D-08 ✅ | Hosted vs self-hosted monitoring | **Decided 2026-12-09:** Grafana Cloud free tier | G9 |

## B. Business rules

| ID | Question | Proposed default |
|---|---|---|
| D-09 🟡 | Agency tree max depth; may parents read children by default | depth 3; **no** default read; explicit grants |
| D-10 🔴 | **Which user is the Inside-Albania routing target + backup?** (account, not a hard-coded name) | owner queue until set |
| D-11 🟡 | Who may register advances; accountant/finance permission sets | recruiters only if delegated; accountants by finance scope |
| D-12 🟡 | Who pays whom per route (candidate / agency / employer / supplier) and commission bases & trigger events | needed to configure price books; none assumed |
| D-13 🟡 | Currencies & FX source (manual, daily feed, provider) | manual with dated rates; seven currencies seeded |
| D-14 🟡 | Reservation expiry window; guest-link default expiry | 7 days reservation hold; 14 days link |
| D-15 🟡 | Passport-expiry alert thresholds | 7, 6, 3, 1 months (configurable) |
| D-16 🟡 | What does **"ICAN"** mean / which document? | reserved doc-type, disabled |
| D-17 🔴 | Tourist-visa seven-item list: **which service, destination and applicant route does it belong to?** (S1 §4 requires one specific question before publishing) | not published until answered |
| D-18 🟡 | Incident contacts, who restores backups, escalation phone/e-mail | owner |

## C. Legal & content (owner / counsel)

| ID | Item | Status |
|---|---|---|
| D-19 🔴 | Legal entity names, registration no., addresses, bank details, stamps/signatures, numbering prefixes for invoices/receipts per issuer (SHPK vs EMNA GLOBAL) | needed for documents |
| D-20 🟡 | Agreement templates (candidate / agency / employer / supplier / amendment / refund) in AR, EN, SQ, FR; refund & cancellation policy | owner + legal text |
| D-21 🟡 | Privacy notice, terms, consent wording (document sharing, video disclosure), retention schedule, cross-border statement | legal review before production |
| D-22 🟡 | Legal-fee rules per country/programme (e.g. Canada TFW prohibitions) | feature-flagged; **qualified legal sign-off** before enabling |
| D-23 🔴 | **Official Albania I-Form template file** (+ confirm photo orientation: 36 w × 47 h mm vs the form's "47 × 36") | mapped preview only; final render blocked |
| D-24 🟡 | Public copy (home, services, about, FAQ) approved by owner; logo & brand assets | placeholders; no invented claims |

## D. Providers & credentials (all optional/blocked-until-supplied)

| ID | Item | Default adapter |
|---|---|---|
| D-25 | OCR/LLM provider(s) & whether passport pages may leave the server | local OCR baseline; cloud only with explicit permission |
| D-26 | Transactional mail/SMS for OTP & notifications | Mailpit in dev; provider TBD |
| D-27 | Company mailboxes routing (info@/partners@/mohamed@emnavisaservices.com) — IMAP/SMTP or Google/Microsoft API | read-only until authorised |
| D-28 | WhatsApp Business (Meta) account, number, templates | blocked |
| D-29 | Telegram bot token & approved intake accounts | blocked |
| D-30 | Google OAuth app (Drive/Calendar) | blocked |
| D-31 | Meta Pages/Instagram permissions | blocked |
| D-32 | Payment gateway eligible for the legal entity | not selected; webhook framework only |
| D-33 | ChatGPT / Claude MCP connector registration | after endpoint is live & authenticated |

## E. Authorisations required (never assumed)

Live DNS or mail-routing changes · purchases (VPS upgrade, domains, storage) · external sends (e-mail, WhatsApp, outreach) · live data transfer / legacy import · production deployment · enabling country fee rules.

## F. Hostinger MCP/API usage
The connected Hostinger API is used **read-only** for verification. Any write (VPS rebuild/snapshots, DNS records, purchases) will be proposed first and executed only after your explicit approval.
