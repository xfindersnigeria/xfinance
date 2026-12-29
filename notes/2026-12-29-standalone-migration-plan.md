# Moving a client (Hunslow first) from the shared SaaS to their own standalone server

Status 2026-12-29. Decisions agreed: the server is **entirely the client's**; we help with migration and setup; files (Cloudinary) move to **their** account; we keep the SaaS copy read-only for **one month**, then delete it. Legacy (billing-exempt) plan ships first; the move comes later and we must be ready for it.

## 1. Where we are (honest readiness)

| Piece | State |
|---|---|
| Standalone runtime (tenant locked to one group, plan limits and module gates bypassed, container migrates + seeds + creates the group on first start) | Ready |
| Updates (Watchtower on `:stable`, per-client image tags via the deploy workflow) | Ready |
| Whole-database backup/restore (`scripts/backup.sh`) | Ready, but dumps the *whole shared DB* — never hand this to a client |
| **Export one group's data from the SaaS** | **Missing** |
| **Import it into a standalone database** | **Missing** |
| **Verification report (source vs destination)** | **Missing** |
| File (Cloudinary) transfer | Missing (manual, see 4) |
| Standalone licence check (`LICENSE_KEY` exists in the env template, nothing validates it) | Missing |

## 2. What we hand the client: "What we need from you"

