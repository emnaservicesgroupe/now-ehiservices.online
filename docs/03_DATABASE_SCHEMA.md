# 03 — Database Schema (design)

PostgreSQL 17. This is the **design contract**; the executable truth will be the SQL migrations in `packages/database/migrations`. Entities from S2/S5 are consolidated; names are snake_case plural.

## 1. Conventions (apply to every table)

| Rule | Detail |
|---|---|
| Keys | `id uuid` (UUIDv7, time-ordered) PK. Human numbers (file no., receipt no.) are separate columns from DB sequences per legal entity/year — never reused. |
| Tenancy | `legal_entity_id` on business-owned rows (supports SHPK / EMNA GLOBAL issuers). Scope columns: `branch_id`, `department_id`, `owner_user_id`, `agency_id` where relevant. |
| Concurrency | `version int not null default 1`; updates use `WHERE id=$1 AND version=$2` → 409 on conflict (S2 §6: no silent overwrite). |
| Timestamps | `created_at`, `updated_at timestamptz`; `created_by`, `updated_by`. Business dates that are calendar dates use `date`; event times use `timestamptz` + stored IANA tz where meaningful. Default display tz `Europe/Tirane`. |
| Soft delete | `archived_at`, `archived_by`, `archive_reason`. Operational "delete" = archive (restorable). Posted finance/signed docs: never archived-away, only reversed/annexed. |
| Money | `amount_minor bigint`, `currency char(3) references currencies`. `currencies(code, scale)` : EUR 2, ALL 2, USD 2, CAD 2, RON 2, GBP 2, **TND 3**. Conversions store `fx_rate numeric(20,10)`, `fx_date`, `fx_source`. CHECK `amount_minor >= 0` on directional tables (direction is a column, not a sign). |
| Enumerations | PostgreSQL `enum` only for stable sets; workflow stages/statuses are **rows** (configurable). |
| PII | Passport/ID numbers stored in columns with `pgcrypto` envelope encryption (app-held data key, KMS-style rotation) **plus** a keyed HMAC `*_search_hash` for lookup/duplicate checks. |
| RLS | Enabled on all scoped tables; policies read `current_setting('app.actor_id')`, `app.scope_*`. `FORCE ROW LEVEL SECURITY`; app DB role is *not* table owner and has no `BYPASSRLS`. Migrations run as a separate role. |
| Audit | Application writes to `audit_events` in-transaction; the table is append-only (REVOKE UPDATE/DELETE; trigger blocks). Hash chain column for tamper evidence. |
| Idempotency | `idempotency_keys(key, actor, route, request_hash, response_ref, expires_at)` unique `(actor, route, key)`; business tables also carry natural uniqueness (below). |

## 2. Entity groups (S5 §33 consolidated)

### 2.1 Identity & authorization
`users` (email unique citext, status, `token_version`, mfa_required) · `user_credentials` (argon2id hash) · `mfa_factors` (TOTP/WebAuthn, recovery codes hashed) · `sessions` (id, user, device, ip_hash, created, last_seen, `revoked_at`, refresh_hash, family_id for rotation reuse-detection) · `otp_challenges` (purpose, target_hash, attempts, expires_at, consumed_at) · `invitations` · `roles` · `permissions` (`resource:action`) · `role_permissions` · `user_roles` (+ `valid_from/to`) · `scope_grants` (actor, resource_type, scope_kind, scope_ref, grantor, expires_at, reason) · `delegations` (delegator, delegatee, permission set ⊆ delegator, expires) · `security_events`.

### 2.2 Organisation
`legal_entities` (name, reg no., address, bank info refs, logo, numbering prefixes) · `branches` · `departments` (Albania-Inside, Albania-Outside, Romania, Canada, Tourist…) · `teams` · `staff_profiles` (employee id, manager, salary ref, currency, start date) · `staff_assignments` · `work_sessions` / `breaks` (attendance).

