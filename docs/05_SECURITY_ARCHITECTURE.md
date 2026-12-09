# 05 — Security Architecture (defensive design & review plan)

Scope: design controls and a **defensive-only** review programme (static/dependency/secret/config checks, authorization regression tests, backup/restore review). No exploitation, offensive scanning, credential collection or external penetration testing (S1 §11). No compliance certification is claimed.

## 1. Assets & trust boundaries

| Asset | Sensitivity | Where |
|---|---|---|
| Passport/ID scans, parents' names, DOB | Very high (PII/identity) | MinIO `private/`, `passports`, `family_members` |
| Candidate videos | High | MinIO, sanitized renditions for employers |
| Financial ledger, prices, margins | High | Postgres `finance` |
| Credentials, JWT keys, provider tokens | Critical | secret store / env files, never git |
| Audit log | Integrity-critical | append-only table |

Boundaries: Internet ⇄ Traefik · Traefik ⇄ apps · apps ⇄ data network (internal only) · worker ⇄ external providers (egress allow-list) · user content ⇄ everything (**untrusted**).

## 2. Authentication

| Item | Design |
|---|---|
| Passwords | Argon2id (m=64 MiB, t=3, p=1 baseline; benchmarked on the VPS), breach-list check, no composition rules theatre, min 12 chars. |
| MFA | **Mandatory for Owner/Admin/Finance/Visa roles**; TOTP + WebAuthn; hashed single-use recovery codes. Step-up MFA for: permission change, price override, payment confirm, disclosure approve, export of PII, integration secret change. |
| Sessions | Server-side `sessions` row per device; refresh token = opaque 256-bit, stored hashed, **rotated every use**, reuse ⇒ whole family revoked + alert; idle 30 min (staff) / absolute 12 h; remember-device only for non-privileged. |
| JWT | Access token only, **EdDSA (Ed25519)**, 10 min, claims: `iss`, `aud` (per app), `sub`, `sid`, `jti`, `iat`, `exp`, `tv` (token_version). **No permissions in the token** — authorisation always re-evaluated server-side. `kid` header + key rotation (overlap window); JWKS served privately to services. Reject `alg:none`/HS*. |
| Cookies | `HttpOnly; Secure; SameSite=Lax` (`__Host-` prefix), CSRF double-submit/origin check on state-changing routes; separate cookie names per app host. |
| Revocation | Session revoke + `jti` denylist (Redis, TTL = token TTL) + `token_version` bump; checked on every request. Privileged revoke effective ≤ 1 s. |
| OTP (candidate/partner) | 6-digit, 10 min, single-use, ≤ 5 attempts, resend cooldown 60 s, per-target + per-IP limits; **OTP proves control of a contact only — not identity or document validity** (S2 §8). |
| Invitations | Signed, single-use, expiring, bound to e-mail; owner approval queue for agency/employer portals (registration ≠ access). |
| Recovery | Reset link single-use 30 min; admins need MFA reset by owner with second-person confirmation. |
| Candidate tracking | File number alone never grants access; verified OTP/portal login required. |

## 3. Authorization
See `04_RBAC_MATRIX.md`. Key properties: deny-by-default; scope predicate in every query; RLS defence-in-depth with a non-bypass DB role; field masks by serializer allow-list; AI/MCP act as the invoking user.

## 4. Threat model (STRIDE-oriented, top risks)

| # | Threat | Control | Test |
|---|---|---|---|
| T1 | **Broken object-level auth** (BOLA/IDOR) on candidates, documents, finance | UUIDv7 IDs *plus* scope predicate; 404 not 403 for out-of-scope; opaque object keys | Route×role matrix, enumeration test |
| T2 | Cross-agency / sibling leakage via search, counts, exports, chat, notifications | single scope function; tests on every channel | leak suite |
| T3 | Mass assignment (`parent_id`, `owner`, `is_primary`, price) | DTO allow-lists, no ORM `update(body)` | fuzz DTO test |
| T4 | Privilege escalation via delegation | ⊆ rule, re-check at use, step-up MFA | delegation tests |
| T5 | Employer de-anonymisation (names in video audio/frames, filenames, captions, metadata, error text, timing) | sanitized copy or exclusion; metadata stripped; opaque refs; human identifier review gate; consent record | guest-view test + manual review checklist |
| T6 | Malicious upload (polyglot, macro, zip bomb, SVG/HTML XSS) | MIME sniff vs extension, size/page limits, ClamAV, image re-encode, PDFs rendered server-side to images for preview, `Content-Disposition: attachment`, separate download origin | upload tests (EICAR in CI) |
| T7 | Stored/DOM XSS in chat, notes, CMS | React escaping, strict CSP (nonce), sanitiser for rich text, no `dangerouslySetInnerHTML` outside vetted component | lint rule + tests |
| T8 | SSRF via Drive/link import, webhooks, AI fetch | egress allow-list in worker, URL fetch through a hardened fetcher (block RFC1918/link-local/metadata, redirects capped) | SSRF unit tests |
| T9 | Prompt injection through CV/e-mail/Telegram/web content | content = data; tools allow-listed; no tool can send/share/pay/delete/change permissions without human approval; structured outputs; output never executed | injection corpus test |
| T10 | Webhook forgery/replay (WhatsApp, payment, Drive) | HMAC/signature verify, timestamp window, event-id unique | replay test |
| T11 | Double posting / race on money & reservations | idempotency keys, unique constraints, `FOR UPDATE`, serializable where needed | concurrency tests |
| T12 | CSV/Excel formula injection in exports | prefix `'` for cells starting `= + - @ \t \r`; XLSX typed cells | export test |
| T13 | Brute force / credential stuffing / OTP abuse | Traefik + Redis rate limits per IP/account/target, lockout with alerting | rate-limit tests |
| T14 | Secrets in logs/repo | log redaction allow-list, gitleaks in CI + pre-commit, no secrets in images | CI gate |
| T15 | Supply chain | lockfile, pinned base images by digest, `pnpm audit`/OSV, Dependabot, SBOM, minimal containers (non-root, read-only FS) | CI gate |
| T16 | Backup theft / loss | encrypted backups (age/gpg), offsite credentials separate, **restore drills** | restore test |
| T17 | Insider misuse | audit of sensitive reads (passport view, export), step-up MFA, quarterly access review | audit tests |
| T18 | Clickjacking/open redirect | `frame-ancestors 'none'`, allow-listed redirects | header tests |

