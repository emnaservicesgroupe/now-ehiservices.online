# 04 — RBAC, Scopes, Delegation & Field Control

Goal: every staff member gets **their own view**, a controlled **common view**, and every capability can be **granted, delegated and revoked** with an audit trail — enforced in the API, the SQL scope layer and PostgreSQL RLS, never only in the UI.

## 1. Model

```
Actor (user)
 ├─ Roles            → bundles of permissions (resource:action)
 ├─ Scope grants     → WHICH records (all | entity | branch | department | team | assigned | created | agency subtree | explicit record)
 ├─ Field policies   → WHICH columns per classification (public / internal / pii / identity / financial / cost / margin / salary)
 └─ Delegations      → time-boxed, ⊆ delegator's authority, revocable, audited
Decision = Permission(action) ∧ Scope(record) ∧ FieldMask(columns) ∧ not Revoked ∧ not Expired
Default = DENY
```

- **Permission** = `resource:action`, e.g. `candidate:view`, `candidate:update`, `candidate:export`, `case:assign`, `application:submit`, `visa:confirm_decision`, `reservation:approve`, `disclosure:approve`, `price:change`, `payment:register`, `payment:confirm`, `refund:approve`, `document:download`, `document:approve`, `media:view_sensitive`, `ai:use`, `ai:execute_tool`, `integration:manage`, `user:manage`, `permission:manage`.
- **Scope kinds**: `all` · `entity` · `branch` · `department` · `team` · `assigned` (case assignee/owner) · `created` · `agency_own` · `agency_subtree` (only through explicit parent→child grant) · `shared` (explicit record/view grant) · `record`.
- **Common view ("Shared workspace")** = saved views + records shared via `scope_grants(kind=shared)`; owner defines which candidates/agencies/jobs/tasks/docs/conversations are shared with whom; each share is audited and revocable.
- **Own view ("My workspace")** = `assigned ∪ created` for that user, nothing else.

## 2. Implementation contract

| Layer | Mechanism | Test |
|---|---|---|
| API | `@Authorize('candidate:update')` guard + resource loader that calls `can()` with the *record* | route-matrix test enumerates every route × role |
| Query | `scopeFilter(actor, 'candidate')` returns SQL predicate; mandatory in repositories (type-level) | grep-test: no unscoped selects |
| DB | RLS policies on scoped tables using `app.actor_id` + materialised actor scope set (`actor_scope` temp view) | RLS test connects as app role and tries cross-scope reads |
| Fields | `project(entity, actor)` serializer allow-lists; denied fields **absent**, not null | snapshot per role per resource |
| Search/Counts | same predicate inside `COUNT`, FTS, facet queries | count == list.length property test |
| Export/Report | job stores actor + frozen scope; re-checks at generation and download | export-leak test |
| Files | signed URL minted after `can('document:download', version)`; key opaque | direct-object-URL enumeration test |
| Realtime/AI/MCP | channel = user; AI tools run **as the user**, tool allow-list ∩ user permissions | AI-scope test |

**Delegation rule** (`grant.permissions ⊆ grantor.effective_permissions` ∧ `grant.scope ⊆ grantor.scope`) is checked on create **and re-evaluated at use** (if the grantor loses authority, derived grants die). Max chain depth 1 unless the owner explicitly allows more.

**Immediate revocation**: privileged session kill = set `sessions.revoked_at` + Redis denylist `jti` + bump `users.token_version`; max propagation ≤ access-token TTL (10 min) *and* every API call checks the denylist (≤ 1 s).

## 3. Default roles (S1 §3, S2 §4, S5 §20)

| Role | Default scope | Highlights |
|---|---|---|
| **Owner / Super Admin** | all | Assignment, shared views, delegations, **final reservation**, pricing, protected disclosure, permission management. MFA mandatory. Break-glass account sealed offline. |
| Administrator | entity (delegated by owner) | Everything except owner-only actions; cannot elevate own permissions. |
| Department Manager | explicit department/team | Reassign within department, review queues, team dashboards. |
| Recruitment Manager | department | Assign recruiters, approve intake conversion if delegated. |
| Recruiter / Staff | assigned ∪ created ∪ shared | Create/manage own candidates & agencies; submit to employers; register **advances only if delegated**; cannot change prices. |
| Inside-Albania Officer | configured routing target | Prepare Inside-Albania applications; owner approves conversion. |
| Visa Officer | assigned visa procedures | Start/advance visa; **confirm official decision** only with `visa:confirm_decision`. |
| Accountant | explicit finance scope | Register/confirm payments per grant; reports; **no** videos/ID docs by default. |
| Finance Manager | finance scope + approvals | Corrections, refunds approve, payroll. |
| Read-only Auditor | explicit read scope | No writes, no downloads unless granted; audit log access. |
| Agency Owner | own agency | Own candidates, statements; can create sub-agencies **only with delegated grant**. |
| Agency Employee | own agency, per membership | Submissions per permission. |
| Sub-agency | own node only | Never sees parent (unless granted) or siblings. |
| Employer user | own company, approved scope | Own jobs, selection requests, **video-only** catalogue; later disclosures per grant. |
| Candidate | own file | Verified access beyond file number; own stages, documents, appointments, balance, receipts. |
| Guest (link) | single link | Video-only, expiring, revocable. |
| AI Agent | the invoking user's authority minus tool limits | Never gains admin by being an agent. |

## 4. Capability matrix (✔ allowed · ◐ only within scope/if granted · — denied)