### 2.3 People
`candidates`
`id, file_no (unique per entity), legal_entity_id, given_names, family_name, name_ar, name_translit, sex (enum: male|female|unknown), sex_verified bool, date_of_birth, birth_city, birth_country, nationality, residence_country, residence_city, address, marital_status, languages jsonb, source_kind, source_ref, creator_user_id, owner_user_id, assignee_user_id, source_agency_id, department_id, photo_document_id, intake_state, archived_*, version`
- Unique: `(legal_entity_id, file_no)`.
- Indexes: trigram on normalised name; `(department_id, assignee_user_id)`; partial `WHERE archived_at IS NULL`.

`candidate_aliases(file_no_legacy, system)` · `candidate_contacts` (`kind` phone|whatsapp|email, `value_raw`, `value_norm`, `scope` personal|agency_official, `verified_at`, `is_primary`) — unique `(value_norm, kind)` is **not** enforced (shared agency contacts allowed); duplicate *review* uses it as a signal only.
`passports` (candidate, `number_enc`, `number_hash`, issuing_country, authority, issue_date, **expiry_date printed**, `verification_status`, `document_version_id`, is_current) — unique `(issuing_country, number_hash) WHERE is_current` gives the hard duplicate.
`national_ids` · `family_members` (candidate, `relation` father|mother|spouse|child, given_names, family_name, dob, birth_place, gender, in_care bool, as_printed bool, source_document_version_id) · `professional_profiles` (professions[], years, skills, certificates, licences, availability) · `employment_history` · `education` · `visa_history` (country, type, issued_on, expires_on, refused bool, document_version_id) · `albania_entries` (entered_on, exited_on, basis) · `duplicate_reviews` (a, b, signals jsonb, state, decided_by, decision) · `candidate_merges` (survivor, merged, evidence — reversible).

### 2.4 Cases, workflow, applications
`service_cases` (candidate, service_kind, destination_country, department, assignee, `workflow_version_id`, `stage_id`, `status`, `primary_application_id`, opened/closed)
`case_assignments` (history: from/to, by, reason, at) — **ownership history is append-only**.
`workflow_templates` → `workflow_versions` (immutable once published; `effective_from`) → `workflow_stages` (key, label i18n, colour_token, kind, terminal) → `workflow_transitions` (from, to, required_permission, requires_reason, guards[]). 
`stage_events` (subject_type `case|application|visa`, subject_id, from_stage, to_stage, actor, role, at, reason, notes, evidence_document_version_id, request_id) — append-only, unique `(subject_id, request_id)`.
`worker_requests` (employer, requested_by_partner, workplace, deadline, status) → `worker_request_lines` (profession, requested, submitted, pending_selection, reserved, placed, cancelled; **CHECK sum ≤ requested**).
`jobs` (line_id?, slug unique, slug history table, title i18n, country, city, salary_min/max, currency, gross_net, hours, accommodation, meals, eligibility inside|outside|both, deadline, `publication_status` draft|published|paused|filled|expired|archived, `published_at`, `public_version`) — the **public API reads a `public_jobs` view/projection only** (published ∧ not expired ∧ not draft).
`employer_applications` (case, employer, job, order_line, `stage_id`, `employer_response` awaiting|accepted|rejected|none, `submitted_at`, `submitted_by`, `decision_reason`, `is_primary`) — unique `(case_id, employer_id, job_id)` (BR-10/25: no duplicate submission); partial unique `(case_id) WHERE is_primary`.
`interviews` (application, kind, starts_at, tz, location, status, ics_uid).

### 2.5 Visa & travel
`visa_procedures` (case, application, destination, visa_type, `stage_id`, app_ref, submitted_on, appointment_at, decision `pending|approved|refused`, `decision_confirmed_by`, `decision_confirmed_at`, valid_from/to, refusal_reason, officer_id, expected_arrival, actual_arrival) · `work_permits` · `visa_documents` · `travel_records`. Exclusion/unique: **one active visa procedure per case** unless `concurrent_authorised_by` is set (BR-12). `decision` can only change through the workflow transition that requires `visa:confirm_decision`.
`checklist_templates` / `checklist_versions` (route, applicability rule, **official_source_url, verified_on**) / `checklist_items`. *The seven-item tourist list from S1 §4 is data in one `checklist_version`, attached only to the verified service route.*

