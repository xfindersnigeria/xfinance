# Project: XFinance — Agent Instructions

## What This Project Is
A multi-tenant Finance and Accounting SaaS built with NestJS (apps/api/) 
and Next.js (apps/web/). It supports two deployment modes: SaaS and Standalone.


## CRITICAL — Read This First
Before making ANY changes, read the architecture document:
  ARCHITECTURE.md (at project root)

This document contains all agreed decisions. Every change must align 
with it. Do not deviate without asking first.

## Project Structure
xfinance/
├── apps/
│   ├── api/          # NestJS API
│   └── web/          # Next.js frontend
├── deploy/
│   ├── saas/
│   └── standalone/
├── scripts/
└── ARCHITECTURE.md

## Tech Stack
- Backend: NestJS, Prisma, PostgreSQL, Redis, Socket.IO
- Frontend: Next.js
- Storage: Cloudinary
- Deployment: Docker, GHCR, GitHub Actions

## Deployment Modes (core concept)
The app runs in two modes controlled by DEPLOYMENT_MODE env var:
- `saas` → multi-tenant, subdomain routing, super admin active
- `standalone` → single client, DEFAULT_GROUP_ID env, no super admin

## Current State
The codebase is production-ready with full SaaS and standalone deployment support:
- DEPLOYMENT_MODE switching in TenantService (saas / standalone)
- groupId on all 32 major Prisma models, non-nullable, indexed
- Super admin routes guarded by DeploymentModeGuard; subscription gates bypassed in standalone
- Cloudinary uploads scoped to `groups/{groupId}/...`
- Dockerfiles for API (node:24-slim, Chromium/Puppeteer) and web (node:24-alpine, standalone output)
- Production docker-compose files in deploy/saas/ and deploy/standalone/
- GitHub Actions pipeline: parallel image builds → push to GHCR → auto-deploy to SaaS on push to main
- Standalone clients auto-update via Watchtower watching :stable tag

## Feature Development Conventions

### Backend Pattern (NestJS)
- Every endpoint must have: JWT guard + RolesGuard + DeploymentModeGuard
- groupId always sourced from controller via getEffectiveGroupId(req) —
  never looked up via DB unless in a background job, BullMQ processor,
  seeder, or script where no req object exists
- All new Prisma models must have groupId as plain String column
  with @@index([groupId]) — populated at insert time from controller
- If a DB lookup fetches other fields AND groupId is needed, add
  groupId to the existing select — never add a separate lookup
- On create operations where record ID is needed before DB insert
  (e.g. for Cloudinary path), pre-generate using createId() from
  @paralleldrive/cuid2 and pass to prisma.create({ data: { id: ... } })
- Response format: { data, message, statusCode }
- Errors via NestJS built-in HttpException

### Cloudinary Rule (critical)
- All uploads must use fileuploadService.buildAssetPath() —
  never pass a raw folder string to uploadFile()
- Path structure: groups/{groupId}/entities/{entityId}/{category}
- groupId for the path always comes from controller via
  getEffectiveGroupId(req) — never from a DB lookup
- For create operations where record ID does not exist yet,
  pre-generate using createId() from @paralleldrive/cuid2

### Frontend Pattern (Next.js)
- Pages live in: apps/web/src/app/(dashboard)/[feature]/page.tsx
- API calls via: apps/web/src/services/[feature].service.ts
- Components in: apps/web/src/components/[feature]/
- Use existing shadcn components before creating new ones
- All API errors handled with toast notifications

### Server-Side API Call Pattern
All server-side fetches (layouts, page.tsx, server components)
must derive the URL from request headers — never hardcode:

  const protocol = headersObj.get("x-forwarded-proto") || "http";
  const host = headersObj.get("host");
  const url = `${protocol}://${host}/backend${path}`;

This works because Nginx sets x-forwarded-proto and host headers
in production, and Next.js rewrite handles it in local dev.

### Client-Side API Call Pattern
Browser fetch calls use relative URLs only:
  fetch('/backend/auth/whoami')
Next.js rewrite (dev/Docker) or Nginx (production) handles routing.
Never use absolute URLs in client-side fetch calls.

### WebSocket Pattern
Use getWebSocketUrl() which derives from window.location.host
in the browser and NEXT_PUBLIC_WS_URL as fallback for localhost.
WebSocket connects to /{namespace} — routed by Nginx in production.

### Currency & Typography
- Amounts: `fmtAmount(amount, sym)` with `sym = useEntityCurrencySymbol()`
  from `lib/api/hooks/useCurrencyFormat.ts` — never a local formatter
- When porting a reference design, take its layout/functionality only;
  keep the app's fonts and existing component styles (no `font-mono`,
  uppercase/tracking labels, or new type scales)

### Figma to Code
- Match spacing and layout exactly
- Use existing color tokens from tailwind.config — no hardcoded colors
- Mobile first — all screens must be responsive
- Always check existing components before creating new ones

## Key Design Decisions

### Subscription Gating
In standalone mode, all subscription feature gates must return true automatically.
Check DEPLOYMENT_MODE in the subscription/permission service before evaluating
any plan-based access. No subscription records, plan management UI, or upgrade
prompts are needed in standalone mode. Menu items and modules are unlocked purely
based on user permissions in standalone.

## Server Environment Files

These files are gitignored and must be created manually on each server before running docker compose.

### deploy/saas/.env
Contains the compose variable substitutions for the SaaS stack:
```
DB_NAME=xfinance
DB_USER=postgres
DB_PASSWORD=<strong-random-password>
```

### Full app env files (SaaS server only)
The full application env files must also be created manually on the SaaS server:
- `apps/api/.env` — all NestJS env vars (gitignored)
- `apps/web/.env` — all Next.js env vars (gitignored)

### deploy/standalone/.env
The only .env file standalone clients need — covers both compose variable
substitutions and the full app configuration. See `deploy/standalone/.env.example`
for all required values.

None of these files are ever committed. Use the corresponding `.env.example`
files as templates.

## Standalone Deployment Checklist

Steps required for every fresh standalone setup before the app is usable:

1. Set `DEPLOYMENT_MODE=standalone`, `STANDALONE_GROUP_NAME` and
   `STANDALONE_GROUP_EMAIL` (optionally `STANDALONE_ADMIN_PASSWORD`) in the
   environment, then start the container. **Nothing else is run by hand**:
   `apps/api/scripts/docker-entrypoint.sh` applies `prisma migrate deploy`, runs
   the (idempotent) seeders in order — permissions, admin-role template, modules,
   account types — and creates the group + first admin with
   `standalone-setup.ts --if-empty`, then starts the app. Any failure stops the
   container instead of starting on a half-migrated database. Updates are just
   `docker compose pull && docker compose up -d`.
   - The modules seeder matters: `getAvailableModules()` returns
     `prisma.module.findMany()` in standalone mode, so an empty modules table
     means blank menus even though access is granted.
   - `DEFAULT_GROUP_ID` is **optional**: when unset, `TenantService` uses the one
     group in the database (refuses to guess if there are several). No group id
     is copied anywhere. The admin password is random and printed once unless
     `STANDALONE_ADMIN_PASSWORD` is set. SaaS is untouched — the same entrypoint
     just starts the app (the pipeline migrates).