| Capability | Owner | Admin | Dept Mgr | Recruiter | Visa Off. | Accountant | Auditor | Agency | Employer | Candidate |
|---|---|---|---|---|---|---|---|---|---|---|
| View candidates | ✔ | ◐ | ◐ | ◐ own/assigned | ◐ assigned | — | ◐ read | ◐ own agency | — (opaque video only) | ◐ self |
| Create candidate | ✔ | ✔ | ✔ | ✔ | — | — | — | ◐ if enabled | — | self-register |
| Edit identity (verified fields) | ✔ | ◐ with reason | — | — | — | — | — | — | — | — |
| Submit to employer | ✔ | ✔ | ◐ | ◐ own | — | — | — | — | — | — |
| Change stage | ✔ | ✔ | ◐ | ◐ allowed transitions | ◐ visa stages | — | — | — | ◐ accept/reject own apps | — |
| **Confirm visa decision** | ✔ | ◐ delegated | — | — | ◐ granted | — | — | — | — | — |
| Create guest link | ✔ | ◐ | ◐ | ◐ if granted | — | — | — | — | — | — |
| **Approve reservation** | **✔ only** | — | — | — | — | — | — | — | — | — |
| Approve disclosure | **✔ only** | — | — | — | — | — | — | — | — | — |
| See employer cost / margin | ✔ | ◐ finance grant | — | — | — | ◐ | ◐ read | — | — | — |
| See agency selling price | ✔ | ◐ | — | — | — | ◐ | ◐ | ◐ own | — | — |
| Change price / override | ✔ | ◐ delegated | — | — | — | ◐ delegated | — | — | — | — |
| Register advance | ✔ | ✔ | ◐ | ◐ if delegated | — | ✔ | — | — | — | — |
| Confirm payment | ✔ | ◐ | — | — | — | ◐ | — | — | — | — |
| Approve refund / correction | ✔ | ◐ | — | — | — | ◐ finance mgr | — | — | — | — |
| Export | ✔ | ◐ | ◐ | ◐ own | — | ◐ | ◐ | ◐ own | — | — |
| Manage users/roles | ✔ | ◐ below own level | — | — | — | — | — | ◐ own agency users | ◐ own company users | — |
| Use AI / MCP | ✔ | ◐ | ◐ | ◐ | ◐ | ◐ | — | — | — | — |
| View audit log | ✔ | ◐ | — | — | — | — | ✔ | — | — | — |

## 5. Field-level control (classification → who sees)

| Class | Fields (examples) | Visible to |
|---|---|---|
| `public` | job title, city, salary range of *published* jobs | everyone |
| `opaque` | candidate reference ("Candidate 024"), profession, experience, availability, approved video | employer guest/employer user |
| `contact` | personal phone/email/WhatsApp | assigned staff; **never** employer/agency portal |
| `identity` | passport no., ID no., DOB, parents | assigned staff with `identity:view`, owner; employer only via disclosure grant (named fields) |
| `financial_sale` | agency/candidate selling price | owner, finance, the paying agency (own) |
| `financial_cost` / `margin` | supplier & recruiter cost, margin | owner, finance only; **never** agency/employer/candidate/AI-unless-finance-scope |
| `salary` | staff pay | owner, payroll, the employee (self) |
| `internal_note` | notes, rejection internals | staff with `note:view`; never portals |

Applies equally to: JSON APIs, PDF/Excel/CSV exports, e-mails/WhatsApp text, search snippets, notifications, audit views and AI context.

## 6. Agency hierarchy matrix

| Actor ↓ / Target → | Own node | Direct child | Deeper descendant | Parent | Sibling | Other agency |
|---|---|---|---|---|---|---|
| Agency Owner (no grant) | ✔ manage | — | — | — | — | — |
| Agency Owner **with** `agency_scope_grant(child, read)` | ✔ | read only | per grant depth | — | — | — |
| Sub-agency | ✔ own | — | — | — | — | — |
| Owner (company) | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Staff who created the agency | ✔ (auto-assigned) | ✔ if assigned | ✔ if assigned | — | — | — |

- Create sub-agency: needs `agency:create_child` grant from the owner; depth cap configurable (default 3; owner confirms D-09).
- Move node: owner only; rejects cycles & cross-scope moves; stable IDs; `agency_transfers` history; open follow-ups reassigned *without exposing old data*.
- Sensitive agencies (`restricted=true`) are invisible to non-authorised staff even inside their department.
- Agency-sourced comms always resolve to the agency's verified official contact; `recipient_override` requires `comms:override_recipient` + reason + audit (BR-41).

## 7. Duplicate-disclosure rule

Matching runs *outside* the actor's scope (so duplicates are detected) but the response is reduced to a fixed message + an owner-queue ticket. The matched record's name, owner, agency, counts and timing are never returned (timing-equalised response).

## 8. Permission lifecycle

Create role → assign (valid_from/to) → delegate (⊆) → review (quarterly access-review report) → revoke (instant) → leaver: disable account ⇒ sessions killed ⇒ open work moves to owner queue ⇒ history untouched (BR-51). All changes emit `security_events` and appear in the owner's *Staff & roles* screen.

## 9. Required authorization tests (excerpt — full list in `08`)

- T-RBAC-01 Staff A cannot see Staff B's candidate via list, direct URL, search, count, export, AI, file URL, chat attachment, notification text.
- T-RBAC-02 Agency created by A is assigned to A; B cannot see it; A cannot reassign to B.
- T-RBAC-03 Sub-agency cannot read sibling or change `parent_id` via request body (mass-assignment).
- T-RBAC-04 Employer never receives name/contact/price in any field, filename, header or error of any response.
- T-RBAC-05 Delegate > own authority → 403; revoke parent → derived grants stop at next request.
- T-RBAC-06 Reservation approval by non-owner (including Administrator and a forged client flag) → 403; competing owner approvals → exactly one wins.
