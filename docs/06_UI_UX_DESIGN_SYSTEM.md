# 06 — UI/UX & Design System

Goal: one consistent, accessible, bilingual (Arabic RTL / English LTR) system across the public site, CRM and portals, responsive from 360 px phones to large desktops. Tokens are the single source; Tailwind consumes them; Google Stitch (if connected) is used **for exploration only**, with synthetic data, and its output is re-built as real components — a mockup is never "implemented software".

## 1. Brand tokens (contrast measured, WCAG 2.x)

| Token | Hex | Use | Measured contrast |
|---|---|---|---|
| `navy-900` (primary) | `#0A2342` | text, primary buttons, sidebar | on white **15.77:1**; on light-blue 14.06:1 |
| `blue-50` | `#EAF3FC` | page tint, table stripes, info surfaces | — |
| `white` | `#FFFFFF` | surfaces | — |
| `gold-500` (accent) | `#BF9646` | fills, borders, focus accents, icons ≥ 24 px | **on white 2.74:1 — fails AA for text**; navy text on gold **5.76:1 ✓** |
| `gold-700` | `#8A6A24` | gold-coloured *text* on white | 5.04:1 ✓ (on blue-50 4.49:1 → large text only) |
| neutral 50–900 | derived greys | borders, muted text (≥ 4.5:1) | — |

> Finding **C-12**: the brief's gold cannot be used for body/small text on white. Rule: gold = decoration/fill with navy text on top; use `gold-700` when text must be gold.

Branding (logo, names, legal entity, colours within guardrails) is configurable in Settings → Branding and stored as tokens; contrast is validated on save (reject combos < 4.5:1).

## 2. Status system (text label + icon + colour — never colour alone)

| Tone | Chip text / bg (measured) | Examples |
|---|---|---|
| Neutral/gray | `#374151` on `#F3F4F6` — 9.37:1 | Registered, inactive, unpaid, price not set |
| Info/blue | `#1E4E8C` on `#E3EEFB` — 7.09:1 | Ready to apply, interview scheduled, documents preparation, waiting for arrival, scheduled payment |
| Success/green | `#14532D` on `#DCFCE7` — 8.30:1 | **Applied/Submitted**, accepted, contract received, permit/visa approved, travel booked, arrived, started, fully paid |
| Success-strong | `#052E16` on `#BBF7D0` — 12.30:1 | Completed |
| Warning/yellow | `#713F12` on `#FEF3C7` — 7.79:1 | Waiting for employer review, waiting for permit/visa |
| Attention/orange | `#7C2D12` on `#FFEDD5` — 8.18:1 | Documents required, additional visa documents, on hold, partially paid |
| Danger/red | `#7F1D1D` on `#FEE2E2` — 8.20:1 | Rejected, visa refused, withdrawn, cancelled, **overdue** |
| Credit/purple | `#4C1D95` on `#EDE9FE` — 9.23:1 | Refund / credit balance |

Rules: *Submitted (green) ≠ accepted*; overdue is an extra badge beside the real stage; four independent columns (recruitment, employer application, visa, payment) each with their own chip; one `<StatusChip stage tone label />` component reads colours from the workflow stage row (`colour_token`).

## 3. Typography, spacing, shape

- Fonts: **Inter** (Latin) + **IBM Plex Sans Arabic** (or Noto Sans Arabic) — self-hosted, `font-display: swap`, subsetted. Numerals: Western digits by default in finance tables (configurable), tabular-nums for amounts.
- Scale (rem): 12 · 14 · 16 · 18 · 20 · 24 · 30 · 36; line-height 1.5 (Arabic 1.7).
- Spacing: 4-px base (`1,2,3,4,6,8,12,16`). Radii 6/10/16. Elevation: 3 levels. Touch targets ≥ 44 px.
- **Logical properties only** (`ms-*`, `ps-*`, `start-*`, `text-start`); icons that imply direction mirror in RTL; dates/amounts keep LTR isolation (`<bdi>`/`dir=ltr` spans) inside RTL text; phone numbers always LTR.

