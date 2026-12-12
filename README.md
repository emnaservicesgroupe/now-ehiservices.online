# Globe Bridge Solutions — Recruitment, Visa & Accounting Platform

> **Status: Phase 0 (analysis & planning) complete. No application code yet.**
> This repository currently holds the analysis, architecture, security design, roadmap and requirements matrix for a **brand-new** platform (public site + staff CRM + candidate/agency/employer portals). The legacy CRM is a reference only and is never touched.

## Read in this order

| # | Document | What it answers |
|---|---|---|
| — | [`docs/SUMMARY_AR.md`](docs/SUMMARY_AR.md) | ملخص بالعربية للأستاذ محمد: ماذا تم، القرارات، المطلوب منك |
| 01 | [Master requirements & analysis](docs/01_MASTER_REQUIREMENTS.md) | Sources, business rules (BR-xx), **conflicts found (C-xx)**, gaps, NFRs |
| 02 | [System architecture](docs/02_SYSTEM_ARCHITECTURE.md) | ADRs, modules, request pipeline, file/media pipeline, load balancing, resource budget |
| 03 | [Database schema](docs/03_DATABASE_SCHEMA.md) | Entities, constraints that enforce the rules, state machines, I-Form mapping |
| 04 | [RBAC matrix](docs/04_RBAC_MATRIX.md) | Roles, scopes, delegation, field-level control, agency hierarchy |
| 05 | [Security architecture](docs/05_SECURITY_ARCHITECTURE.md) | JWT/MFA/sessions, threat model, defensive review programme |
| 06 | [UI/UX design system](docs/06_UI_UX_DESIGN_SYSTEM.md) | Tokens (contrast measured), status colours, RTL, responsive, Stitch use |
| 07 | [**Implementation roadmap**](docs/07_IMPLEMENTATION_ROADMAP.md) | Phases P0–P9, deliverables, exit gates, risks |
| 08 | [Testing strategy](docs/08_TESTING_STRATEGY.md) | Pyramid, acceptance scenarios A1–A11, finance regression pack |
| 09 | [Deployment guide](docs/09_DEPLOYMENT_GUIDE.md) | Verified Hostinger facts, Docker + Traefik LB, release, backup/restore |
| 10 | [Open decisions](docs/10_OPEN_DECISIONS.md) | What the owner must decide/provide, with proposed defaults |
| 11 | [Requirements matrix & status](docs/11_IMPLEMENTATION_STATUS.md) | Every requirement → phase → test → status |
| 12 | [Local build plan](docs/12_LOCAL_BUILD_PLAN.md) | The owner's local prompt against what is built |
| — | [Local delivery pack](docs/delivery) | Report, acceptance matrix, security findings, test results, runbook, decisions log, what needs the owner |

## What is built and verified (see [`docs/11`](docs/11_IMPLEMENTATION_STATUS.md) for the exact status of every requirement)

| Area | Where | Verified by |
|---|---|---|
| Money, permissions, RLS database, auth + sessions + MFA, candidates, employers + employer applications (status machine, history, primary), job orders + public job list, candidate photo + Albania I-Form download, website-inquiry API, public application form API (drafts, files, server-side completeness), candidate documents | `packages/*`, `apps/api` | 346 automated tests on a real PostgreSQL (`pnpm test`) |
| Staff CRM (AR/EN, RTL, responsive): login, forced MFA, dashboard, candidates, employers, employer applications with colour-coded statuses and history, jobs, duplicate review and reversible merge, calendar with reminders, owner-only reassignment with history, back to results with previous/next, website inbox with Inside Albania routing and approval, employer requests with one active reservation per candidate, interviews and employer documents, partner agencies with follow-ups, partner price rules with a saved price per application, double-entry ledger with approval, posting, reversal and trial balance, invoices, credit notes, supplier bills and payments with allocation | `apps/crm` | 223-check real-browser suite incl. accessibility (`pnpm e2e`) |
| Public website (AR/EN, RTL, static, SEO) with a working contact form and a step-by-step application form (saved draft, files, server-side checks) → CRM inbox | `apps/web` | same suite |
| Docker images, Traefik load balancer, hardened Compose stack | [`infrastructure/docker/`](infrastructure/docker) | bundles run natively in production mode (`pnpm verify:bundle`); Compose security properties asserted (`pnpm verify:compose`). **Images themselves not yet built — no Docker daemon in the authoring sandbox.** |

**Local delivery (2026-12-12):** 473 unit/API/database tests and 257 browser checks pass on a real PostgreSQL; nothing is deployed. Start with [`docs/delivery/LOCAL_IMPLEMENTATION_REPORT_AR.md`](docs/delivery/LOCAL_IMPLEMENTATION_REPORT_AR.md) and [`docs/delivery/LOCAL_RUNBOOK_AR.md`](docs/delivery/LOCAL_RUNBOOK_AR.md).

Run everything locally: `pnpm install && pnpm build:apps && TEST_DATABASE_URL=<superuser url> pnpm e2e` (see [`docs/09`](docs/09_DEPLOYMENT_GUIDE.md) for deployment).

## Proposed stack (pending owner sign-off of ADR-001…013)

Next.js (App Router) + Tailwind · NestJS modular monolith · PostgreSQL 17 (+PgBouncer, RLS) · Redis/BullMQ · MinIO/S3 private storage · ClamAV · FFmpeg · Traefik load balancer · Docker Compose · pnpm/Turborepo · Vitest/Playwright/k6.

## Next step

Answer the 🔴 items in [`docs/10_OPEN_DECISIONS.md`](docs/10_OPEN_DECISIONS.md) (VPS occupancy, sizing, staging, offsite backup, Inside-Albania account, I-Form template, tourist-checklist route). Then Phase 1 (foundation) starts, ending with a clean-checkout bootstrap and the RBAC isolation tests.

## Ground rules

Synthetic data only · no secrets in git · no live sends, DNS/mail changes, purchases or production deploys without explicit authorisation · every feature labelled *verified / implemented-but-unverified / blocked*.