6. If migrating an existing deployment onto the statutory-deduction seeding
   added in Goal 21, backfill default deductions onto all existing entities:
   `npm run backfill:statutory-deductions` (from `apps/api/`, idempotent, safe
   to re-run — new entities get these seeded automatically on creation).
7. If migrating an existing deployment onto the payroll journal-posting added
   in Goal 22, run, **in this order** (both idempotent, safe to re-run; new
   entities get all of this automatically on creation):
   `npm run backfill:payroll-accounts` (from `apps/api/`; adds the
   PAYE/Pension/NHF/NHIS/Other-Deductions Payable accounts to every group's
   chart and every entity), then `npm run backfill:statutory-deductions`
   (links each entity's statutory deductions to its new payable accounts —
   must run after the accounts exist, or the links are silently skipped with
   a warning and approval postings will fail to balance).
8. If migrating an existing deployment onto the fixed-asset categories added in
   Goal 23, run `npm run backfill:asset-categories` (from `apps/api/`,
   idempotent — skips any entity that already has asset categories; new
   entities get the defaults automatically on creation).
9. If migrating an existing deployment onto Goal 25 (tax/email settings, POS,
   standard accounts), run from `apps/api/`, **in this order** (both idempotent):
   `npm run backfill:sales-setup` (COGS 5140 account + default tax settings per
   entity), then `npm run backfill:standard-accounts` (the client's 44 standard
   accounts + 5280 subcategory; skips accounts an entity already has).
10. If migrating an existing deployment onto Goal 28 (posting fixed assets and
   depreciation to the ledger), run `npm run backfill:asset-accounts` (from
   `apps/api/`, idempotent, after `backfill:asset-categories`): adds the 1260
   Office Equipment & Computers account and links each default-named category to
   its asset account. New entities get this automatically.

11. If migrating an existing deployment onto the transaction-date fix (Goal 29), run
   `npm run backfill:transaction-dates` (from `apps/api/`) to preview, then
   `npm run backfill:transaction-dates -- --apply`. Idempotent.

## Settings Module — Conventions

### Settings backend folder: `apps/api/src/settings/`
Each settings sub-feature lives in its own subfolder, registered in `app.module.ts`.
Existing subfolders: `organization/`, `config/`, `department/`.
Route prefix convention: `settings/<feature>` (e.g., `settings/department`, `settings/payroll/statutory-deductions`).

### Department (COMPLETE — both ends)
- Prisma model `Department` with groupId, entityId, status enum, `employees Employee[]` relation, `supplyIssueHistory SupplyIssueHistory[]`
- Employee model has optional `departmentId String?` + `dept Department? @relation(onDelete: SetNull)`
- Migration: `20260416000000_department_model`
- Backend CRUD at `settings/department` — controller, service, DTO, module all in `apps/api/src/settings/department/`
- Frontend: `apps/web/components/features/user/settings/department/` — index, DepartmentForm, DepartmentColumn, DepartmentActions
- Service: `apps/web/lib/api/services/settingsService.ts` (shared settings service)
- Hook: `apps/web/lib/api/hooks/useSettings.ts` (shared settings hook)
- Mounted inside `Organization.tsx` below `<OrganizationForm />`

---

### C. Other Settings Pages (product, purchases, sales, setupConfig)

Frontend components exist for these but backend endpoints may not. These were NOT in scope — do not work on them unless asked.

---

## Completed Goals

- [x] **Goal 1** — Add DEPLOYMENT_MODE switch to NestJS TenantService
- [x] **Goal 1.5** — Folder restructure done (apps/api and apps/web); backfill groupId on all existing DB rows (migration `20260410150000_backfill_group_id`)
- [x] **Goal 2** — groupId added as plain String column (no Prisma relations, indexed) to all 32 major Prisma models; promoted to non-nullable (migration `20260410145246_make_group_id_non_nullable`); all service create calls updated; TSC exit 0
- [x] **Goal 3** — `RolesGuard` throws `NotFoundException` (404) in standalone for superadmin-only routes; `SubscriptionService` gates (`hasModuleAccess`, `getAvailableModules`, `checkUserLimit`, `checkEntityLimit`, `checkTransactionLimit`, `checkStorageLimit`) early-return allowed/true in standalone; TSC exit 0
- [x] **Goal 4** — Restructure Cloudinary uploads to `groups/{groupId}/...` path; `buildAssetPath()` added to `FileuploadService`; all 12 `uploadFile()` callers updated; groupId passed from controller (no DB lookup)
- [x] **Goal 4b** — Cleanup: removed all pure-groupId entity DB lookups added during Goal 2 from 13 service files; controller passthrough pattern applied throughout; `journal-posting.createJournalEntry` left (BullMQ exception); TSC exit 0
- [x] **Goal 5** — Dockerfiles for API (node:24-slim + Chromium/Puppeteer via apt-get) and web (node:24-alpine, standalone output, build-time ARGs for API_URL and ENABLE_REWRITE)
- [x] **Goal 6** — deploy/saas/docker-compose.yml, deploy/standalone/docker-compose.yml (with Watchtower), scripts/backup.sh, deploy/standalone/.env.example, deploy/standalone/README.md with Nginx config
- [x] **Goal 7** — .github/workflows/deploy.yml: parallel api+web builds → :latest + :sha → auto-deploy to SaaS on push; manual trigger for :stable and per-client tags
- [x] **Goal 8** — deploy/standalone/ folder complete with .env.example and README
- [x] **Goal 9** — Department model + full CRUD (backend + frontend); Employee.departmentId relation; migration `20260416000000_department_model`; mounted in Organization settings page
- [x] **Goal 10** — Store inventory restock/issue: RestockForm + SingleIssueForm per-row in StoreInventoryTable; RestockHistoryTable switched from mock data to real API; IssueHistoryTable page-state bug fixed; restock service now validates supply + updates quantity in transaction; bulkCreate issue now handles department/project ID resolution (was TODO comment); restock controller extracts restockedBy from auth user
- [x] **Goal 11** — Payroll deductions CRUD: `StatutoryDeduction` + `OtherDeduction` Prisma models with enums; `Account.statutoryDeductions` back-relation; migration `20260417000000_deductions_and_disabled_modules`; full backend CRUD at `settings/payroll/statutory-deductions` and `settings/payroll/other-deductions`; both registered in app.module.ts; TSC exit 0
- [x] **Goal 14** — Bank reconciliation fully wired: Prisma migration `20260417130000_bank_reconciliation` adds `BankReconciliation`, `BankStatementTransaction`, `BankReconciliationMatch` models + `BankReconciliationStatus` enum + `clearedInReconciliationId` on `AccountTransaction`; 5 new backend endpoints (`GET /reconciliations`, `GET /reconciliations/active`, `PUT /reconciliations/draft`, `POST /reconciliations/complete`, `POST /reconciliations/import`); frontend wired to real data — `ReconciliationPage` uses `useActiveReconciliation`; both panels load/save real state; book panel can post to GL (`POST /banking/accounts/:id/transactions`); CSV import parses and returns transactions; draft/complete uses `PUT`/`POST` with full-state payload; completed reconciliation marks book txs as cleared via `clearedInReconciliationId`; `AddBookTransactionModal` created; summary logic: `statementBalance = statementEndingBalance (fixed)`, `bookBalance = sum(checked book txs)`, `difference = statementBalance − bookBalance`