## 4. Layout & responsive behaviour

| Breakpoint | Layout |
|---|---|
| < 640 | bottom-nav + drawer; tables → **card view**; sticky primary action; forms single column |
| 640–1024 | collapsible rail sidebar; two-column forms; tables with column chooser |
| 1024–1536 | full sidebar (grouped), dense tables, split view (list + detail) |
| > 1536 | max content width 1440, side panels for timeline/history |

- CRM shell: collapsible permission-aware sidebar (groups: Overview · Recruitment · Partners · Opportunities · Finance · Operations · Intelligence · Administration), global search + command palette (`⌘/Ctrl-K`), breadcrumb, notification bell, **My workspace / Shared workspace** switcher, quick actions (**Add Candidate · Find Candidate · Record Advance**) always reachable (FAB on mobile).
- Every screen has **empty, loading (skeleton), validation, error, offline/retry and permission-denied** states — enforced by a Storybook story-per-state checklist.

## 5. Component inventory (shared `packages/ui`)

`AppShell · Sidebar · Topbar · CommandPalette · DataTable (TanStack; column chooser, saved views, server pagination, bulk bar, card fallback) · FilterBar (+URL sync) · StatCard (clickable, shows filter definition) · StatusChip · TimelineStepper · FormField set (text, phone-intl, date, country/nationality/profession searchable combobox, money, file drop, camera capture) · UnsavedChangesGuard · FileUploader (resumable, per-file retry, scan/OCR states) · PhotoThumb (44–48 px, preview, fallback avatar, signed URL refresh) · VideoPlayer (signed, no-download UI, disclaimer) · ConfirmDialog (with consequence preview) · Toast/Banner · DiffMerge (409 conflict) · AuditTrail · EmptyState · PrintFrame (A4)`.

## 6. Key screens & UX decisions

1. **Add Candidate** — opens the editable form directly. Bottom bar: **AI Chat · Upload documents** expands an *inline* panel on the same form state; manual, chat and OCR fill the same fields in any order; per-field source/confidence badges; conflicts shown inline; manual/verified values locked against late OCR. Single **Submit** → redirect to the card; uploads/OCR show as separate states on the card.
2. **Candidate card** — header (photo, name, file no., age of file, assignee, next action) · four status chips · tabs (Identity, Experience, Documents & Videos, Applications, Visa/Permit, Appointments, Agreements & Finance, Messages, Notes, History) · action bar by role.
3. **Dashboard** — tiles open filtered lists; unique candidates vs applications visually distinct; filters (date, department, country, employee, agency, employer, job, currency); tz = Europe/Tirane.
4. **Employer guest view** — minimal, video-first, opaque IDs, "Select" per candidate; clear explanation that a visible face is not anonymity.
5. **Finance** — currency never mixed in one total; per-currency columns; "Price Not Set" chip; due-vs-paid clearly separated.
6. **Print/PDF** — Arabic RTL verified; Albania I-Form preview fixed to template geometry (photo box 36×47 mm).

## 7. Accessibility checklist (CI + manual)

axe-core in Playwright for every page state · full keyboard path · visible focus ring (gold-700 2 px + offset) · landmarks/ARIA names in AR and EN · reduced-motion respected · error messages programmatic & human-readable · tables with proper headers/scope · screen-reader pass on 5 core flows each release.

## 8. Stitch usage (optional)

Prompts built from this document's tokens and screens; outputs captured as *design references* in `docs/design/`; no real candidate data; anything adopted is re-implemented in `packages/ui` with Storybook + visual regression (Playwright screenshots at 360/768/1280/1920, LTR+RTL).

## 9. Localisation

ICU message format; keys namespaced per module; plural rules for AR (6 forms); no string concatenation; dates via `Intl` with tz; Albanian print templates for agreements/forms; `locale` + `dir` set at `<html>`; translator workflow with missing-key CI fail; owner-approved public copy only — **no invented testimonials, statistics or partner logos**.