## 5. Data protection

- **Transport**: TLS 1.2+ at Traefik (HSTS preload-ready after staging proof), internal network not routable; DB TLS between api and pgbouncer optional but recommended.
- **At rest**: full-disk encryption on VPS if offered (verify), MinIO SSE, app-level encryption of passport/ID numbers (envelope; keys outside DB), encrypted offsite backups.
- **Minimisation**: AI/OCR providers receive only the document pages needed; a per-provider data-processing record is stored; passport pages go to a provider **only** with configured permission + purpose + user authority (S1 §9). Default OCR adapter = local.
- **Logs**: structured; redaction list covers passport no., ID no., phone, e-mail, tokens, `Authorization`, document names; request bodies never logged.
- **Retention/erasure**: see `03` §8; legal review before go-live.
- **Cross-border**: provider region recorded per integration; disclosed in privacy notice (owner/legal text).

## 6. HTTP & browser hardening

CSP (nonce, `default-src 'self'`, no inline script, `frame-ancestors 'none'`), `X-Content-Type-Options`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` minimal, COOP/CORP, CORS allow-list per app host, `Cache-Control: private, no-store` on authenticated responses, `X-Robots-Tag: noindex` on `crm.`, portals and draft/preview routes, `robots.txt` + sitemap only for public jobs/pages.

## 7. Files & media

Opaque keys · private bucket policy deny-all except API role · pre-signed GET ≤ 5 min · upload to quarantine prefix · scan → promote · derivative-only for employer view · HLS segment URLs ≤ 60 s · signed download audited when it is a sensitive class · virus-scan status shown on the card; unscanned never downloadable.

## 8. AI & MCP safety

- Provider abstraction (OpenAI/Anthropic) with **server-side keys**, per-agent budget, usage log, emergency disable switch (feature flag).
- Agent identity = the invoking user; tools = intersection of agent allow-list and user permissions.
- Sensitive actions (external share, send, payment, deletion, permission change, verified-identity change) are **proposals** → human approval (`ai_approvals`), with step-up MFA where applicable.
- Remote MCP: OAuth 2.1/PKCE per user; narrow scopes (`candidate:draft`, `candidate:upload_link`), no admin tools; Owner screen shows connections, last use, test, **revoke**.
- Draft + file transfer: if the external client cannot send the original, MCP returns a short-lived (≤ 15 min) upload link bound to that draft **and** user; else it points to authenticated CRM intake and reports honestly (S1 §9).
- Evidence states displayed: *original stored → extraction completed → review pending → verified*.

## 9. Defensive review programme (per phase gate)

1. **Static**: ESLint security rules, Semgrep (OWASP rules), TypeScript strict, SQL-injection lint (no string-built SQL).
2. **Dependencies & secrets**: OSV/`pnpm audit`, license check, gitleaks, container image scan (Trivy — *scan only*).
3. **Configuration**: Traefik/headers/CSP checks, Docker bench for config (non-root, caps dropped, read-only FS), Postgres roles/RLS verification script.
4. **Authorization regression**: fixture-based allow/deny tests for every role/scope across list, direct URL, search, count, export, file, chat, AI.
5. **MFA/session lifecycle** tests (rotation reuse, revoke, idle/absolute timeouts).
6. **Upload validation** tests incl. EICAR (test string, harmless).
7. **Backup/restore review** — restore into an isolated stack, row counts + checksums + finance reconciliation.
8. **Findings register** (`docs/SECURITY_FINDINGS.md`): ID, severity, status, fix commit, verification test. Fixes are verified on staging only; never on live data.

## 10. Incident basics
Runbook stub: detect (alerts) → contain (revoke sessions/integration keys, feature-flag kill switches) → preserve (audit/log snapshot) → recover (restore procedure) → notify (owner + legal decision on regulator/data-subject notices) → postmortem. Contacts and decision rights to be filled by owner (D-18).
