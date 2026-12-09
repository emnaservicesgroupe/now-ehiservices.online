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
| 11 | [Requirements matrix & status](docs/11_IMPLEMENTATION_STATUS.md) | Every requirement → phase → test → status (all *Not Started*) |

Infrastructure reference (design only): [`infrastructure/docker/compose.reference.yml`](infrastructure/docker/compose.reference.yml).

## Proposed stack (pending owner sign-off of ADR-001…013)

Next.js (App Router) + Tailwind · NestJS modular monolith · PostgreSQL 17 (+PgBouncer, RLS) · Redis/BullMQ · MinIO/S3 private storage · ClamAV · FFmpeg · Traefik load balancer · Docker Compose · pnpm/Turborepo · Vitest/Playwright/k6.

## Next step

Answer the 🔴 items in [`docs/10_OPEN_DECISIONS.md`](docs/10_OPEN_DECISIONS.md) (VPS occupancy, sizing, staging, offsite backup, Inside-Albania account, I-Form template, tourist-checklist route). Then Phase 1 (foundation) starts, ending with a clean-checkout bootstrap and the RBAC isolation tests.

## Ground rules

Synthetic data only · no secrets in git · no live sends, DNS/mail changes, purchases or production deploys without explicit authorisation · every feature labelled *verified / implemented-but-unverified / blocked*.