### 2.6 Documents & media
`documents` (owner_type/id, `kind`, classification, expires_on, review_state) · `document_versions` (version_no, object_key opaque, original_name, mime, size, **sha256**, scan_status, scan_engine_ver, uploaded_by, source channel, extraction_state, `supersedes_id`) unique `(document_id, version_no)` and `(owner, sha256, kind)` for dedupe · `document_requirements` · `videos` (kind intro|work, state uploading|processing|ready|rejected|unavailable, `review_state`, `sanitized_version_id`, `identifiers_checked`) · `candidate_consents` (purpose, recipient_scope, granted_at, withdrawn_at, evidence) · `extraction_runs` / `extracted_fields` (field, value, confidence, source_doc/page/bbox, state suggested|accepted|rejected|conflict, `locked_by_user` bool — **async never overwrites locked**).

### 2.7 Partners
`employers` (+contacts, verification) · `suppliers` · `agencies` (`parent_id`, `official_email`, `official_phone`, `contacts_verified_at`, `owner_staff_id`, `created_by`, `depth`) · **`agency_closure(ancestor, descendant, depth)`** with trigger maintaining it and a CHECK/trigger rejecting cycles · `agency_memberships` (user ↔ agency, role) · `agency_scope_grants` (parent → child **read/manage/finance** flags, grantor, expires) · `agency_transfers` (history).

### 2.8 Selection & disclosure
`guest_links` (employer, job, line, shortlist_id|filter_def, `token_hash`, expires_at, `created/copied/sent/first_opened/expired/revoked` timestamps, recipient_contact_verified_at) · `shortlists/shortlist_items` · `selection_requests` (link, candidate_ref, employer, state pending|approved|declined|expired|released, `idempotency_key`) unique `(guest_link, candidate, line)` → *Selected twice = one row* · `reservations` (request, line, state, approved_by **= owner only (CHECK via role)**, approved_at, expires_at, released_at) with an **exclusion constraint** preventing two active reservations for the same candidate across employers, and a transaction-level check on `line.requested − reserved − placed ≥ 1` taken under `SELECT … FOR UPDATE` on the line row · `disclosure_grants` (employer user, candidate, fields[], document_version_ids[], consent_id, approved_by owner, expires_at, revoked_at).

### 2.9 Finance
`price_books` / `price_book_versions` / `price_rules` (party, role, scope: job|dest+dept+prof|default, amount_minor, currency, `is_free bool`, effective range) — **unset = no rule; free = rule with `is_free`**.
`financial_agreements` (case, version, status draft|approved|amended|void; four **components** rows: `agency_sale`, `direct_sale`, `recruiter_cost`, `supplier_cost`, each with payer/payee, amount, currency, rate source/version, effective date, approved_by, override_reason) — **immutable once approved**; changes = `amendment` rows.
`payment_milestones` (agreement, trigger_key (e.g. `visa.approved`), amount, due_state `scheduled|due|paid|waived`, `due_at`) — set `due` by finance consumer; **never creates a transaction**.
`transactions` (agreement, milestone?, direction in|out, kind advance|instalment|refund|expense|salary_advance…, debtor, payer, payee, account, amount_minor, currency, fx_*, method, paid_on, `status pending|confirmed|reversed`, proof_document_version_id, `idempotency_key`, registered_by, confirmed_by, `reverses_id`) unique `(idempotency_key)`; confirmed rows immutable (trigger).
`accounts` (chart: cash/bank/AR/AP/revenue/expense/credit) · `journal_entries` · `journal_lines` (**DEFERRABLE constraint trigger: Σdebit = Σcredit per entry per currency**) · `receipts` (number from per-entity gap-free-by-policy sequence, **FK to a confirmed transaction**) · `invoices` · `refunds` · `credit_notes` · `exchange_rates` · `expenses` · `reconciliations`.
`legal_fee_rules` (country, programme, payer_kind, prohibited_kinds[], effective range, reviewed_by_legal_at) — evaluated by `finance` before any agreement approval (BR-36).