- [x] **Goal 13** — Admin dashboard Phase 1: group-scoped analytics backend (`GET /analytics/group/dashboard` — KPIs, monthly trend, entity performance) + frontend wired (`useAdminDashboard` hook, AdminStatsGrid, RevenueAndProfitTrendChart, EntityPerformanceChart all use real data with 5-min cache); ConsolidationStatusChart + FXImpactSummaryCard remain mock pending schema additions (see TODO below)

- [x] **Goal 24** — Reports completion + payroll/tax fixes (2026-09-18).
  - **Report export (all reports):** one `POST /reports/export?format=pdf|csv` renders a table payload the page builds from its on-screen data. PDF goes through the existing `PdfService` with a new generic `pdf/templates/report.hbs` (payslip styling, entity/group logo + brand colour resolved server-side, `landscape` option added to `PdfService.generate`); CSV follows the payroll/PAYE server-built CSV pattern (UTF-8 BOM for Excel, raw numbers, formula-injection guard). Frontend: `lib/reports/export-types.ts`, `useExportReport`, `ReportExportButtons` (Print = PDF in a new tab, Export = PDF / Excel CSV) wired into all 27 entity reports and all group reports — previously every Print/Export button had no handler.
  - **Entity reports:** added Cash Flow Forecasting, Movement of Equity, Sales Tax Summary, Tax Liability (`GET reports/cash-flow-forecasting|movement-of-equity|sales-tax-summary|tax-liability-report`). Sales by Salesperson hidden (`HIDDEN_REPORT_KEYS` in `ReportsColumn.tsx`) — no salesperson in the data model. Fixed broken `supplies-inventory-report` link. Fixed Payable Summary / Aged Payables / Vendor Balances reading bill payments from `PaymentRecord` (never written) instead of `PaymentMade` — every bill showed fully unpaid.
  - **Group reports** (were a static mockup): `apps/api/src/reports/group/` — `GroupCurrencyService` presents everything in the group primary currency, converting each entity (Settings.baseCurrency → Entity.currency) with `GroupCurrency.exchangeRate` (units per 1 base, so base = amount ÷ rate, current rate). An entity with no rate is **excluded with a warning** (never treated 1:1). Endpoints (admin/superadmin only via RolesGuard): `GET reports/group/context|profit-and-loss|balance-sheet|cash-flow-statement|entity-comparison|cash-flow-forecast`, all reusing the entity `ReportsService` methods per entity. Frontend: categorised list + `@admin/reports/[key]` route with Consolidated P&L / Balance Sheet / Cash Flow / Financial Position, Entity Revenue / Profitability / Expense Comparison, Group Cash Flow Forecasting (`components/features/admin/group-reports/details/`). No eliminations (no intercompany data yet).
  - **Intercompany temporarily hidden:** menu via `HIDDEN_GROUP_MODULE_KEYS` in `apps/api/src/menu/menu.service.ts`; group report via `HIDDEN_GROUP_REPORTS` in `GroupReportsColumn.tsx`. To restore: remove `'intercompany'` / `'intercompany-transactions'` from those lists and redeploy (menu + whoami caches expire in 5 min); the intercompany report page still needs building.
  - **Payroll:** "Post to Ledger" action (`PATCH hr-payroll/payroll/:id/post`) for Approved batches that never posted (approved before Goal 22) or failed. The approval posting job is now idempotent (claims the batch with a guarded `updateMany` inside the posting transaction), so re-posts, retries and duplicate jobs can never write a second journal. Mark as Paid now lists all Cash & Cash Equivalents accounts (not only bank accounts) and shows the entity currency.
  - **Sales tax:** was hardcoded 10% (invoices/receipts; receipt edit silently zeroed it; invoice detail page recomputed 10% client-side; receipt form showed no tax at all while the server added 10%). Now per-document `taxRate` (migration `20260918000000_sales_tax_rate`: `Invoice.taxRate`/`Receipt.taxRate` added and backfilled to 10 where tax > 0; `Settings.taxRate` Int→Float so 7.5% works), defaulting to Settings > Sales "Default Sales Tax Rate"; applies to taxable items (receipts: plus free-text lines). Shared logic in `src/sales/sales-tax.util.ts`.
  - **Known data issues found (not fixed):** Jaycee Foods' ledger has an unbalanced bank posting (ref `BCH/112025`, Cr ₦135,000 vs Dr ₦45,000) so its balance sheet is out by ₦90,000; `BankingService.addTransaction` still allows single-sided entries (no offset account) and moves `Account.balance` opposite to the ledger row for withdrawals; `Account.balance` has drifted from the ledger on VAT 2140-01 and two bank accounts. Reports read the ledger, so they are consistent with each other.

- [x] **Goal 25** — Delivery tidy-ups (2026-09-18). Full reference: `notes/2026-09-18-tax-email-pos-orders.md`. Migrations `20260919000000_tax_email_orders_free_text`, `20260919010000_store_item_service_price`; backfills `backfill:sales-setup` then `backfill:standard-accounts` (both idempotent).
  - **Settings → Tax** (`src/settings/tax/`): old-UI parity — config switches (taxCalculation/taxInclusive/compoundTax/reverseChargeVat on `Settings`), TaxRate/TaxGroup(+TaxGroupRate, ordered)/TaxExemption/TaxJurisdiction CRUD. One default rate (mirrored to `Settings.taxRate`). All tax maths in `src/sales/sales-tax.util.ts` (`resolveDocumentTax`, `computeDocumentTotals`, `effectiveGroupRate`, `splitNetRevenue`); documents store `taxRate`/`taxName`/`taxInclusive`; invoice + receipt posting credit revenue with net (total − tax) so inclusive pricing balances. Frontend: shared `components/local/shared/TaxSelect.tsx` (+ `useDefaultTax`) on invoice/receipt/bill/POS forms, `lib/tax/totals.ts` mirrors the server.
  - **Settings → Email** (`src/settings/email/`, `src/email/`): per-entity SMTP (`EmailSettings`, password AES-256-GCM via `SMTP_ENCRYPTION_KEY`/`COOKIE_SECRET`) else platform ZeptoMail on the entity's behalf with Reply-To (`EntityMailerService`); editable templates (`EmailTemplate`, defaults in `email-templates.ts`); `DocumentEmailService` sends invoice/payment-confirmation/receipt/reminder/statement; `EmailSchedulerService` crons (reminders 08:00 daily, statements 07:00 on the 1st) claim `InvoiceReminderLog`/`CustomerStatementLog` rows before sending — register the scheduler in EmailSettingsModule ONLY. `POST sales/invoices/:id/send` takes `{to?}`; `POST sales/receipts/:id/email {to}`.
  - **POS / Orders / Online store** (`src/product/orders/`): `Order`/`OrderItem`; `POST orders/pos-checkout` = guarded stock decrement + InventoryMovement + Completed receipt (lines carry `ReceiptItem.storeItemId`/`costPrice`) + order in one transaction, then the existing receipt posting job (now also Dr COGS 5140-01 / Cr Inventory 1130-01). Online: `Entity.storeSlug`/`onlineStoreEnabled`, public `GET/POST public/store/:slug[/orders]` (tenant-scoped, per-IP rate limit) → Pending order; `PATCH orders/:id/complete` (claimed with guarded updateMany) runs the same fulfilment; `/cancel`. Store items gained GET/PUT/DELETE `:id` and images.
  - **Typed-in customers/vendors on invoices & bills**: `Invoice.customerId`, `Bills.vendorId`, `PaymentMade.vendorId` optional (SetNull) + `customerName`/`customerEmail`/`vendorName`; `src/sales/party.util.ts` presents typed-in parties in the saved-record shape; reports group them by name (`partyOf`). Deleting a customer stamps its name on its documents instead of deleting invoices.
  - **Standard accounts**: `seeders/seed-standard-entity-accounts.ts` (44 client accounts, new 5280 G&A subcategory) runs BEFORE `seedDefaultEntityAccounts` in the entity job (default seeder skips covered subcategories); skips by code or name.
  - **Fixed**: bill tax % sent as an amount; bill posting ignored discount (AP ≠ bill total); bills list ignored `vendorId`; store-items edit/delete endpoints missing; service item price saved ×100; group Create Account showed a group picker inside a group and only 10 entities. Report PDFs always landscape, A3 when > 10 columns.

