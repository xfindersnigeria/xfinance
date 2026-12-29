# Moving a client (Hunslow first) from the shared SaaS to their own standalone server

Status 2026-12-29: **tooling built and rehearsed locally** (section 8); a rehearsal on a copy of the real Hunslow data is still to do before the date is fixed. Decisions agreed: the server is **entirely the client's**; we help with migration and setup; files (Cloudinary) move to **their** account; we keep the SaaS copy read-only for **one month**, then delete it. Legacy (billing-exempt) plan ships first; the move comes later and we must be ready for it.

## 1. Where we are (honest readiness)

| Piece | State |
|---|---|
| Standalone runtime (tenant locked to one group, plan limits and module gates bypassed, container migrates + seeds + creates the group on first start) | Ready |
| Updates (Watchtower on `:stable`, per-client image tags via the deploy workflow) | Ready |
| Whole-database backup/restore (`scripts/backup.sh`) | Ready, but dumps the *whole shared DB* — never hand this to a client |
| Export one group's data from the SaaS | **Built** (`scripts/group-migration.ts export`) |
| Import it into a standalone database | **Built** (`import`) |
| Verification report (source vs destination) | **Built** (`verify`) |
| File (Cloudinary) copy into the client's account | **Built** (`scripts/copy-cloudinary.ts`) |
| Freeze one group during the move | **Built** (read-only flag) |
| Nightly backup + update after backup, version visible | **Built** (standalone compose, `GET /api/v1/version`) |
| Standalone licence check (`LICENSE_KEY` is in the env template, nothing validates it) | **Deliberately deferred**, see 7b |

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

## 3. What had to be built before the move (now done, see section 8)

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
- **T-1 hour**: set the group read-only on SaaS (`PATCH group/:id/read-only {readOnly:true}` as superadmin; their users can read but not write, with a clear message); wait ~15 s for it to take effect; drain the job queue (no pending posting/email jobs).
- **T**: final export → import → verifier report → client spot-checks (trial balance, bank balances, last invoices, a PDF, an email) → switch DNS (or their chosen domain) → watch logs; first real transactions posted by them.
- **Files**: Cloudinary assets live under `groups/{groupId}/...`. Copy them into their Cloudinary account keeping the same public ids (Cloudinary Admin API / a one-off script), then verify counts; logos/PDF attachments checked in the app.
- **T+1 to T+30 days**: the SaaS copy stays read-only (their address now points at the new server, so only we can reach the old copy); client confirms in writing they are happy.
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

## 7b. Licence check: deferred on purpose

`LICENSE_KEY` exists in the standalone env template but nothing validates it. We decided not to block the first move on it: the client owns their server and the relationship is contractual. If we want enforcement later, the simplest version is a signed licence file checked at start-up (client id, expiry, signed with our private key; public key in the image) that shows a warning banner, never locks data. Revisit before the second standalone client.

## 8. Tooling (built 2026-12-29) and exact commands

All commands run from `apps/api` (inside the API container on each side: `docker compose exec api ...`). `DATABASE_URL` is whichever database you are pointing at.

**On the SaaS (source), read-only:**
```bash
npm run group-migration -- plan   --group hunslow                     # which tables are this group's / children / shared; review once
npm run group-migration -- export --group hunslow --out /tmp/hunslow  # manifest.json, data/*.ndjson, cloudinary-assets.txt
```
The export takes one database snapshot, changes nothing, and never includes billing tables, password-reset codes, or the SMTP password (blanked: the client re-enters it).

**On the client's new server (target), after its first start has migrated the database to the same build:**
```bash
# copy the export folder to the server, then
npm run group-migration -- import --dir /tmp/hunslow --wipe --rewrite-cloud <oldCloudName>=<theirCloudName>
npm run group-migration -- verify --dir /tmp/hunslow    # run this BEFORE users start; it must say VERIFIED
docker compose restart api                              # seeders run again; verified to change nothing
```
`import` refuses unless the schema version matches, the export files are intact, and the target has no entities (a fresh install). It replaces everything in that database in one transaction, keeps all ids, and prints nothing destructive unless `--wipe` is given. `verify` compares row counts and a content hash of every table, checks every foreign key resolves, and compares ledger totals (debits, credits, account balances) with the source. Report goes to `verify-report.json` for client sign-off.