### 2.10 People-ops
`payroll_runs` / `payslips` · `staff_advances` (distinct from candidate advances) · `commission_rules` (basis sale|margin, trigger event, rate/fixed) · `commission_entries` (unique `(rule, case)` → no double pay; reversed on refund/cancel) · `attendance_events` (idle lock, break 10/15/30/60, overdue-break notified once, tab-dedupe key).

### 2.11 Ops & platform
`calendar_events` (single row edited from card and calendar; `external_ids`) · `reminders` (unique `(event, offset)`) · `tasks` · `notifications` (unique `dedupe_key`) · `alerts` (rule, subject, state, dedupe) · `conversations/members/messages` (internal chat) · `mail_threads/messages` · `channel_messages` (whatsapp/telegram/meta; `status draft|queued|sent|delivered|failed`, provider id) · `outreach_campaigns/companies/contacts` · `agreements` / `agreement_versions` (snapshot JSON + rendered PDF hash; signed copy) · `import_jobs/rows` · `export_jobs` · `integrations` (provider, status, secret_ref, last_ok_at) · `sync_cursors` · `audit_events` · `outbox_events` · `ai_runs` / `ai_tool_calls` / `ai_approvals` · `settings` · `feature_flags` · `legacy_archive_*` (empty at launch).

## 3. Core ERD

```mermaid
erDiagram
  legal_entities ||--o{ candidates : issues
  candidates ||--o{ service_cases : has
  candidates ||--o{ passports : has
  candidates ||--o{ family_members : has
  candidates ||--o{ documents : owns
  documents ||--o{ document_versions : versions
  service_cases ||--o{ employer_applications : submits
  service_cases ||--o| visa_procedures : visa
  service_cases ||--o{ stage_events : history
  service_cases ||--o| financial_agreements : prices
  employers ||--o{ worker_requests : needs
  worker_requests ||--o{ worker_request_lines : lines
  worker_request_lines ||--o{ jobs : published_as
  jobs ||--o{ employer_applications : for
  employers ||--o{ employer_applications : receives
  agencies ||--o{ candidates : sources
  agencies ||--o{ agency_closure : tree
  guest_links ||--o{ selection_requests : produces
  selection_requests ||--o| reservations : approved_into
  reservations ||--o{ disclosure_grants : later_gates
  financial_agreements ||--o{ payment_milestones : schedules
  financial_agreements ||--o{ transactions : settled_by
  transactions ||--o| receipts : evidences
  transactions ||--o{ journal_entries : posts
  journal_entries ||--o{ journal_lines : balanced
```

## 4. State machines (each persisted as workflow rows; guards in code)

**Case / recruitment (common spine; routes add/skip stages)**
`registered → documents_required ⇄ ready_to_apply → applied(submitted) → waiting_employer_review → [interview_scheduled → interview_completed] → accepted | rejected → documents_preparation → documents_submitted → contract_received → [work_permit_submitted → waiting_work_permit → permit_approved|rejected] → ready_for_visa → visa_submitted → waiting_visa ⇄ additional_docs → visa_approved|visa_refused → waiting_arrival → travel_booked → arrived → started_working → completed`; side exits `on_hold`, `withdrawn`, `cancelled` (reason mandatory) + authorised `reopen`.

**Colour token per stage kind** (labels always shown as text too): `neutral`(registered) · `info`(ready, scheduled, preparing, waiting_arrival) · `success`(submitted, accepted, documents_submitted, contract, permit/visa approved, travel booked, arrived, started) · `success-strong`(completed) · `warning`(waiting_*) · `attention`(documents required, additional docs, on_hold) · `danger`(rejected, refused, withdrawn, cancelled). *Overdue* is a badge, not a stage.

**Employer application**: `draft → submitted(green) {employer_response: awaiting→accepted|rejected} → … → withdrawn|cancelled`. Draft/upload/failed-send never = submitted.

**Reservation**: `pending → reserved → released|expired` ; `pending → declined`. Only `pending → reserved` needs `owner`.