- [x] **Goal 26** — Hunslow prod ledger reset (2026-11-14, one-off, no code). All transactions, journals, opening balances and account balances of the Hunslow group cleared in prod via a guarded SQL transaction after a `pg_dump` backup; accounts/entities/settings and the Demofield group untouched. Full reference: `notes/2026-11-14-hunslow-prod-clear.md`.

- [x] **Goal 27** — Draft saving + idempotent bulk import (2026-10-24, commit `b1e4436`). Bulk expense/income imports used to create rows one by one with no validation or transaction, so one bad row (e.g. an unparseable date) crashed the request half-way and a retry duplicated what was already written; users also lost the whole mapped/previewed import when a save failed or the modal closed.
  - **Server** (`apps/api/src/lib/bulk-import.util.ts`; `bulkImportExpenses` in `purchases/expenses/expenses.service.ts`, `bulkImportReceipts` in `sales/receipt/receipt.service.ts`): every row is validated up front and bad rows come back as `failed: [{row, message}]` while good rows save in one `createMany` (receipts + lines in one transaction). Idempotent with no migration: row ids are deterministic from client `importId` + stable row key (`bexp_`/`brct_` prefix), already-written ids are skipped (not re-created, not re-posted), and posting jobs go through `BullmqService.addBulkJobs` with per-row `jobId`. Response adds `importId`, `imported`, `alreadyImported`, `failed`, `importedKeys`. Tests: `lib/bulk-import.spec.ts`.
  - **Drafts** (`apps/web/lib/drafts/`): IndexedDB store keyed per user + entity + feature (7-day TTL, versioned). `useDraft` (state-based, used by the import modals) and `useFormDraft` (react-hook-form, returns `{ banner, discardDraft }`) autosave while typing and on unmount; `DraftBanner` offers Resume / Discard next time. A draft is cleared only after a confirmed successful save (`await discardDraft()`), never on close or failure. Edit mode is excluded (`enabled: !isEditMode`).
  - **Where**: `BulkExpenseModal`, `BulkIncomeModal` (rows checked client-side with `rowProblem`, partial success leaves failed rows flagged for fixing, expense account auto-matched from category + "set account for all", 200 rows rendered at a time), and the create forms for bills, invoices, receipts, manual journals, opening balances, budgets, vendors (replaced VendorsForm's hand-rolled localStorage). Convention for new create forms: wire `useFormDraft` the same way.
  - **Not covered (by design)**: payroll and attendance (server-side Draft status already), bulk-issue supplies (tied to a row selection), bank statement import (its own server-side draft).

- [x] **Goal 28** — Finish-up round (2026-12-21): Hunslow fixes, ledger posting for assets, AI-assisted import, standalone hardening. **Migrations** `20261221000000_journal_reversal`, `20261221010000_asset_ledger_posting` (NOT applied to any shared DB by the agent — apply via CI/`migrate deploy`).
  - **Shared posting helper** `accounts/ledger/ledger-post.util.ts` (`postJournalToLedger`): idempotent, balance-checked, posts on the journal date, atomic `balance: {increment}`. Manual-journal posting now uses it. Fixed along the way: stale payload balance overwritten, posted with `new Date()` not the journal date, a retried job could double-post, PATCH/DELETE on posted journals desynced the ledger (now Draft-only), unbalanced PATCH accepted.
  - **Journals**: `GET :id` returns legs (account code/name, totals); `POST :id/reverse` (reason/date) creates a swapped-lines journal linked both ways and marks the original `Reversed` (guarded claim, so only one concurrent reversal wins). Posted journals are locked — reversal is the only correction. A journal referenced by a depreciation run cannot be reversed; reversing an asset's purchase journal un-posts the asset.
  - **Opening balances**: `POST :id/correct` = reverse + re-post in one transaction; refused (nothing changed) when a new account has had later activity — post an adjusting journal instead. New opening balances post on the opening date.
  - **Assets**: Book Value + Accum. Depreciation columns; register export via the shared report PDF/CSV buttons; **monthly depreciation** (`depreciation.util.ts`: `monthlyCharge`, `accumulatedThrough`; cumulative rounding so 12 months sum exactly to the annual charge). `AssetCategory.costAccountId` (Fixed Assets account) + `Asset.journalId/postedAt`. `AssetPostingService`: purchase posting (Dr category asset account / Cr account chosen at entry, in the same transaction as the asset), `runMonth` (one journal per entity per month, Dr 5260-01 / Cr 1250-01, only ended months, unique `AssetDepreciationRun(entityId, year, month)` makes it idempotent), `@Cron('0 3 1 * *')` posts the previous month for entities with `autoPostDepreciation` — registered in `AssetModule` ONLY. Posted assets lock cost/category/date and cannot be deleted. Endpoints `POST asset/:id/post`, `GET asset/depreciation/overview`, `POST asset/depreciation/run`, `PATCH asset/depreciation/settings`, `POST asset/bulk-import` (per-row errors, deterministic ids from `importId`, optional per-asset posting). No automatic backfill of journals for existing assets — admins use the per-row "Post to ledger" action. New chart account 1260 Office Equipment & Computers; default categories carry their asset account; `backfill:asset-accounts`.
  - **AI layer** (`apps/api/src/ai/`): Gemini via REST (`GEMINI_API_KEY`, `GEMINI_MODEL`; key in header, never logged). `POST ai/map-columns` sends only headers + ≤5 **masked** sample rows (emails, long digit runs, long text redacted) and the answer is validated (real headers only, one field per header); `POST ai/extract-table` reads a PDF (sent whole — the UI shows a consent notice first) and, for statements, checks opening + rows = closing balance; 30 calls / 10 min per user; `GET ai/status` hides AI options when no key is set. The AI only suggests — the existing per-row validation and idempotent imports remain the gate. Web: `lib/import/aiImport.ts` is shared by the expense, income, statement and asset import modals (built-in header matching stays as the fallback). **Use a billing-enabled Gemini project for real client data** (free-tier inputs may be used for training).
  - **Bank reconciliation auto-match** (`lib/banking/autoMatch.ts`, local, nothing sent to AI): same amount AND direction, then date/reference/description scoring, strictly one-to-one; the old matcher ignored dates and sign.
  - **Fixes**: sidebar entity switcher is now a searchable, scrollable list; user forms load up to 500 entities (was 10).
  - **Standalone**: container start-up migrates, seeds and creates the group by itself (see the checklist); `DEFAULT_GROUP_ID` optional; random admin password. Not done: license validation.

- [x] **Goal 29** — Bank-statement import, kobo, AI suggestions (2026-12-22). **Migrations** `20261222000000_ledger_kobo`, `20261222010000_receipt_income_account` (applied by the pipeline; a verified pre-deploy backup was taken).
  - **Statement import** (`apps/web/lib/import/statementTable.ts`, `BulkStatementModal.tsx`, button "Import Statement" on a bank account page): finds the table under a letterhead/merged headings, takes money in/out from the Debit/Credit columns (never from description wording — the AI got 4/17 wrong when it did), splits glued rows, and checks every row against the running balance and opening + net = closing. Nothing is saved until the user reviews every row; saves through the existing idempotent expense/receipt bulk imports. When the rules find no table or leave problems, `POST ai/statement-layout` (masked first rows) names the heading row and column roles and the cleaner result wins (`readStatement` in `aiImport.ts`). The reconciliation import (`ImportStatementModal`) uses the same reader and review, with column mapping as the fallback.
  - **Kobo**: `Expenses.amount`, `Receipt.subtotal/tax/total`, `ReceiptItem.rate/total/costPrice`, `AccountTransaction.debitAmount/creditAmount/runningBalance`, `Account.balance` are now `Float` (double precision), no longer `Int`. Documents (invoices, bills, payments, payroll, assets) are still whole-naira. Totals and comparisons go through `lib/money.util.ts` (`round2`, `sameAmount`) — never compare summed amounts with `===`.
  - **Income account**: `Receipt.incomeAccountId` (optional, Revenue accounts only); the receipt posting job credits it instead of the default 4110/4120 accounts. Set per row in the statement import, per batch in Bulk Income.
  - **Account suggestions** (`apps/api/src/ai/account-suggest.service.ts`, `POST ai/suggest-accounts`): past postings of the same description "shape" first (no AI), then AI for the rest; the AI sees only shapes (`description-shape.util.ts`: first words, numbers dropped, at most two words after to/from, nothing after `/MOB/`), the chart and aggregated past patterns. Confidence ≥ 0.85 fills the account; lower is shown as "Review: suggested X (n%)". AI confidence is capped at 0.9.
  - **AI reconciliation matching** (`match-suggest.service.ts`, `POST ai/suggest-matches`, button "AI Match Leftovers"): the code allows only same-direction, same-amount (to the kobo), ≤60-day pairs; the AI only chooses among them; one-to-one; the user confirms in `AiMatchDialog`.
  - **Drafts**: statement review autosaves and resumes; `useDraft` now exposes `flush()` and saves on close, tab hide and unmount (previously closing within 500 ms of an edit lost it).
  - **Ledger dates**: the posting jobs for expenses, receipts, invoices, bills and payments (received/made) now date the journal and ledger rows on the document's own date (`BullmqProcessor.transactionDate`), not on the day they were posted; `postedAt` / `AccountTransaction.createdAt` still record the posting time. Rows posted before this fix are corrected with `npm run backfill:transaction-dates` (preview) then `-- --apply` (idempotent). Payroll postings still use the posting date.
  - **Fixes**: manual journals with two lines on one account were rejected with a blank "Accounts not found" (`journal.service.ts`); asset categories table has a Book Value column and a 3-dot actions menu.

- [x] **Goal 30** — Statement lines settle invoices/bills; running balance by date; dashboard dates (2026-12-23). **Migrations** `20261223000000_entity_name_unique_per_group`, `20261223010000_opening_balance_kobo`, `20261223020000_payments_kobo`.
  - **Match to invoices/bills** (`apps/api/src/banking/statement-payments.service.ts`, `GET banking/open-documents`, `POST banking/statement-payments`; UI `MatchDocumentDialog.tsx` + row types "Invoice payment" / "Bill payment" in `BulkStatementModal`): a statement line is allocated across one or more open invoices (money in) or bills (money out) instead of being booked as new income/expense (which double-counted revenue already invoiced). One `PaymentReceived`/`PaymentMade` per document, posted by the existing `post-payment-journal` / `post-payment-made-journal` jobs; a line's payments share one reference. Idempotent: payment ids/numbers derive from importId + row key + document. Allocations may not exceed the line or the amount still owed (to the kobo); any leftover of a line is booked as income/expense via the existing bulk imports (`<key>~rest`). `PaymentReceived.amount` and `PaymentMade.amount` are now Float. Not done: invoice+bill netting in one line; auto-match in reconciliation does not pair one statement line with a group of payments (ticking the book rows by hand reconciles fine, the difference is total-based). Test: `statement-payments.integration.spec.ts`.
  - **Running balance** is computed on read in transaction-date order (`accounts/account-transaction/ledger-order.util.ts`, used by both transaction lists); the value saved at posting time follows posting order and is no longer shown. Same-day rows: balance-raising first.
  - **Opening balances keep kobo**; entity names unique per group (was global); dashboard expense totals use `Expenses.date` (were `createdAt`); the dashboard result is cached 5 min, clear `dashboard:*` in Redis after a deploy that changes its maths.

- [x] **Goal 31** — Self-service signup, Paystack, UI pass (2026-12-28). **Migration** `20261228000000_subscription_payments`.
  - **Signup** (`apps/api/src/signup/`, public `GET public/signup/plans`, `POST public/signup`, 5/hour/IP): creates the group (unique subdomain from the name), then the existing `create-group-user` job — given a `signup` payload — creates the owner with the password they chose (no forced change), the first entity (+ its default accounts via the entity job), and the subscription on the chosen plan. A priced plan gets a real trial (`SubscriptionSettings.trialDurationDays`, 30 if unset, 0 disables): `endDate` is set so the nightly expiry job deactivates it. A plan with no price never expires. Retried jobs are idempotent. Web: `/auth/signup` (`components/local/auth/SignupWizard.tsx`), shared `AuthShell` layout also used by the restyled login and `/auth/set-password`. Test: `signup.integration.spec.ts`.
  - **Admin-created groups no longer get `Password123`**: the owner is created with an unusable random password and the email carries a 7-day one-time set-password link (`/auth/set-password?email&token`, stored hashed in `PasswordResetOtp`, redeemed through `auth/reset-password`, whose OTP length limit is now 6–128). Users invited from inside an app still get a random temporary password + forced change.
  - **Paystack** (`subscription/paystack.service.ts`, `subscription-billing.*`): `POST subscription/checkout {tierId, billingCycle}` → `SubscriptionPayment` row + Paystack transaction; Paystack returns to `/subscription?reference=` which calls `GET subscription/checkout/verify`; `POST public/paystack/webhook` (HMAC-SHA512 of the raw body, `rawBody: true` in `main.ts`) does the same on `charge.success`. Both re-verify with Paystack, check amount/currency, and apply the plan exactly once (guarded Pending→Paid claim inside the transaction): tier limits, `isActive`, `endDate` = +1 month/year (stacked on the remaining time when renewing the same plan), history row, caches refreshed. `POST subscription/upgrade` now refuses paid plans for group admins (it used to let any admin switch to any plan for free); superadmins can still assign directly. Needs env `PAYSTACK_SECRET_KEY` (without it checkout answers 503); webhook URL to register in Paystack: `https://<api host>/public/paystack/webhook` (any host: it is tenant-agnostic). Test: `subscription-billing.integration.spec.ts`.
  - **Fixes**: superadmin plan Edit crashed on plans with null price/limits (`null.toString()`); Inter font app-wide; table filter dropdowns were full-width and wrapped under the search box; nine list pages never passed `pagination` to `CustomTable` so only the first server page showed (`toPagination` helper); customer page Transactions table now shows payments with debit/credit/running balance from the statement.
  - **Legacy / billing-exempt groups** (2026-12-29, migration `20261229000000_billing_exempt`): `Subscription.billingExempt` + `SubscriptionTier.isPublic`. Superadmin Groups → ⋮ → "Make legacy (free)" (`PATCH subscription/groups/:groupId/billing-exempt {exempt}`) moves a group to the hidden **Legacy** plan (every module, `-1` = unlimited users/entities, no end date); the expiry cron skips exempt groups, checkout and the plan switch refuse them, their Subscription page shows "Legacy plan". **`-1` now means unlimited in the limit checks** (it used to block everyone; entities previously used 999). Non-public plans are hidden from signup and the group plan page. The `subscription/groups/:groupId` GET/POST/PATCH/DELETE routes are now superadmin-only (they were open to any logged-in user). Test: `legacy-plan.integration.spec.ts`.
  - **Login**: the new design shows only on the platform host (`admin.`/`www.`/`app.`/bare domain, `lib/utils/host.ts`); company hosts keep the original branded `shared/LoginForm` with no sign-up link. Plan rename onto an existing name now answers 409 (was a bare 500); superadmin dashboard caches (`subscription|dashboard|groups:superadmin:stats`) are cleared when a group is created.
  - **Standalone migration** (plan, client checklist, runbook, update policy, R2 note: `notes/2026-12-29-standalone-migration-plan.md`). Tooling: `scripts/group-migration.ts` (`npm run group-migration -- plan|export|import|verify`; tables classified from foreign keys, billing tables and secrets excluded, snapshot export, verified import; test `group-migration.integration.spec.ts`), `scripts/copy-cloudinary.ts` (copy a group's files into the client's Cloudinary under the same public ids), `PATCH group/:id/read-only` (migration `20261229010000_group_read_only`; `GroupReadOnlyInterceptor` refuses writes by that group's users, superadmins exempt), standalone compose gains nightly `backup` + Watchtower at 03:30, `GET /api/v1/version` (build commit via `GIT_SHA` build arg + latest migration). File storage is Cloudinary only (R2 switch is a noted option, not started).

- [x] **Goal 32** — Statement-import direction safety, bank transfers, entry correction (2026-12-30). Triggered by DRAGNET MARINE: four statement debits were posted as owner *contributions* (bank balance ₦89.6M too high) because the review dropdown let a row's type override the bank's debit/credit direction; the extraction itself never sets owner types (only `changeType` in `BulkStatementModal` does).
  - **Direction lock**: a row's direction comes from the statement's debit/credit column and cannot be changed; the type dropdown only offers types that agree with it, and Import is disabled while any included row disagrees (also catches old drafts).
  - **Bank transfer type** (`kind: 'transfer'` in `OwnerEntriesService.bulkImport`, `journal/bulk-owner-entries`): moves money between two of the entity's own bank accounts (Dr/Cr the two bank ledger accounts, reference `TRF`). A transfer already booked from the other bank's statement (same date, amount, accounts) is skipped and reported in `alreadyBooked`.
  - **Correct an entry** (`POST journal/:id/correct-entry`, `OwnerEntriesService.correct`; UI `CorrectOwnerEntry.tsx` in the journal detail for OWC/OWD journals): the accountant says what the bank really did (in/out), the right type and account, and a reason; the original is reversed and the right entry posted on the original date in ONE transaction. Plain **Reverse** already worked for imported expenses/receipts/journals. Tests in `ledger-flows.integration.spec.ts`.

- [x] **Goal 33** — PDF statement reading, dates, journals page, ledger export (2026-12-30). **Migration** `20261230020000_journal_module_display_name` (module "Manual Journal" → "Journal").
  - **On-device PDF reader** (`lib/import/pdfStatement.ts`): headings may be one text item per phrase ("Trans Date", "Transaction Details", "DATE POSTED") not one per word — the old reader then found no table and fell to AI, which misread dates. Now matches on the last word, accepts two date columns, takes amounts by left OR right edge, treats non-date text under a date heading as narrative, and attaches wrapped narrative to the NEAREST transaction line (above or below) instead of the previous one. Verified on real TAJ (147 rows) and Zenith (66 rows) statements: opening + rows = closing, every row chains. No web test runner exists for `lib/import`; the checks were run with a throwaway node harness (transpile + pdfjs legacy build).
  - **Dates**: `parseDate` accepts only real calendar dates (a "2026-27-01" no longer passes as a string); when a whole column is YYYY-DD-MM (AI output) it is swapped and flagged; the AI prompt now says copy dates exactly as printed. The statement review has an editable date per row (so an unreadable date can never deadlock the import).
  - **AI PDF upload**: some bank PDFs carry stray text before `%PDF-` (TAJ: 43 bytes); the server now looks for the header in the first 1 KB and strips what precedes it (was "This does not look like a PDF file").
  - **Statement review**: amounts are green with "+" for money in, red with "−" for money out.
  - **Journals page**: "Journals" with tabs Manual Journal / Journal Entries (a saved entry jumps to the list); Amount column (total debits); search matches description, entry number, status and amount (it was sent to the server, which ignored it).
  - **Correct entry** (`OwnerEntriesService.correct`) now also corrects imported **expense** (EXP) and **income receipt** (RCT) journals and offers Expense / Income as types; the expense is marked reversed / the receipt Void. Two-line journals only; a correction to expense/income creates a journal (ref `COR`), not an Expenses row.
  - **Export ledger** (`GET account-transactions/account/:id/ledger?from&to` → `ledgerStatement`; UI `components/local/shared/LedgerExportDialog.tsx`): opening balance, every row with running balance, totals and closing balance for a date range, as PDF or Excel (CSV) through the shared report export. On bank account pages (the button was dead) and chart-of-accounts account pages.

## TODO (pending data / schema additions)

- [ ] **Admin dashboard Phase 2** — ConsolidationStatusChart: replace mock with real data once a consolidation tracking concept exists in the schema (e.g. a `ConsolidationRun` model with status). FXImpactSummaryCard: replace mock once currency fields are added to invoices/transactions and an FX rates table is introduced. QuickActions: wire buttons once consolidation/FX workflows are defined.

- [x] **Goal 12** — Entity module toggle: `Entity.disabledModuleIds String[]` added; `PATCH settings/modules/menu-toggle` endpoint (finds all optional modules by menu name, updates disabledModuleIds, busts `ctx:groupId:*` + `menu:groupId:*` cache, publishes `whoami-invalidate:groupId` for real-time sidebar update); `getModulesByScope?optional=True` now returns `isMenuVisible` per entity; `MenuService.buildEntityMenu` filters out disabled modules (applies to all users incl. superadmin); frontend updated to single menu-level call (no per-module loop, no race condition)

- [x] **Goal 15** — Per-group customization (logo, theme color, login bg): `GroupCustomization` Prisma model + migration `20260420000000_group_customization` (includes data migration inserting `groupCustomization` module into Admin menu); backend `GET/PATCH /settings/customization` (protected) + `GET /public/customization` (no auth, host-header based, SSR-safe via `X-Forwarded-Host`); customization included in `whoami` response (cached 1h); `ThemeProvider` client component injects `--primary/--primary-foreground/--ring/--sidebar-primary` CSS variables from session store on every whoami change; login page fetches customization server-side → injects inline `<style>` tag (zero flash); realtime: `customization-invalidate:{groupId}` pubsub → gateway broadcasts `customization-changed` socket event → `useRealtimeSync` updates session store → CSS vars update instantly for all logged-in group members; `fileuploadService.buildAssetPath` extended with group-level `category` support (`groups/{groupId}/{category}`); hardcoded brand-color classes (`text-[#2d3a7b]`, `bg-[#3B4FEA]`, `bg-[#5D7DD4]`, `text-primary` in sidebars) replaced with `text-primary`/`bg-primary`/`bg-primary/10` etc.; Customization tab added to `@admin/admin/` route; works in both SaaS and standalone modes.

- [x] **Goal 16** — Subdomain-based login restriction: login validates host subdomain; users may only authenticate on their group's subdomain; `admin` subdomain only allows systemRole=superadmin; unknown subdomain returns 404 with clear message; frontend login page surfaces subdomain errors distinctly.

- [x] **Goal 17** — Image upload 413 fix: client-side file size validation on customization logo/loginBg uploads with human-readable max-size message; prevents 413 before hitting the server.

- [x] **Goal 18** — Group logo → customization sync: on group create/update when a logo is uploaded, also upsert `GroupCustomization.logoUrl/logoPublicId` so both use the same Cloudinary asset — one source of truth.

- [x] **Goal 19** — Entity currency → Settings.baseCurrency sync: on entity create/update when `currency` is set, upsert `Settings.baseCurrency` for that entity so entity form and config settings share one source of truth.

- [x] **Goal 20** — Audit logging system: `AuditLogInterceptor` already globally registered; improved module extraction (first 1-2 meaningful path segments, skips IDs/UUIDs); now also captures `impersonatedGroupId`/`impersonatedEntityId` from request headers; `GET /audit/logs` uses auth-context groupId (not query param), includes entity name, supports page/limit; `GET /audit/modules` returns distinct module names for filter; frontend `AuditTrail` fully wired with module/entity/action/date-range filters + clear button, pagination, detail sheet on row click showing all fields including changes JSON, IP, userAgent, impersonation context; `auditService.ts` + `useAudit.ts` hooks added.

- [x] **Goal 21** — PAYE recalculated to match the Nigeria Tax Act 2025 progressive bands (effective 2026): new `PayrollService.computeAnnualPaye()` shared helper (rent relief `MIN(20%×annualRent, 500000)` + active eligible statutory deductions reduce chargeable income *before* tiered tax bands apply) replaces three previously-diverging implementations — `getPrefillData` was applying tiered tax to raw monthly salary (no annualization), `buildDeductionBreakdown` (the one that actually produced payslip/netPay figures) skipped the chargeable-income step entirely and taxed annualized gross directly, and `getPayeReport` had the only correct version but used inconsistent FIXED_AMOUNT annualization and threshold units; all three now share one implementation. `statutoryDed` on `PayrollRecord` is now always server-computed from `buildDeductionBreakdown` (the frontend's "Statutory Ded." field became a display-only summary — editing it client-side had no effect and was misleading). `PayrollRecord.deductionBreakdown` JSON now carries a `payeDetail` block (rent relief, chargeable income, per-band tax amounts) so `payslip.hbs` renders a full itemized per-employee breakdown (each statutory/other deduction on its own line, plus a "how your tax was calculated" section) instead of one lumped "Statutory Deductions (PAYE, NHIS, Pension)" line — the old template also had a bug where "Total Deductions" only showed `statutoryDed`, ignoring `otherDed`, now fixed via a server-computed `deductionsTotal`. New idempotent seeder `seed-statutory-deductions.ts` (NHF 2.5%, NHIS 1.75%, pension 8%, PAYE tiered) hooked into the existing `create-entity-user` BullMQ job so every new entity gets these automatically instead of an admin hand-building the tiered PAYE table; `backfill-statutory-deductions.ts` seeds existing entities. Added an active/inactive `Switch` to `StatutoryDeductionForm`/`OtherDeductionForm` — the `status` column and its calculation-time filtering already existed end-to-end, but no UI could actually change it.

- [x] **Goal 22** — Payroll journal posting: approving a batch now posts a balanced double-entry journal (Dr Salaries & Wages Expense = total gross; Cr each statutory deduction's linked payable account, grouped/summed across every employee in the batch; Cr a new "Other Deductions Payable" for the lump other-deductions total; Cr Wages Payable = total net pay), and a new "Mark as Paid" action (3-dot menu, only once posting succeeds) posts Dr Wages Payable / Cr the chosen bank account. Built as two new `bullmq.processor.ts` handlers (`handlePayrollApprovalPosting`, `handlePayrollPaymentPosting`) following the project's actual live posting convention exactly (`resolveAccountMeta`/`balanceDelta`, `Journal` + `AccountTransaction` rows, `postingStatus`/`journalReference`/`errorMessage` tracking) — not `JournalPostingService`, which despite looking like the natural place for this turned out to be dead scaffolding with no live caller (its only real caller, `invoice.service.ts`, has the call commented out); this was confirmed by tracing every caller before writing a line of posting code, after an initial wrong claim that posting "doesn't work" in this codebase got corrected. New `PayrollPayment` model mirrors `PaymentMade`'s relationship to `Bills`. `PayrollBatch` gained `postingStatus`/`journalReference`/`postedAt`/`errorMessage`/`errorCode`/`netPayableAccountId`; `PayrollStatus.Paid` and two `AccountTransactionType` values added. `changeStatus()` now resolves and validates every account the posting needs *before* committing the status change, so a missing default account fails the request atomically instead of leaving a batch marked Approved with nothing posted; also blocks any further status change once Approved/Paid, closing a gap where an approved-and-posted batch could previously be silently reset to Pending/Rejected. Found and fixed a real bug while building this: `seed-account-chart.ts` only created subcategories inside the `if (!category)` branch, so adding new subcategories to an *existing* category (true for every pre-existing group) and re-running did nothing — subcategory creation now runs unconditionally, which is what let the 5 new payable accounts backfill onto existing groups at all. New accounts (PAYE/Pension–Employee/NHF/NHIS/Other Deductions Payable, codes 2160/2170/2180/2190/2195) reuse the chart's pre-existing "Wages Payable" (2120) and "Salaries & Wages" (5210) rather than adding duplicates. `seed-statutory-deductions.ts` now links each deduction's `accountId` (existing field, previously never populated) to its matching account by code, filling it in on already-existing rows without touching one an admin has customized. Two new backfill scripts (`backfill-payroll-accounts.ts`, must run before `backfill-statutory-deductions.ts`). Verified end-to-end against the dev DB (not just tsc): approved a real batch and confirmed the journal balanced and account balances updated correctly (₦520,000 gross split exactly across NHF/NHIS/Pension/PAYE/Wages Payable), then marked it paid and confirmed the reversing Dr Wages Payable / Cr Bank entry zeroed the payable out. **Prod-transition hardening** (prod already had Goal 21's deductions seeded *without* `accountId`, and in-flight batches whose snapshots lack it): approval falls back to the deduction's *current* `accountId` when a snapshot line has none (verified in-memory with real deduction IDs — balances exactly); any line still unresolvable, or any record whose itemized lines don't sum to its `statutoryDed` (pre-breakdown records), is rejected *before* the status changes with a message naming the deduction / telling the admin to re-save the batch — so these fail loudly and synchronously instead of as a background `Failed`. Re-running `backfill:statutory-deductions` on prod is safe: it only fills missing `accountId`s, and now also refuses to create a default whose name is missing but whose type/rate matches an existing deduction (a probable admin rename — creating it would double-deduct every employee), logging a `⚠` instead. Discovered the BullMQ queue has **no retry policy at all** (no `defaultJobOptions`, `addJob` passes none), so every `// Rethrow to trigger retry` comment in the processor is false; the two payroll posting jobs now pass `attempts: 3` + exponential backoff explicitly (safe — each handler is one atomic transaction). Deliberately did *not* add a global default, since `send-payslip-emails` isn't idempotent. Batches approved in prod *before* this deploy were never posted and are left as-is (`postingStatus` defaults to `Pending`) pending a decision on whether to post them retroactively.

- [x] **Goal 23** — Fixed-asset categories + depreciation schedule: new `AssetCategory` model (name, `depreciationRate` % of cost, unique per entity) and `Asset.categoryId` (nullable, `onDelete: Restrict`), plus `Asset.openingAccumulatedDepreciation`/`openingAccumAsOf` for legacy assets carried over from previous books; `Asset.assignedId` relaxed to optional (migration `20260916000000_asset_categories`). Depreciation convention (agreed with the business): straight-line on cost at the category rate, accumulated capped at cost. **Superseded by Goal 28: now monthly, purchase month counts in full, and the current-year schedule is year-to-date (grows each month).** Fiscal year derived from `Entity.yearEnd`, which is stored inconsistently ("December 31" from the UIs vs "12-31" per the API DTO) — `parseYearEnd` accepts both and falls back to Dec 31. All maths is pure and unit-tested in `assets-inventory/asset/depreciation.util.ts` (+ spec). `currentValue` is now **computed on read** (cost − accumulated depreciation) everywhere; the column is only a snapshot written on create/update — previously it was a hand-typed number that never changed (and a blank field saved ₦0). Endpoints: `GET/POST asset-categories`, `PATCH/DELETE asset-categories/:id` (delete refused while assets use it; duplicate name → 409), `GET asset-categories/schedule` (per-category Opening Bal. / Addition / Total Cost / Depr. % / Depr. in Year / Opening Accum / Total Accum, plus a trailing "Uncategorised" row so totals reconcile with the register); `GET asset` now honours `search` (name/serial/category) and `categoryId` (incl. `uncategorised`) and returns `summary.totalCost/uncategorised/fullyDepreciated/fiscalYear`. Fixed while here: `PATCH asset/:id` didn't scope by entity (could update another entity's asset), errors were all rewrapped as 500, `UpdateAssetDto` fields lacked `@IsOptional`. Frontend (reference UI/functionality only — styled with the app's existing fonts, card/table/alert styles and the shared `fmtAmount(amount, useEntityCurrencySymbol())` currency helper; no font-mono or custom typography): "Asset Categories | Asset Register" toggle inside the Fixed Assets tab; clicking a category filters the register (with clear-filter chip); simplified asset form (name, category select showing rate, status, cost, date; opening-accumulated field only appears for purchase dates before the current fiscal year start); category create/edit/delete in the categories view; data-driven attention banner (uncategorised → Review filters to them; fully depreciated); register CSV export (was a dead button). Defaults (Motor vehicle 20%, Plant & Machinery 15%, Furniture & Fittings 10%, Office Equipment 10%, Office Building 2%) seeded by `seed-asset-categories.ts` via the `create-entity-user` job; `backfill:asset-categories` for existing entities. Not in scope yet: posting depreciation to the GL (1250 Accumulated Depreciation / 5260 Depreciation Expense exist in the chart), disposals, and a past-fiscal-year selector.

## Rules for the Agent
- Never modify the database directly — only via Prisma migrations
- Always ask before making breaking changes to existing API contracts
- Keep all existing features working in both deployment modes

## CV / experience log

The engineering work on this project is tracked for CV-building purposes in `~/projects/me/my-experience.md`, under its `## X-Finance` section (that file has one section per project across everything the user works on — see `~/projects/me/status.md` for the cross-project tracker this belongs to). Whenever a session produces a new learning point worth that file — a non-trivial architectural/domain-modeling decision (and the reasoning), a hard bug diagnosed and fixed (this is financial software — ledger/balance correctness bugs are especially worth capturing), a data-integrity or migration issue solved, a security fix, or a piece of engineering process enforced — append a concrete entry to that section before ending the session. Create the section if it's missing. Write entries as resume-bullet-ready facts: specific problem → specific solution → specific impact, not generic summaries, and not anything already fully covered there. Don't touch other projects' sections in that file.