**Files (needs the client's Cloudinary keys in the environment):**
```bash
npm run copy:cloudinary -- --list /tmp/hunslow/cloudinary-assets.txt          # preview
npm run copy:cloudinary -- --list /tmp/hunslow/cloudinary-assets.txt --apply  # copies; safe to re-run
```

**Rehearsed (local Postgres 16, two seeded databases):** classification found 4 shared reference tables (modules, actions, permissions, account types) and 7 child tables; after import the shared-table ids equal the source's, and re-running the standalone seeders afterwards creates no duplicates and changes no ids (the only extra row is the global admin role template, expected). Tamper test: a changed balance is caught. Automated in `group-migration.integration.spec.ts`.

**Rehearsed on Hunslow's real data (2026-12-29, restore of the production backup, local only):**
- Size: 81 tables, 5,848 rows (20 entities, 2,441 accounts, 802 ledger rows, 401 journals, 249 expenses, 918 audit rows, 5 users), whole shared database 21 MB. **Export 2 s, import 1 s, verify 1 s.**
- Result: `VERIFIED: 81 tables identical, 0 broken links, ledger totals equal`, straight after import **and again after restarting the standalone seeders**. An independent SQL comparison (counts, per-account balance hash, user email+password-hash hash) agreed. The target held no other group, no subscription and no SMTP password.
- Ledger: debits = credits = 6,986,367,300.09; account balances sum 5,310,200,473.58 (identical on both sides).
- The standalone API booted on the migrated database with no `DEFAULT_GROUP_ID`: "tenant locked to group Hunslow", public branding (colour, logo with the rewritten Cloudinary account) served, login endpoint rejecting a wrong password.
- Files: 4 Cloudinary files in total (logo, entity logos, login background) — a trivial copy.
- Real-data findings, now fixed and covered by the test suite:
  1. 367 of Hunslow's audit rows were written by a platform superadmin who is not part of the group; those user ids would have been broken links on the new server. The export now sets such optional references to NULL, records them in `manifest.json` (`nulledReferences`), and stops with an explanation if a *mandatory* reference would dangle.
  2. Ledger totals compared as floats differed in the last digit because rows are summed in a different order; totals are now compared exactly (as decimals).
  3. Shared reference tables (e.g. 280 permissions the standalone seeders add, which production never had) are verified as "every exported row still present", so a restart does not make verification fail.
- Note for the client conversation: audit entries will no longer show *which platform engineer* acted on their data in the past (names dropped, entries kept).

**Still to do before the real date:** repeat the rehearsal on a fresh backup a few days before cutover (data will have grown), and do one dry run on the client's actual server.

## 9. File storage: Cloudinary today, R2 later (note only)

The app uses **Cloudinary only** (`apps/api/src/fileupload/fileupload.service.ts`; paths `groups/{groupId}/...`; stored as `{publicId, secureUrl}` JSON in the data, 48 places read `secureUrl`). Nothing S3/R2 exists in the code.
If we switch to Cloudflare R2 (cheaper egress, S3 API): (1) put a storage interface behind `FileuploadService` (upload/delete/url), (2) store a provider-neutral key plus build the public URL from config instead of persisting full `secureUrl`s (or keep `secureUrl` and rewrite on migration), (3) one-off copy of existing files (the same list-and-copy approach as `copy-cloudinary.ts`) and a URL rewrite like the import's `--rewrite-cloud`, (4) per-client credentials already work the same way (their bucket). Cloudinary-specific features in use today are only upload/delete (no transformations found in the upload path), so the switch is mostly mechanical. Decision deferred; this is the plan if we need it.