**Transaction**: `pending → confirmed → reversed(by linked reversal)`; **no edit after confirmed**.

**Payment status (derived, not stored)**: unset(grey) · unpaid(grey) · scheduled(blue) · partial(orange) · overdue(red) · paid(green) · credit/refund(purple).

## 5. Key constraints that make the business rules unbreakable

| Rule | Mechanism |
|---|---|
| One person once | unique `(issuing_country, number_hash) WHERE is_current` + duplicate-review queue for soft signals |
| No duplicate application | unique `(case_id, employer_id, job_id)` |
| One primary application | partial unique index `WHERE is_primary` |
| Selected twice ⇒ one request | unique `(guest_link_id, candidate_id, line_id)` + idempotency key |
| No overbooking / double reserve | `FOR UPDATE` on line row + exclusion constraint on active reservations |
| Reservation by owner only | trigger checks `approved_by` has role `owner` at write time |
| Balanced journal | deferred constraint trigger per entry/currency |
| Receipt only for confirmed money | `receipts.transaction_id` FK + trigger `status='confirmed'` |
| Posted history immutable | triggers deny UPDATE/DELETE on confirmed `transactions`, posted `journal_*`, signed `agreement_versions`, `stage_events`, `audit_events` |
| Duplicate payment | unique `transactions.idempotency_key`; webhook event id unique |
| Commission once | unique `(rule_id, case_id)` |
| Expiry alert once | unique `(document_id, threshold)` on `alerts` |
| Reminder once | unique `(event_id, offset)` |
| Agency cycles | closure-table trigger rejects `ancestor = descendant` insert |
| Parent ≠ implicit access | no query joins `agency_closure` for authorization except via `agency_scope_grants` |
| Concurrent edit | `version` optimistic lock → 409 with server value for merge UI |

## 6. Index plan (initial)

Trigram: candidate names (AR + Latin), phone_norm, email; B-tree composites for scope columns `(department_id, assignee_user_id, stage_id)`; `stage_events(subject_id, at)`; `transactions(agreement_id, status)`, `(payer, paid_on)`; `notifications(user_id, read_at)`; `audit_events(subject_type, subject_id, at)` + BRIN on `at`; GIN on `jobs` FTS; partial indexes on `archived_at IS NULL`. Every list endpoint ships with its `EXPLAIN` in the PR (perf gate, see `08`).

## 7. Counting rules (dashboard)

`unique_candidates = COUNT(DISTINCT candidate_id)` under the actor's scope; `applications = COUNT(employer_applications)`; every tile stores its **filter definition**; clicking opens the list using the *same* function that produced the count (shared query builder) so numbers and lists cannot disagree. Gender tiles: `All = Male + Female + Unknown`.

## 8. Retention & erasure (to be fixed by legal review)

Per `document.kind` retention policy table; erasure workflow produces a dependency preview; finance/signed records kept under legal retention with personal fields minimised; every deletion/anonymisation audited.

## 9. Albania I-Form mapping (S6)

| Form item | Source column(s) | Notes |
|---|---|---|
| 1 Name/Surname | `candidates.given_names/family_name` | as printed in passport |
| 2 CV · 3 Diploma, reference letter · 4 Passport scan | `documents(kind=cv|diploma|reference_letter|passport)` | latest *clean, reviewed* version |
| 4 Photo 47×36 mm | `documents(kind=photo)` | render crop `36w×47h` mm @ ≥300 dpi (C-03 confirm) |
| 5/6 Father / Mother name | `family_members(relation=father|mother)` | four separate fields (given + family each) |
| 7/12 Mobile / E-mail | `candidate_contacts(scope=personal)` | omitted on designated outputs only |
| 8/15/16 Children | `family_members(relation=child)` + `in_care` | count derived |
| 9 Home address | `candidates.address` | |
| 10 / "previous entries" | `albania_entries` | count derived |
| 11/13/14 Other visas / refusals | `visa_history` | last-3-years filter in render |
| 17 Spouse | `family_members(relation=spouse)` | name, family name, DOB, birthplace |
| Last visa copy | `documents(kind=visa)` latest | |