Infrastructure
- A Linux server (Ubuntu 22.04+), 4 GB RAM / 2 vCPU / 40 GB disk minimum (8 GB recommended), Docker + Docker Compose installed, root or sudo access for the setup call.
- Open ports 80/443; a domain or subdomain they control (e.g. `books.hunslow.com`) with the DNS A record pointed at the server; permission for us to request the TLS certificate (Let's Encrypt) or their own certificate.
- Off-server backup target (S3-compatible bucket, or a second server) and who owns restores.

Accounts and secrets (they create, they keep, they give us only what setup needs, over a secure channel — never email or chat)
- **Cloudinary account** (free tier is fine to start): cloud name, API key, API secret.
- **Email**: either their own SMTP (host, port, user, password, from-address) or a ZeptoMail/transactional-email account. Existing SMTP passwords are encrypted with a key that does not travel, so they will re-enter them once.
- A **named technical contact** and a **named business decision-maker**, a cutover window they accept (we recommend a weekend evening, ~2–4 hours), and a freeze on data entry during it.
- Confirmation of who their admin users are (their logins and passwords are carried over unchanged; nobody has to reset).

From us to them
- The deployment guide, the `.env` template filled in with everything except their secrets, the generated app secrets (JWT/cookie/encryption keys — generated fresh on their server, not copied from ours), and a written update and support policy (section 6).

## 3. What we must build before the move (about 2–3 days)

1. **Group exporter** (read-only). Reads from one REPEATABLE READ snapshot so it never blocks or slows the live system. Walks the Prisma schema (not a hand-kept list, so it cannot go stale): every model carrying `groupId` (~70 of 88) plus child tables that hang off a parent (invoice items, opening-balance items, journal lines…), in foreign-key order. Writes NDJSON per table plus a manifest (schema version = last migration name, row counts, per-table checksums, ledger totals).
2. **Shared reference tables**: modules, actions, permissions, account types, subscription modules. Their ids differ between servers and roles/permissions point at them. Plan: export them with the group so ids line up, and first confirm the standalone seeders update existing rows by key instead of adding duplicates (must be verified, not assumed).
3. **Group importer**. Refuses unless the target is empty and migrated to the *same* schema version as the manifest. Loads in one transaction in FK order, keeps the original ids, sets `DEFAULT_GROUP_ID` implicitly (single group). Skips: subscription/payment/billing tables (standalone has no plans), `PasswordResetOtp`, audit-log optional.
4. **Verifier**: per-table counts, checksum of amounts, account balances vs ledger, trial balance debits = credits, invoice/bill balances, user count, latest posting dates. Output is a one-page report we send to the client for sign-off.
5. **Rehearsal**: restore a copy of production data locally, run exporter → fresh standalone container → importer → verifier. Repeat until the report is clean. Test the rollback (SaaS untouched, so rollback = leave DNS where it is).
6. Small items: licence validation (or an explicit decision to defer), a "read-only mode" switch for one group during cutover, and confirming nothing in the app stores absolute SaaS URLs inside data (email templates, stored links).

Impact on the current system: none. The exporter only reads; nothing is changed in the shared database until the last step (deletion after the month).

## 4. Cutover runbook (T = cutover evening)

- **T-14 days**: client delivers section 2 items; we stand up their server, run first-boot, confirm login on a blank instance. Rehearsal export/import with real data, verifier report clean; client sees the rehearsal copy and confirms a few known figures (a trial balance, a customer balance).
- **T-3 days**: re-run rehearsal on fresh data; agree the window; tell their users.
- **T-1 hour**: set the group read-only on SaaS (banner to users); drain the job queue (no pending posting/email jobs).
- **T**: final export → import → verifier report → client spot-checks (trial balance, bank balances, last invoices, a PDF, an email) → switch DNS (or their chosen domain) → watch logs; first real transactions posted by them.
- **Files**: Cloudinary assets live under `groups/{groupId}/...`. Copy them into their Cloudinary account keeping the same public ids (Cloudinary Admin API / a one-off script), then verify counts; logos/PDF attachments checked in the app.
- **T+1 to T+30 days**: SaaS copy stays read-only (their old login shows "moved to <new address>"); daily check that nothing writes to it; client confirms in writing they are happy.
- **T+30 days**: take a final encrypted backup of their group's data, give it to the client, then delete their data from the SaaS (database rows, Cloudinary folder, backups older than our retention) and send written confirmation.

## 5. Risks to watch

- Schema drift: SaaS may be on a newer migration than the client image. Export manifest records the migration; importer refuses mismatches. Rule: promote the same build to their `:stable`/pinned tag before cutover.
- Timezone/dates: ledger dates are the documents' own dates (Goal 29); verify posting dates survive the round-trip.
- Float money columns (kobo): compare with tolerance 0.005, not equality.
- Queued jobs / Redis: nothing durable lives there, but drain before export.
- Staff passwords: carried over as bcrypt hashes; `requirePasswordChange` unchanged.

## 6. Updates after they are standalone (what we promise, and how it works)

How updates reach them
- Their server runs Watchtower watching a **tag we control**. Default is `:stable`; a client we want to hold back is pinned to a **per-client tag** (`workflow_dispatch` → `client_tag`).
- We promote to `:stable` only after a build has run on the SaaS for about a week without incident. Clients can choose "auto" (Watchtower, nightly) or "manual" (they run `docker compose pull && docker compose up -d` when they approve).
- On every container start the entrypoint runs `prisma migrate deploy`, then the idempotent seeders. A failed migration stops the container instead of serving a half-migrated database.

Rules we follow so updates are safe
- **Backup before every update**: nightly `pg_dump` on their server plus an automatic pre-update dump (add this to the standalone compose; today it is manual).
- **Additive migrations only** (expand → deploy → contract in a later release), so an older image started against a newer database does not break; this also makes rollback to the previous image safe.
- **Release notes per promotion** (what changed, any `npm run backfill:*` they must run — those are listed in CLAUDE.md and the standalone guide), and the backfills run from the container, not by hand-editing the database.
- **Support window and contact**: severity levels, response times, and a standing monthly check-in for the first three months.
- **Version visibility**: expose the running build/migration version in the app footer or an admin page so support can tell at a glance what a client runs.

If a client wants to stay on an old version: pin their tag; we only guarantee data-compatibility and security fixes for versions we list as supported.

## 7. Legacy plan (shipped before this move)

A superadmin can put any group on the hidden **Legacy** plan from Groups → ⋮ → "Make legacy (free)": every module, unlimited users and entities, never expires, never shown a payment option, and their admins cannot change the plan. Lifting it is an API call (`PATCH subscription/groups/:id/billing-exempt {exempt:false}`). It is a stepping stone: on standalone the subscription tables are simply not used.
