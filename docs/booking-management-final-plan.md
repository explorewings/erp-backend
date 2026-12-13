# Booking Management — Final Implementation Plan (ExploreWings ERP)

| | |
|---|---|
| Status | **Final plan, awaiting owner approval. No code has been written.** |
| Date | 2026-12-12 |
| Supersedes | `docs/bookings-module.md` (kept unchanged as the original draft) |
| Backend repo | `erp-backend` (local folder `erp_back`, called `erpnestbackend` in older docs). NestJS 10 + Drizzle ORM + Postgres (Neon) |
| Frontend repo | local folder `erp_fron` (called `erpfrontend` in older docs). React 19 + Vite + Tailwind + React Router 7 |
| API base | `/rest/v1` |

Paths below are relative to the backend repo (`src/...`, `scripts/...`) unless marked **frontend:**, in which case they are relative to the frontend repo.

---

## 1. Executive summary

ExploreWings staff need to record trips they have sold. Today the ERP has clients, a CRM pipeline, a catalogue (resorts, packages), a staff calendar and a daily work-report diary, but **no bookings**: no table, module or screen.

This plan adds an independent **Bookings** module where staff enter bookings by hand. A booking belongs to one client, may be linked to one CRM deal, holds several **items** (resort, package, transport, activity, other) with selling price and supplier cost, and carries an **immutable money ledger** of payments, refunds and reversals. Cancellation produces a **settlement** (charge, refund due, charge due) without overwriting the original booking value.

Bookings appear inside existing screens: a **Create booking** button and **Linked bookings** section on CRM deal details, a **Bookings** tab on client details, and a read-only **bookings layer** on the calendar. **Booking Reports** (eight reports plus summary cards and CSV export in v1; charts in v1.1) live under `/erp/bookings/reports`, separate from the existing daily Reports module.

All money is Postgres `numeric`, all totals come from **one SQL view** so screens, reports and exports always agree, and every money-changing write runs in a transaction with the booking row locked.

---

## 2. Objectives and scope

### Objectives
1. Record bookings manually, from the Bookings menu, a CRM deal or a client.
2. Support several services per booking with selling price and supplier cost, preserving prices at booking time.
3. Track customer money accurately: advances, partial and full payments, refunds, corrections, cancellation settlements.
4. Show estimated profitability to Superadmin and Superuser only.
5. Give operational and financial reports that match booking details and the ledger to the paisa.
6. Leave existing modules working as they do today, changing them only where integration requires it.

### In scope (all versions)
See §34 for the version split. v1 is the core module, integrations, eight reports, summary cards and CSV export. v1.1 adds Recharts charts and three more reports. v2 adds Destination and Customer reports.

### Explicitly not in scope
See §36: online booking, availability, supplier management, accounting, GST, multi-currency, notifications, automatic booking creation, any CRM pipeline or stage change.

---

## 3. Existing system architecture (verified in the code)

```mermaid
flowchart LR
  subgraph FE["Frontend (erp_fron) — React 19, React Router"]
    NAV["erplayout/nav.js"]
    APP["App.jsx routes + RequireMenuAccess"]
    CLI["clients/"]
    CRMF["crm/"]
    CALF["calendar/"]
    REPF["reports/ (daily diary)"]
  end
  subgraph BE["Backend (erp_back) — NestJS + Drizzle"]
    GUARDS["JwtGuard + MenuAccessGuard + RolesGuard"]
    CLIB["clients/"]
    CRMB["crm/"]
    CALB["calendar/"]
    REPB["reports/"]
    ACC["access/"]
    NOTI["notifications/"]
  end
  DB[("Postgres (Neon)\nmigrations: src/db/migrations\nrunner: scripts/migrate.cjs")]
  FE -->|"fetch /rest/v1/*  (JWT)"| GUARDS
  GUARDS --> CLIB & CRMB & CALB & REPB & ACC
  CLIB & CRMB & CALB & REPB & ACC & NOTI --> DB
```

Facts the plan depends on:

| Area | What exists | Where |
|---|---|---|
| Module shape | `*.module.ts`, `*.controller.ts`, `*.service.ts`, `dto/` with class-validator; Drizzle schema per table in `src/schema/*.ts`, re-exported from `src/schema/index.ts`; module registered in `src/app.module.ts` | e.g. `src/clients`, `src/reports` |
| DB access | `@Inject(DRIZZLE) db: DrizzleDb`; transactions via `db.transaction(async (tx) => …)`; row locks via `.for('update')` | `src/database.module.ts`, `src/clients/clients.service.ts` |
| Migrations | Plain SQL files `NNNN_name.sql` (latest `0028_clients_unique_contact.sql`). `npm run db:migrate` runs `scripts/migrate.cjs`: each file in its own transaction, recorded in `app_migrations`, advisory-locked | `src/db/migrations`, `scripts/migrate.cjs` |
| Roles | `users.role` ∈ `staff`, `admin`, `superadmin`, `superuser`. `isSuperRole()` = superadmin or superuser | `src/settings/dto/create-user.dto.ts`, `src/crm/crm-access.ts` |
| Menu permissions | `access_items` (type `menu`) + per-user `access` grants. Super roles bypass. Controllers use `@UseGuards(JwtGuard, MenuAccessGuard, RolesGuard)` + `@MenuAccess('menu:x')`; `@Roles(...)` per route | `src/access/*`, `src/auth/guards/roles.guard.ts` |
| CRM visibility | Pipeline visible to super roles, its creator, or users in `crm_pipeline_users`. **Managers** (`canManagePipeline`): super roles, and admins who can see the pipeline — they see all its deals. Everyone else sees only deals where `assigned_user_id = me` (`ownDealsOnly`) | `src/crm/crm-access.ts`, `src/crm/crm-deals.service.ts:69` |
| CRM deals | `crm_deals(client_id, pipeline_id, stage_id, assigned_user_id, …)`; **one deal per client per pipeline** (`crm_deals_pipeline_client_unique`). Deals are **hard-deleted** individually, in bulk and when a pipeline is deleted | `src/schema/crm.ts`, `src/crm/crm-deals.service.ts:873,1012`, `src/crm/crm.service.ts:577` |
| Clients | `clients` with unique email/phone. **Hard-deleted** by `remove`, `removeMany` (≤100) and `removeImportBatch` (100 per call; frontend loops until `remainingCount = 0`) | `src/clients/clients.service.ts:259–310`, frontend `clients/pages/clients.jsx:315` |
| Client history | `client_activity_log` written through `logClientActivities(tx, entries)`; `deal_id` rows also appear in the deal's History. **A CHECK constraint `client_activity_action_valid` lists allowed actions** | `src/clients/client-activity.ts`, `src/db/migrations/0027_deal_history.sql` |
| Catalogue | `resorts(id serial, location, description, price numeric(10,2))`, `tour_packages(id integer, location, description, category, total_days, price integer)`. No `name` column on either | `src/schema/resorts.ts`, `src/schema/packages.ts` |
| Calendar | `calendar_events` for task/followup/meeting/announcement, own workflow, `version` column for optimistic locking. Frontend month grid shows per-day markers + a day panel (no multi-day bars) | `src/schema/calendar.ts`, frontend `calendar/components/calendar-grid.jsx` |
| Daily Reports | Staff diary: `reports`, `report_settings`; timezone helper `zonedNow()` / `REPORTS_TIMEZONE` (default `Asia/Kolkata`) | `src/reports/*`, `src/reports/report-time.ts` |
| Users | Hard-deleted by super roles (`settings.controller.ts deleteUser`), CRM deals released first. Status `active`/`inactive` | `src/settings/settings.controller.ts:202` |
| Frontend shared UI | `appcomponents/` (alert, toast, loader, select, tooltip, drawer-backdrop), `erplayout/components/` (page-header, empty-state, section-pending), `components/drawer-back.js`; per-module `api.js` with `fetch` + `API_BASE_URL` from `authetication/api.js` | frontend `src/` |
| Charts | **None.** No chart library in frontend `package.json` | — |
| Tests | **None.** No Jest/Vitest config or spec files in either repo | — |
| Excel | Frontend has `read-excel-file` (read only). Backend has no spreadsheet writer | — |

---

## 4. Final architectural decisions

| # | Decision | Reason |
|---|---|---|
| D1 | Bookings is an **independent NestJS module** `src/bookings` with its own tables, guarded by `menu:bookings`. | Calendar events and CRM deals cannot represent trips, items or money (see draft analysis). |
| D2 | **Manual creation only**, from Bookings menu, CRM deal details, client details. No automation, no won/lost stages, no new CRM pipeline. | Owner requirement. CRM has no won/lost concept. |
| D3 | One client per booking (required); optional one CRM deal. Many bookings per client and per deal. Deal must belong to the same client. | Owner requirement; CRM allows one deal per client per pipeline, so repeat trips need many bookings per deal. |
| D4 | Many **booking items** per booking, typed `resort`, `package`, `transport`, `activity`, `other`; catalogue values are **copied** into the item. | Owner requirement; historical prices preserved. |
| D5 | One **booking-level discount**, allocated across items proportionally for item-level reporting only. | Owner decision. |
| D6 | Supplier cost per item; `NULL` = unknown, `0` = real zero. Profit is **incomplete** if any item cost is unknown. | Owner decision. |
| D7 | Money ledger `booking_transactions`, types `payment`, `refund`, `reversal`; **insert-only** (DB trigger blocks UPDATE/DELETE). Unique `request_key` per submission. | Owner decision; auditability. |
| D8 | All derived money (gross, net, paid, balance, settlement, payment status, profit) is defined **once** in SQL views `booking_financials` and `booking_item_financials`. Services, details pages, reports and exports all read them. | Single source of truth; totals always match. No reporting tables. |
| D9 | Booking statuses stored lowercase `draft`, `confirmed`, `completed`, `cancelled` (UI shows DRAFT, CONFIRMED…). "Ongoing" and "Trip ended" are display-only. | Matches existing lowercase text + CHECK convention. |
| D10 | Supplier cost and profit visible and editable **only by superadmin and superuser**, enforced in one response serializer and in report/export column lists. | Owner decision; no new permission system. |
| D11 | Visibility mirrors CRM: super roles see all; others see bookings assigned to them; admins additionally see bookings linked to deals in pipelines they manage (+ see §37 R1). | Owner decision "follow CRM rules". |
| D12 | Clients with bookings cannot be deleted (FK `RESTRICT`, clear 409 messages in all three delete paths). Deleting a deal or pipeline sets `bookings.deal_id = NULL`. | Owner decision. |
| D13 | Draft bookings **with no ledger entries** may be deleted permanently; any other booking can only be cancelled. | Avoids soft-deleted rows blocking client deletion forever, while money-bearing bookings are never removed. |
| D14 | Reports show **current values** (no snapshots). Payment/refund reports use transaction dates. | Owner decision. |
| D15 | Booking Reports live in Bookings (`/erp/bookings/reports`), guarded by a separate grant `menu:booking_reports`. Daily Reports untouched. | Owner decision; lets owners give report access separately from booking entry. |
| D16 | Charts via **Recharts** in v1.1. CSV export in v1 (UTF-8 with BOM, opens in Excel). Native `.xlsx` deferred (needs a new dependency, §37). | Owner decision; avoids unneeded dependency in v1. |
| D17 | Minimal test setup: Jest + ts-jest + `@nestjs/testing`, unit tests plus DB integration tests against a dedicated test database. | Owner decision; no tests exist today. |

---

## 5. Complete booking workflow

```mermaid
flowchart TD
  A[Staff opens New booking<br/>from Bookings / CRM deal / Client] --> B[Form prefilled with client,<br/>deal, assignee, destination]
  B --> C[Add items: resort / package /<br/>transport / activity / other]
  C --> D[Save → DRAFT<br/>booking number EW-YYYY-NNNNN]
  D --> E{Customer confirms?}
  E -- yes --> F[Confirm<br/>warn if nothing paid]
  E -- no --> X[Cancel or delete draft]
  F --> G[Record payments<br/>advance / partial / full]
  G --> H{Trip}
  H -->|travel dates pass| I[Staff marks COMPLETED<br/>manually]
  H -->|customer cancels| J[Cancel: reason + charge<br/>→ settlement]
  J --> K[Refund pending / charge due]
  K --> L[Refund or collect charge<br/>→ SETTLED / REFUNDED]
  I --> M[Collect remaining balance if any]
```

---

## 6. Booking creation and editing

### Entry points

| From | Navigates to | Prefilled |
|---|---|---|
| Bookings menu → **New booking** | `/erp/bookings/new` | Assignee = current user |
| CRM deal details → **Create booking** | `/erp/bookings/new?dealId=<id>` | Client (deal's client), deal, assignee = deal's assignee (or current user if none) |
| Client details → **Create booking** | `/erp/bookings/new?clientId=<id>` | Client, assignee = current user |

The form loads prefill data from `GET /bookings/prefill?dealId=|clientId=`, which applies booking visibility and CRM deal visibility; a deal the user cannot see in CRM returns 404.

### Booking fields

| Field | Required | Notes |
|---|---|---|
| Booking number | auto | `EW-<year>-<seq>`; year in `REPORTS_TIMEZONE`; global sequence, zero-padded to at least 5 digits, never reused, never reset |
| Client | yes | Picker searches via `GET /bookings/lookup/clients` (so booking users don't need `menu:clients`) |
| CRM deal | no | Only deals of the chosen client that the user can see in CRM (`GET /bookings/lookup/deals?clientId=`) |
| Title | yes | 1–200 chars, e.g. "Munnar family trip – Dec" |
| Destination | no | Free text; prefilled from the first catalogue item's `location`; normalized only for grouping (§25) |
| Travel start / end | yes | `end ≥ start` |
| Adults / children | yes | adults ≥ 1, children ≥ 0, each ≤ 500 |
| Assigned staff | yes on create | Staff may only assign themselves. Admin and super roles may pick any active user. Column is nullable because a deleted user's bookings become unassigned |
| Items | ≥ 1 to confirm | Draft may have zero items |
| Discount | yes, default 0 | ≥ 0 and ≤ gross |
| Special requests | no | ≤ 4000 chars, customer-facing |
| Internal notes | no | ≤ 4000 chars, staff only |
| Status | auto | `draft` on create; may create directly as `confirmed` (same checks as confirm) |
| Activity history | auto | §30 |

### Editing rules by status

| Status | Editable | Who |
|---|---|---|
| draft | Everything | Assignee, visible admins, super roles |
| confirmed | Everything, with validation: net amount may not fall below money already held (§9); every change logged with before/after | Same |
| completed | **Locked** except internal notes, ledger entries (payments to collect a balance, refunds, reversals), and supplier costs (super only) | Same for notes/ledger |
| cancelled | **Locked** except internal notes, ledger entries within settlement limits, cancellation settlement edits (super only, §12) | Same for notes/ledger |

All edits send the booking's `version`; a stale version returns **409** "This booking was changed by someone else. Reload and try again." (same pattern as `calendar_events.version`). Item add/edit/delete also bumps the booking version.

---

## 7. Multiple booking items

### Item types and catalogue links

| Type | Catalogue reference | Prefill from catalogue |
|---|---|---|
| `resort` | `resort_id → resorts.id` (optional) | title ← `resorts.location`, description, unit price ← `resorts.price` |
| `package` | `package_id → tour_packages.id` (optional) | title ← `location` + `total_days` + `category`, description, unit price ← `tour_packages.price` |
| `transport` | none | — |
| `activity` | none | — |
| `other` | none | — |

A resort or package item may also be entered without a catalogue link (e.g. a resort not in the catalogue). Catalogue lookups go through `GET /bookings/lookup/catalogue?type=&q=` so booking users don't need `menu:resorts`/`menu:packages`.

### Item fields

| Field | Notes |
|---|---|
| `title` | Required snapshot, 1–200 chars |
| `description` | Optional snapshot |
| `location` | Optional snapshot |
| `service_start`, `service_end` | Optional dates, `end ≥ start`. UI warns (does not block) when outside the booking's travel dates (e.g. airport pickup the day before) |
| `quantity` | Integer 1–10,000 (rooms × nights, seats, tickets — staff decide what one unit means and say so in `details` or description) |
| `unit_price` | Selling price per unit, ≥ 0 |
| `line_amount` | Generated: `unit_price × quantity` |
| `supplier_name` | Optional free text (no supplier master) |
| `supplier_cost` | Total cost for the line, nullable (unknown). Super roles only |
| `cancellation_supplier_cost` | Non-refundable supplier cost if the booking is cancelled, nullable. Super roles only |
| `details` | Small JSON object of optional, type-specific keys, validated by DTO: resort `roomType`, `mealPlan`, `rooms`, `nights`; transport `vehicleType`, `pickup`, `drop`; activity `timeSlot`; all types `confirmationNumber`. Unknown keys rejected |
| `sort_order` | Display order |

Catalogue rows may later change price or be deleted; items keep their snapshot and the reference becomes `NULL` on delete.

---

## 8. Booking status transitions

```mermaid
stateDiagram-v2
  [*] --> draft : create
  [*] --> confirmed : create & confirm
  draft --> confirmed : confirm (≥1 item)
  draft --> cancelled : cancel
  confirmed --> completed : complete (on/after travel_end)
  confirmed --> cancelled : cancel (reason + charge)
  completed --> confirmed : reopen (superadmin)
  cancelled --> confirmed : reopen (superadmin)
  draft --> [*] : delete (no ledger entries)
```

| Transition | Who | Preconditions | Effects |
|---|---|---|---|
| create → draft | Anyone with `menu:bookings` | Valid fields | `created_at` |
| draft → confirmed | Assignee, visible admin, super | ≥ 1 item; dates valid. If net paid = 0 the request must include `acknowledgeUnpaid: true` (UI shows "No advance has been recorded. Confirm anyway?") | `confirmed_at` set if empty |
| confirmed → completed | Assignee, visible admin, super | Today (IST) ≥ `travel_end`. **Never automatic** | `completed_at = now()` |
| draft → cancelled | Assignee, visible admin, super | Reason (1–1000 chars). Charge defaults 0 | `cancelled_at`, `cancelled_by`, settlement fields |
| confirmed → cancelled | **Admin (visible) and super roles only** | Reason; `cancellation_charge` 0…net amount | Same |
| completed → confirmed | **Superadmin only** | Reason | `completed_at = NULL` |
| cancelled → confirmed | **Superadmin only** | Reason; booking still valid (≥1 item); net paid ≤ net amount | Clears `cancelled_at`, `cancelled_by`, `cancellation_reason`, `cancellation_charge`, every item's `cancellation_supplier_cost`. Ledger untouched: refunds already issued stay and increase the balance due. Previous settlement values are kept in the activity log |
| completed → cancelled | Not allowed | — | — |
| delete | Assignee, visible admin, super | Status `draft` and **no** ledger entries | Row and items removed; `client_activity_log` keeps a `booking_deleted` entry with the number |

### Status timestamps

| Column | Set when | On reopen | On cancel again |
|---|---|---|---|
| `created_at` | Insert | Unchanged | Unchanged |
| `confirmed_at` | **First** confirmation (or create-as-confirmed) | Unchanged (keeps first confirmation) | Unchanged |
| `completed_at` | Each completion | Cleared on reopen; set again on next completion | — |
| `cancelled_at` | Each cancellation | Cleared on reopen | Set to the new time |

DB CHECK constraints keep timestamps consistent with status (§13). The full history of every transition, with old values, is in `booking_activity_log`.

### Display-only statuses
- **Ongoing**: `confirmed` and today (IST) between `travel_start` and `travel_end`.
- **Trip ended**: `confirmed` and today > `travel_end` (prompt to complete). Not stored.

---

## 9. Pricing and financial calculations

All amounts are `numeric(12,2)` INR, computed in SQL. The API returns money as **strings** (e.g. `"12500.00"`) to avoid float rounding; the frontend formats with `Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })`.

### Per booking (view `booking_financials`)

| Measure | Formula |
|---|---|
| `gross_amount` | Σ item `line_amount` (0 if no items) |
| `discount` | Booking column |
| `net_amount` | `gross_amount − discount` |
| `paid_total` | Σ payments − Σ reversals of payments |
| `refunded_total` | Σ refunds − Σ reversals of refunds |
| `net_paid` | `paid_total − refunded_total` (money currently held) |
| `balance_due` | Not cancelled: `net_amount − net_paid`. Cancelled: `0` |
| `refund_pending` | Cancelled: `max(net_paid − cancellation_charge, 0)`. Else `0` |
| `charge_due` | Cancelled: `max(cancellation_charge − net_paid, 0)`. Else `0` |
| `supplier_cost_total` | Σ item `supplier_cost` if **no** item cost is NULL and there is ≥ 1 item; else `NULL` |
| `supplier_cost_known` | Σ non-NULL item costs (for "incomplete" display) |
| `profit_complete` | `true` when `supplier_cost_total` is not NULL |
| `gross_profit` | `net_amount − supplier_cost_total` (NULL if incomplete) |
| `profit_margin` | `gross_profit / net_amount` (NULL if incomplete or `net_amount = 0`) |
| `cancellation_cost_total` | Cancelled: Σ item `cancellation_supplier_cost` if none NULL, else NULL |
| `cancellation_profit` | Cancelled: `cancellation_charge − cancellation_cost_total` (NULL if incomplete) |
| `payment_status` | §10 |

Example (cancelled): paid ₹10,000, charge ₹2,000 → refund_pending ₹8,000. After a ₹8,000 refund → net_paid ₹2,000 → refund_pending 0 → status `refunded`.

### Rules that keep money consistent
1. `0 ≤ discount ≤ gross_amount` (checked in the service under the booking lock, since items live in another table).
2. On a non-cancelled booking, any edit (items, prices, discount) must keep `net_amount ≥ net_paid`. Otherwise 409: "This change would make the booking total ₹X, below the ₹Y already paid. Record a refund first."
3. Original `net_amount` and item `supplier_cost` are **never** changed by cancellation; settlement uses separate columns.

### Item-level allocation (view `booking_item_financials`)

```
share_i        = line_amount_i / gross_amount
alloc_i        = round(discount × share_i, 2)           for all items except the last (highest id)
alloc_last     = discount − Σ alloc of the other items  (absorbs rounding, so Σ alloc = discount exactly)
item_net_i     = line_amount_i − alloc_i
item_profit_i  = item_net_i − supplier_cost_i           (NULL if supplier_cost_i is NULL)
```
If `gross_amount = 0`, every `alloc_i = 0`. Implemented in two CTE steps (window sums cannot be nested). Used only by item-level reports (Package/Resort Performance, v1.1); booking-level figures never depend on it.

---

## 10. Payment ledger design

Table `booking_transactions`, **insert-only**.

| Type | Meaning | Amount | Method | Reason | `reverses_id` |
|---|---|---|---|---|---|
| `payment` | Money received from customer (advance, part, full, or cancellation charge) | > 0 | required | optional | NULL |
| `refund` | Real money returned to customer | > 0 | required | **required** | NULL |
| `reversal` | Correction: cancels one earlier `payment` or `refund` recorded by mistake | = original amount (full reversal only) | NULL | **required** | the corrected entry |

Methods: `cash`, `upi`, `bank_transfer`, `card`, `other`. Other columns: `transaction_date` (date money moved, IST date; not in the future), `reference` (UTR/receipt, optional), `notes`, `request_key` (uuid, unique), `recorded_by`, `recorded_by_name`, `created_at`.

### Limits (checked in the service after locking the booking row)

| Action | Allowed when |
|---|---|
| Payment on draft/confirmed/completed | `amount ≤ balance_due` |
| Payment on cancelled | `amount ≤ charge_due` |
| Refund on draft/confirmed/completed | `amount ≤ net_paid` (e.g. a service was dropped after payment) |
| Refund on cancelled | `amount ≤ refund_pending` |
| Reverse a payment | target is a `payment` of this booking, not already reversed, and `net_paid − amount ≥ 0` |
| Reverse a refund | target is a `refund` of this booking, not already reversed, and the result keeps `net_paid ≤ net_amount` (not cancelled) |
| Reverse a reversal | Never |

DB guarantees: `UNIQUE (reverses_id)` (no double reversal), `UNIQUE (request_key)` (no double submission), CHECKs on type/amount/method/reason shape, trigger rejecting UPDATE/DELETE.

### Payment status (derived in `booking_financials`, independent of booking status)

| Booking status | Condition | `payment_status` | UI label |
|---|---|---|---|
| not cancelled | `net_amount = 0` | `paid` | Paid (no charge) |
| not cancelled | `net_paid = 0` | `unpaid` | Unpaid |
| not cancelled | `0 < net_paid < net_amount` | `partially_paid` | Partially paid |
| not cancelled | `net_paid = net_amount` | `paid` | Paid |
| cancelled | `refund_pending > 0` | `refund_pending` | Refund pending |
| cancelled | `charge_due > 0` | `charge_due` | Cancellation charge due |
| cancelled | both 0 and `refunded_total > 0` | `refunded` | Refunded (settled) |
| cancelled | both 0 and `refunded_total = 0` | `settled` | Settled |

`charge_due` is an addition to the requested list, needed to show outstanding cancellation charges separately (§37 R6). A cancelled booking counts as settled (`settled` or `refunded`) **only** when both `refund_pending` and `charge_due` are 0, as required.

```mermaid
sequenceDiagram
  participant UI
  participant API as BookingTransactionsService
  participant DB as Postgres
  UI->>API: POST /bookings/42/transactions {type, amount, requestKey}
  API->>DB: BEGIN
  API->>DB: SELECT … FROM bookings WHERE id=42 FOR UPDATE
  API->>DB: SELECT … FROM booking_transactions WHERE request_key=$1
  alt key already used for this booking
    API-->>UI: 200 existing entry (idempotent replay)
  else
    API->>DB: SELECT … FROM booking_financials WHERE booking_id=42
    API->>API: check limits (§10)
    API->>DB: INSERT booking_transactions
    API->>DB: INSERT booking_activity_log (+ client_activity_log)
    API->>DB: COMMIT
    API-->>UI: 201 entry + fresh financials
  end
```

---

## 11. Refund and reversal workflow

```mermaid
flowchart TD
  S[Need to give money back<br/>or fix an entry] --> Q{Was money really<br/>returned to the customer?}
  Q -- yes --> R[Record REFUND<br/>method, date, reference, reason]
  Q -- no, entry was wrong --> V{Which entry?}
  V --> P[Reverse the PAYMENT<br/>wrong amount / duplicate / wrong booking]
  V --> F[Reverse the REFUND<br/>refund recorded by mistake]
  P --> N[Re-enter the correct payment if needed]
  R --> L[Ledger + activity log]
  P --> L
  F --> L
  N --> L
```

- Refunds are real cash movements and appear in the Refund report and Total refunds card.
- Reversals are corrections. They appear in ledger views with a "Reversal of #id" label, net out of collections/refunds on the **reversal's own date** (§25), and are listed separately in reports so corrections are visible.
- Partial reversal is not supported: reverse the whole entry and record the correct one.
- Who may record payments, refunds and reversals: assignee, visible admins, super roles. Refunds on cancelled bookings and all reversals are logged with the reason.

---

## 12. Cancellation and settlement workflow

```mermaid
flowchart TD
  C[Cancel booking<br/>reason + cancellation charge<br/>+ supplier cancellation costs (super)] --> S{net_paid vs charge}
  S -- net_paid > charge --> RP[refund_pending = net_paid − charge]
  S -- net_paid < charge --> CD[charge_due = charge − net_paid]
  S -- equal --> ST[settled]
  RP --> RF[Record REFUND(s)] --> CHK{refund_pending = 0 and charge_due = 0?}
  CD --> PY[Record PAYMENT(s)] --> CHK
  CHK -- yes --> DONE[settled / refunded]
  CHK -- no --> RP & CD
```

Rules:
1. Cancellation requires a reason. `cancellation_charge` is required (may be 0), `0 ≤ charge ≤ net_amount`.
2. Supplier cancellation costs are entered **per item** in `cancellation_supplier_cost` by super roles, at cancellation or later. Admins cancelling a booking cannot enter them; the booking shows "Cancellation costs incomplete" to super roles until filled.
3. The original `net_amount`, `discount`, item prices and `supplier_cost` are **not changed**. Settlement uses `cancellation_charge`, `cancellation_supplier_cost`, and the ledger.
4. Cancelled bookings have `balance_due = 0`, so they never appear in Outstanding Balances. Their `charge_due` appears in its own card and in the Cancellation report.
5. Settlement edits after cancellation (`PATCH /bookings/:id/cancellation`): super roles only; new charge must be 0…net amount. If refunds already issued exceed what is refundable under the new charge, the difference shows as `charge_due` (the customer owes it back); nothing is rewritten in the ledger.
6. Reopening is §8.

---

## 13. Database schema

Migration SQL is the source of truth; matching Drizzle definitions go in `src/schema/bookings.ts` (money columns use Drizzle `numeric` **default string mode**, not `mode: 'number'` as `resorts.price` does).

### Sequence
```sql
CREATE SEQUENCE IF NOT EXISTS booking_number_seq;
-- Number built in the service inside the insert:
-- 'EW-' || $year || '-' || lpad(n::text, greatest(5, length(n::text)), '0')
-- (plain lpad(n,5) would truncate numbers above 99999)
```

### `bookings`

| Column | Type | Constraints |
|---|---|---|
| `id` | serial | PK |
| `booking_number` | text | NOT NULL, UNIQUE |
| `request_key` | uuid | NOT NULL, UNIQUE (double-submit protection on create) |
| `client_id` | integer | NOT NULL, FK `clients(id)` **ON DELETE RESTRICT** |
| `deal_id` | integer | NULL, FK `crm_deals(id)` **ON DELETE SET NULL** |
| `title` | text | NOT NULL, `char_length(btrim(title)) BETWEEN 1 AND 200` |
| `destination` | text | NULL, ≤ 200 |
| `travel_start` | date | NOT NULL |
| `travel_end` | date | NOT NULL, CHECK `travel_end >= travel_start` |
| `adults` | integer | NOT NULL DEFAULT 1, CHECK `adults BETWEEN 1 AND 500` |
| `children` | integer | NOT NULL DEFAULT 0, CHECK `children BETWEEN 0 AND 500` |
| `assigned_user_id` | uuid | NULL, FK `users(id)` ON DELETE SET NULL |
| `discount` | numeric(12,2) | NOT NULL DEFAULT 0, CHECK `>= 0` |
| `special_requests` | text | NULL, ≤ 4000 |
| `internal_notes` | text | NULL, ≤ 4000 |
| `status` | text | NOT NULL DEFAULT `'draft'`, CHECK in (`draft`,`confirmed`,`completed`,`cancelled`) |
| `confirmed_at` | timestamptz | NULL |
| `completed_at` | timestamptz | NULL |
| `cancelled_at` | timestamptz | NULL |
| `cancelled_by` | uuid | NULL, FK `users(id)` ON DELETE SET NULL |
| `cancellation_reason` | text | NULL, ≤ 1000 |
| `cancellation_charge` | numeric(12,2) | NULL, CHECK `>= 0` |
| `version` | integer | NOT NULL DEFAULT 1 |
| `created_by` | uuid | NULL, FK `users(id)` ON DELETE SET NULL |
| `created_at` / `updated_at` | timestamptz | NOT NULL DEFAULT now() |

Status-shape CHECKs:
```sql
CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
CHECK (status <> 'cancelled' OR (cancellation_reason IS NOT NULL AND cancellation_charge IS NOT NULL))
CHECK (status = 'cancelled' OR (cancellation_reason IS NULL AND cancellation_charge IS NULL AND cancelled_by IS NULL))
CHECK ((status = 'completed') = (completed_at IS NOT NULL))
CHECK (status NOT IN ('confirmed','completed') OR confirmed_at IS NOT NULL)
```

### `booking_items`

| Column | Type | Constraints |
|---|---|---|
| `id` | serial | PK |
| `booking_id` | integer | NOT NULL, FK `bookings(id)` ON DELETE CASCADE |
| `item_type` | text | NOT NULL, CHECK in (`resort`,`package`,`transport`,`activity`,`other`) |
| `resort_id` | integer | NULL, FK `resorts(id)` ON DELETE SET NULL |
| `package_id` | integer | NULL, FK `tour_packages(id)` ON DELETE SET NULL |
| `title` | text | NOT NULL, 1–200 |
| `description` | text | NULL, ≤ 4000 |
| `location` | text | NULL, ≤ 200 |
| `service_start` / `service_end` | date | NULL, CHECK `service_end IS NULL OR service_start IS NULL OR service_end >= service_start` |
| `quantity` | integer | NOT NULL DEFAULT 1, CHECK `BETWEEN 1 AND 10000` |
| `unit_price` | numeric(12,2) | NOT NULL, CHECK `>= 0` |
| `line_amount` | numeric(14,2) | GENERATED ALWAYS AS (`unit_price * quantity`) STORED |
| `supplier_name` | text | NULL, ≤ 200 |
| `supplier_cost` | numeric(12,2) | NULL, CHECK `>= 0` |
| `cancellation_supplier_cost` | numeric(12,2) | NULL, CHECK `>= 0` |
| `details` | jsonb | NOT NULL DEFAULT `'{}'`, CHECK `jsonb_typeof(details) = 'object'` |
| `sort_order` | integer | NOT NULL DEFAULT 0 |
| `created_at` / `updated_at` | timestamptz | NOT NULL DEFAULT now() |

CHECKs: `resort_id IS NULL OR item_type = 'resort'`, `package_id IS NULL OR item_type = 'package'`.
Note: deleting a draft booking is the only path that deletes items via cascade; non-draft bookings are never deleted.

### `booking_transactions`

| Column | Type | Constraints |
|---|---|---|
| `id` | serial | PK |
| `booking_id` | integer | NOT NULL, FK `bookings(id)` ON DELETE RESTRICT |
| `type` | text | NOT NULL, CHECK in (`payment`,`refund`,`reversal`) |
| `amount` | numeric(12,2) | NOT NULL, CHECK `> 0` |
| `method` | text | NULL, CHECK in (`cash`,`upi`,`bank_transfer`,`card`,`other`) |
| `transaction_date` | date | NOT NULL |
| `reference` | text | NULL, ≤ 200 |
| `reason` | text | NULL, ≤ 1000 |
| `notes` | text | NULL, ≤ 2000 |
| `reverses_id` | integer | NULL, FK `booking_transactions(id)` ON DELETE RESTRICT, **UNIQUE** |
| `request_key` | uuid | NOT NULL, **UNIQUE** |
| `recorded_by` | uuid | NULL, FK `users(id)` ON DELETE SET NULL |
| `recorded_by_name` | text | NULL (username at write time) |
| `created_at` | timestamptz | NOT NULL DEFAULT now() |

Shape CHECKs:
```sql
CHECK ((type = 'reversal') = (reverses_id IS NOT NULL))
CHECK ((type = 'reversal') = (method IS NULL))
CHECK (type = 'payment' OR reason IS NOT NULL)
```
Immutability trigger:
```sql
CREATE FUNCTION booking_transactions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'booking_transactions rows cannot be changed or deleted; record a reversal instead'; END $$;
CREATE TRIGGER booking_transactions_no_update_delete
  BEFORE UPDATE OR DELETE ON booking_transactions
  FOR EACH ROW EXECUTE FUNCTION booking_transactions_immutable();
```

### `booking_activity_log`

| Column | Type | Constraints |
|---|---|---|
| `id` | serial | PK |
| `booking_id` | integer | NOT NULL, FK `bookings(id)` ON DELETE CASCADE |
| `actor_id` | uuid | NULL, FK `users(id)` ON DELETE SET NULL |
| `actor_name` | text | NULL |
| `action` | text | NOT NULL, CHECK in §30 list |
| `meta` | jsonb | NOT NULL DEFAULT `'{}'` |
| `created_at` | timestamptz | NOT NULL DEFAULT now() |

### Views

`booking_financials` (one row per booking; all §9 measures and `payment_status`):
```sql
CREATE VIEW booking_financials AS
WITH items AS (
  SELECT booking_id,
         count(*)                                                   AS item_count,
         sum(line_amount)                                           AS gross_amount,
         sum(supplier_cost)                                         AS supplier_cost_known,
         count(*) FILTER (WHERE supplier_cost IS NULL)              AS unknown_cost_items,
         sum(cancellation_supplier_cost)                            AS cancellation_cost_known,
         count(*) FILTER (WHERE cancellation_supplier_cost IS NULL) AS unknown_cancellation_cost_items
  FROM booking_items GROUP BY booking_id
), tx AS (
  SELECT t.booking_id,
         coalesce(sum(t.amount) FILTER (WHERE t.type = 'payment'), 0)
       - coalesce(sum(t.amount) FILTER (WHERE t.type = 'reversal' AND o.type = 'payment'), 0) AS paid_total,
         coalesce(sum(t.amount) FILTER (WHERE t.type = 'refund'), 0)
       - coalesce(sum(t.amount) FILTER (WHERE t.type = 'reversal' AND o.type = 'refund'), 0)  AS refunded_total
  FROM booking_transactions t
  LEFT JOIN booking_transactions o ON o.id = t.reverses_id
  GROUP BY t.booking_id
), base AS (
  SELECT b.id AS booking_id, b.status, b.discount, b.cancellation_charge,
         coalesce(i.item_count, 0)            AS item_count,
         coalesce(i.gross_amount, 0)          AS gross_amount,
         coalesce(i.gross_amount, 0) - b.discount AS net_amount,
         coalesce(t.paid_total, 0)            AS paid_total,
         coalesce(t.refunded_total, 0)        AS refunded_total,
         coalesce(t.paid_total, 0) - coalesce(t.refunded_total, 0) AS net_paid,
         coalesce(i.supplier_cost_known, 0)   AS supplier_cost_known,
         CASE WHEN coalesce(i.item_count, 0) > 0 AND i.unknown_cost_items = 0
              THEN i.supplier_cost_known END  AS supplier_cost_total,
         CASE WHEN b.status = 'cancelled' AND coalesce(i.item_count, 0) > 0
                   AND i.unknown_cancellation_cost_items = 0
              THEN i.cancellation_cost_known END AS cancellation_cost_total
  FROM bookings b
  LEFT JOIN items i ON i.booking_id = b.id
  LEFT JOIN tx t    ON t.booking_id = b.id
)
SELECT base.*,
  CASE WHEN status <> 'cancelled' THEN net_amount - net_paid ELSE 0 END                  AS balance_due,
  CASE WHEN status = 'cancelled' THEN greatest(net_paid - cancellation_charge, 0) ELSE 0 END AS refund_pending,
  CASE WHEN status = 'cancelled' THEN greatest(cancellation_charge - net_paid, 0) ELSE 0 END AS charge_due,
  supplier_cost_total IS NOT NULL                                                         AS profit_complete,
  net_amount - supplier_cost_total                                                        AS gross_profit,
  round((net_amount - supplier_cost_total) / nullif(net_amount, 0), 4)                    AS profit_margin,
  cancellation_charge - cancellation_cost_total                                           AS cancellation_profit,
  CASE
    WHEN status <> 'cancelled' AND net_amount = 0                    THEN 'paid'
    WHEN status <> 'cancelled' AND net_paid = 0                      THEN 'unpaid'
    WHEN status <> 'cancelled' AND net_paid < net_amount             THEN 'partially_paid'
    WHEN status <> 'cancelled'                                       THEN 'paid'
    WHEN net_paid > cancellation_charge                              THEN 'refund_pending'
    WHEN net_paid < cancellation_charge                              THEN 'charge_due'
    WHEN refunded_total > 0                                          THEN 'refunded'
    ELSE 'settled'
  END AS payment_status
FROM base;
```

`booking_item_financials` (one row per item; discount allocation §9):
```sql
CREATE VIEW booking_item_financials AS
WITH step1 AS (
  SELECT i.*, b.discount,
         sum(i.line_amount) OVER (PARTITION BY i.booking_id) AS booking_gross,
         row_number() OVER (PARTITION BY i.booking_id ORDER BY i.id DESC) AS rn_desc
  FROM booking_items i JOIN bookings b ON b.id = i.booking_id
), step2 AS (
  SELECT *, CASE WHEN booking_gross = 0 THEN 0
                 ELSE round(discount * line_amount / booking_gross, 2) END AS rounded_alloc
  FROM step1
), step3 AS (
  SELECT *, coalesce(sum(rounded_alloc) OVER (PARTITION BY booking_id ORDER BY id
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS alloc_before
  FROM step2
)
SELECT id AS item_id, booking_id, item_type, resort_id, package_id, title, location,
       line_amount, supplier_cost,
       CASE WHEN booking_gross = 0 THEN 0
            WHEN rn_desc = 1 THEN discount - alloc_before
            ELSE rounded_alloc END                         AS allocated_discount,
       line_amount - CASE WHEN booking_gross = 0 THEN 0
                          WHEN rn_desc = 1 THEN discount - alloc_before
                          ELSE rounded_alloc END           AS item_net_amount
FROM step3;
-- item_profit = item_net_amount - supplier_cost is computed by the report query.
```
Tests (§32) assert Σ `allocated_discount` = `discount` for many random bookings.

---

## 14. Database relationships and indexes

```mermaid
erDiagram
  clients ||--o{ bookings : "client_id (RESTRICT)"
  crm_deals |o--o{ bookings : "deal_id (SET NULL)"
  users |o--o{ bookings : "assigned_user_id / created_by / cancelled_by (SET NULL)"
  bookings ||--|{ booking_items : "booking_id (CASCADE)"
  resorts |o--o{ booking_items : "resort_id (SET NULL)"
  tour_packages |o--o{ booking_items : "package_id (SET NULL)"
  bookings ||--o{ booking_transactions : "booking_id (RESTRICT)"
  booking_transactions |o--o| booking_transactions : "reverses_id (UNIQUE)"
  bookings ||--o{ booking_activity_log : "booking_id (CASCADE)"
  clients ||--o{ client_activity_log : "booking events (existing table)"
```

| Index | Purpose |
|---|---|
| `bookings (client_id)` | Client tab, delete check |
| `bookings (deal_id) WHERE deal_id IS NOT NULL` | Deal section, admin visibility |
| `bookings (assigned_user_id)` | Visibility filter, staff reports |
| `bookings (travel_start, travel_end)` | Calendar range, upcoming, register by travel date |
| `bookings (created_at)` | Register/summary by booking date |
| `bookings (status)` | Filters |
| `bookings (cancelled_at) WHERE cancelled_at IS NOT NULL` | Cancellation report |
| `booking_items (booking_id)` | Totals |
| `booking_items (resort_id) WHERE resort_id IS NOT NULL`, `(package_id) WHERE package_id IS NOT NULL` | Catalogue performance, FK delete |
| `booking_transactions (booking_id)` | Totals |
| `booking_transactions (transaction_date, type)` | Payments/refunds reports |
| `booking_activity_log (booking_id, created_at DESC, id DESC)` | History paging |

Unique indexes: `bookings.booking_number`, `bookings.request_key`, `booking_transactions.request_key`, `booking_transactions.reverses_id`.

---

## 15. Migration strategy

Files in `src/db/migrations` (run by `npm run db:migrate`; each file runs in one transaction and is recorded in `app_migrations`):

| File | Contents |
|---|---|
| `0029_create_bookings.sql` | Sequence, four tables, checks, indexes, immutability trigger, two views |
| `0030_booking_access_items.sql` | `INSERT INTO access_items (code, type, name, description, display_order) VALUES ('menu:bookings','menu','Bookings','Trips booked for clients.', …), ('menu:booking_reports','menu','Booking reports','Booking, payment and profit reports.', …) ON CONFLICT (code) DO NOTHING;` Re-number `display_order` so Bookings sits after CRM and Settings stays last. Update `menu:calendar` description to "Schedules, team tasks and bookings." No grants are inserted (explicit-grant model, `0017_explicit_menu_grants.sql`) |
| `0031_client_activity_booking_actions.sql` | `ALTER TABLE client_activity_log DROP CONSTRAINT client_activity_action_valid, ADD CONSTRAINT client_activity_action_valid CHECK (action IN (<existing list from 0027>, 'booking_created', 'booking_status_changed', 'booking_deleted'))` |

Rules:
- Only additive changes plus the one constraint swap; no existing data is modified.
- Rehearse on a Neon branch of production before applying to production.
- Rollback: a down script (kept in the PR description, not in the migrations folder, matching current practice) drops the views, trigger, tables, sequence and access items, and restores the old constraint. Safe only before real bookings exist.
- `src/schema/bookings.ts` + `src/schema/index.ts` updated in the same PR; `CLIENT_ACTIVITY_ACTIONS` in `src/schema/clients.ts` extended.

---

## 16. Backend module structure

```
src/bookings/
  bookings.module.ts                 imports CrmModule (CrmService for deal visibility); registered in src/app.module.ts
  bookings.controller.ts             /bookings CRUD, items, status, prefill, lookups, calendar
  booking-transactions.controller.ts /bookings/:id/transactions
  booking-reports.controller.ts      /bookings/reports/*   (menu:booking_reports)
  bookings.service.ts                create/edit/items/status/delete, number generation
  booking-transactions.service.ts    ledger rules (§10–12)
  booking-reports.service.ts         report queries + CSV
  booking-access.ts                  visibility SQL + permission helpers (reuses isSuperRole from crm/crm-access.ts)
  booking-serializer.ts              one function shaping every booking/item/report row; strips restricted fields
  booking-activity.ts                logBookingActivities(tx, entries) — mirrors clients/client-activity.ts
  booking-money.ts                   pure helpers (parse/compare money strings as integer paise), used by tests and validation
  csv.ts                             small CSV writer (RFC 4180 quoting, UTF-8 BOM, formula-injection guard)
  dto/
    create-booking.dto.ts  update-booking.dto.ts  booking-item.dto.ts
    confirm-booking.dto.ts  complete-booking.dto.ts  cancel-booking.dto.ts  reopen-booking.dto.ts
    update-cancellation.dto.ts  create-transaction.dto.ts  reverse-transaction.dto.ts
    list-bookings.query.ts  calendar-bookings.query.ts  report-query.dto.ts
```

Guards: `@UseGuards(JwtGuard, MenuAccessGuard, RolesGuard)` + `@MenuAccess('menu:bookings')` (reports controller: `@MenuAccess('menu:booking_reports')`); `@Roles(...)` on super-only routes. All business checks live in services, never in controllers.

---

## 17. Complete API contracts

All under `/rest/v1`, JSON, JWT required. Money in/out as decimal strings with ≤ 2 decimals. Errors: Nest's standard `{ statusCode, message, error }` — 400 validation, 403 permission, 404 not found or not visible, 409 conflict (stale version, limit breach, state not allowed, duplicate). Every write returns the updated booking detail.

### Bookings (`menu:bookings`)

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/bookings` | `q` (number, title, client name/phone), `status[]`, `paymentStatus[]`, `clientId`, `dealId`, `assignedUserId`, `travelFrom`, `travelTo`, `createdFrom`, `createdTo`, `sort` (`travel_start`,`created_at`,`booking_number`; ±), `page`, `limit` ≤ 100 | `{ items, total, page, pageSize, totalPages }` (same shape as Reports list). Each item: number, title, client {id,name}, deal {id}, destination, travel dates, pax, net, netPaid, balanceDue, paymentStatus, status, displayStatus, assignee |
| GET | `/bookings/:id` | — | Booking + items + financials + transactions + `permissions` {canEdit, canConfirm, canComplete, canCancel, canReopen, canDelete, canRecordMoney, canSeeCosts} |
| GET | `/bookings/prefill` | `dealId` or `clientId` | Client, deal, suggested assignee, destination |
| GET | `/bookings/lookup/clients` | `q`, `limit` ≤ 20 | id, name, email, phone |
| GET | `/bookings/lookup/deals` | `clientId` | Deals of that client visible to the user in CRM, with pipeline + stage names |
| GET | `/bookings/lookup/catalogue` | `type` (`resort`/`package`), `q` | id, title, location, description, price |
| GET | `/bookings/lookup/assignees` | — | Active users the caller may assign (self only for staff) |
| POST | `/bookings` | `{ requestKey, clientId, dealId?, title, destination?, travelStart, travelEnd, adults, children, assignedUserId?, discount?, specialRequests?, internalNotes?, items?: Item[], confirm?: boolean, acknowledgeUnpaid?: boolean }` | 201. Replay of same `requestKey` returns the existing booking (200) |
| PATCH | `/bookings/:id` | `{ version, …any booking field }` | Rules §6 |
| POST | `/bookings/:id/items` | `{ version, item }` | |
| PATCH | `/bookings/:id/items/:itemId` | `{ version, …item fields }` | `supplierCost`, `cancellationSupplierCost` accepted from super roles only (403 otherwise) |
| DELETE | `/bookings/:id/items/:itemId` | `{ version }` | Not on completed/cancelled |
| POST | `/bookings/:id/confirm` | `{ version, acknowledgeUnpaid? }` | 409 `UNPAID_CONFIRMATION` if unpaid and not acknowledged |
| POST | `/bookings/:id/complete` | `{ version }` | |
| POST | `/bookings/:id/cancel` | `{ version, reason, cancellationCharge, itemCancellationCosts?: [{itemId, cost}] }` | Costs super only |
| PATCH | `/bookings/:id/cancellation` | `{ version, cancellationCharge?, itemCancellationCosts? }` | Super only; cancelled bookings |
| POST | `/bookings/:id/reopen` | `{ version, reason }` | `@Roles('superadmin')` |
| DELETE | `/bookings/:id` | `{ version }` | Draft without ledger entries |
| GET | `/bookings/:id/history` | `page` | 20 per page, `{ items, hasMore, page }` (same as client history) |
| GET | `/bookings/calendar` | `from`, `to` (≤ 62 days), `status[]` (default `confirmed,completed`) | Lightweight rows: id, number, title, client name, travel dates, status, displayStatus |

`Item` = `{ itemType, resortId?, packageId?, title, description?, location?, serviceStart?, serviceEnd?, quantity, unitPrice, supplierName?, supplierCost?, details? }`.

### Transactions (`menu:bookings`)

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/bookings/:id/transactions` | `{ requestKey, type: 'payment'\|'refund', amount, method, transactionDate, reference?, reason?, notes? }` | Limits §10. Replay of `requestKey` returns existing entry |
| POST | `/bookings/:id/transactions/:txId/reverse` | `{ requestKey, reason, transactionDate? }` | |

### Booking reports (`menu:booking_reports`)

Common query: `from`, `to` (`YYYY-MM-DD`, inclusive, IST; ≤ 366 days), `assignedUserId`, `status[]`, `format=json|csv`, `page`, `limit` ≤ 100 (JSON only; CSV returns all rows up to 50,000).

| Method | Path | Extra query | Access |
|---|---|---|---|
| GET | `/bookings/reports/summary` | `from`,`to` | Profit cards only for super roles |
| GET | `/bookings/reports/register` | `dateBasis=created\|travel`, `paymentStatus[]` | |
| GET | `/bookings/reports/payments` | `method[]`, `includeReversals` | |
| GET | `/bookings/reports/outstanding` | `travelFrom`,`travelTo` (optional) | |
| GET | `/bookings/reports/upcoming` | `days=7\|15\|30` (or 1–90) | |
| GET | `/bookings/reports/cancellations` | — | Cancellation profit columns super only |
| GET | `/bookings/reports/refunds` | `state=issued\|pending\|all` | |
| GET | `/bookings/reports/profitability` | `dateBasis=created\|travel`, `completeness=all\|complete\|incomplete` | `@Roles('superadmin','superuser')` |
| GET | `/bookings/reports/monthly` *(v1.1)* | `from`,`to` (month range) | |
| GET | `/bookings/reports/staff` *(v1.1)* | — | |
| GET | `/bookings/reports/catalogue` *(v1.1)* | `type` | |
| GET | `/bookings/reports/destinations` *(v2)* | — | |
| GET | `/bookings/reports/customers` *(v2)* | — | |

---

## 18. Frontend structure and pages

```
frontend: src/bookings/
  api.js                       fetch wrappers (same style as clients/api.js, API_BASE_URL)
  lib/money.js                 INR formatting, string→paise compare (no float math)
  lib/booking-rules.js         status labels/colours, displayStatus, payment status labels
  pages/
    bookings.jsx               Booking List           /erp/bookings
    booking-form.jsx           Create / Edit Booking   /erp/bookings/new, /erp/bookings/:id/edit
    booking-details.jsx        Booking Details         /erp/bookings/:id
    booking-reports.jsx        Booking Reports         /erp/bookings/reports (tabs per report)
  components/
    booking-filters.jsx  bookings-table.jsx  booking-status-badge.jsx  payment-status-badge.jsx
    booking-items-editor.jsx  catalogue-picker.jsx  financial-summary.jsx
    transactions-table.jsx  transaction-drawer.jsx  reverse-dialog.jsx
    cancel-drawer.jsx  confirm-dialog.jsx  reopen-dialog.jsx  booking-history.jsx
    linked-bookings.jsx        shared by CRM deal drawer and client details
    report-cards.jsx  report-table.jsx  report-export-button.jsx
    (v1.1) charts/*.jsx        Recharts wrappers
```

Wiring:
- `erplayout/nav.js`: add `{ key: 'menu:bookings', label: 'Bookings', to: '/erp/bookings', … }` after CRM.
- `App.jsx`: routes wrapped in `RequireMenuAccess menuKey="menu:bookings"`; reports route wrapped in `menu:booking_reports`. Reports link shown on the Bookings page only if the user has that grant.
- Reuse: `appcomponents/alert.jsx` (confirmations), `toast.jsx`, `loader.jsx`, `select.jsx`, `tooltip.jsx`, `drawer-backdrop.jsx`, `components/drawer-back.js`; `erplayout/components/page-header.jsx`, `empty-state.jsx`; client picker modelled on `clients/components/client-search-modal.jsx`; user picker modelled on `crm/components/user-select.jsx`; date filters modelled on `reports/components/report-date-filter.jsx`; tabs modelled on `crm/components/sliding-tabs.jsx`.
- Every money write generates `requestKey = crypto.randomUUID()` when the form opens and reuses it on retry; the submit button is disabled while saving.

Pages:
- **List**: search, filters (status, payment status, assignee for admins/super, travel range, created range), pagination (100/page), sort, "New booking". Rows link to details.
- **Create/Edit**: client & deal pickers with prefill, trip fields, items editor (catalogue picker per resort/package row), discount, live totals (display only; server recalculates), notes. Supplier cost inputs rendered only when `permissions.canSeeCosts`.
- **Details**: header (number, statuses, actions allowed by `permissions`), customer & travel, items, financial summary (profit block for super roles), payments/refunds/reversals table, cancellation & settlement panel, history.
- **Reports**: cards + report tabs with filters, paged tables, Export CSV.

---

## 19. CRM integration

Changes in **frontend** `crm/components/deal-details-drawer.jsx` only; **no backend CRM changes**, no new pipeline, no stage changes.

- **Create booking** button → `/erp/bookings/new?dealId=<id>`. Shown only if the user has `menu:bookings`.
- **Linked bookings** section using `linked-bookings.jsx` → `GET /bookings?dealId=<id>&limit=20`: booking number, travel dates, status, payment status, net amount, **View booking**. Lists only bookings the user can see under booking visibility; shows "N more" link to the filtered list.
- Booking create/status events write `client_activity_log` rows with `deal_id`, so they appear in the deal's existing History panel (needs labels in the frontend history renderer).
- Deal deleted (single, bulk, pipeline delete): FK sets `bookings.deal_id = NULL`; bookings unaffected.

---

## 20. Client integration

- **Frontend** `clients/components/client-details.jsx`: add `{ id: 'bookings', label: 'Bookings' }` to `TABS` (shown only with `menu:bookings`). Tab groups: Upcoming (confirmed, travel_start ≥ today), Ongoing, Completed, Cancelled, Drafts; each row shows number, dates, net amount, payment status; **Create booking** button → `/erp/bookings/new?clientId=<id>`. Data: `GET /bookings?clientId=<id>`, visibility applied.
- Client History: new actions `booking_created`, `booking_status_changed`, `booking_deleted` with labels in `ACTION_LABELS` (meta: booking number, from/to status).
- **Backend** `src/clients/clients.service.ts` delete paths (D12):
  - `remove(id)`: before deleting, count bookings for the client; if > 0 → `ConflictException("This client has 3 bookings. Clients with bookings can't be deleted.")`. Catch FK error `23503` as a race fallback with the same message.
  - `removeMany(ids)`: find ids with bookings; if any → 409 "4 of the selected clients have bookings and can't be deleted: Asha K, Ravi M, … Deselect them and try again." Nothing is deleted (atomic, as today).
  - `removeImportBatch(importId)`: before the first batch, if any client in the import has bookings → 409 "12 clients from this import have bookings, so the import can't be deleted." (Skipping them would make the frontend loop on `remainingCount` forever.)
  - Frontend shows these messages through the existing error toast; no UI logic change required.

---

## 21. Calendar integration

- **No backend calendar changes**, no rows in `calendar_events`.
- **Frontend** `calendar/`: a **Bookings** toggle (shown only with `menu:bookings`) plus status chips Draft / Cancelled (off by default); Confirmed and Completed on by default.
- Data: `GET /bookings/calendar?from&to&status[]` (visibility applied), fetched alongside `fetchCalendarEvents` for the visible range.
- The month grid has no multi-day bars: a booking adds a marker on **every day** of its travel range and appears in the day panel as "EW-2026-00042 · Munnar family trip · Asha K" with a status colour. Colours: confirmed = blue, ongoing = green, completed = grey, draft = dashed outline, cancelled = red strike-through.
- Click → `/erp/bookings/:id`. Read-only: no drag, no edit from the calendar.

---

## 22. Booking Reports architecture

```mermaid
flowchart LR
  B[(bookings)] --> F[[booking_financials view]]
  I[(booking_items)] --> F
  T[(booking_transactions)] --> F
  I --> IF[[booking_item_financials view]]
  B --> IF
  F --> Q[booking-reports.service<br/>SQL per report<br/>+ visibility filter<br/>+ date basis]
  IF --> Q
  T --> Q
  Q --> S[booking-serializer<br/>strip restricted columns]
  S --> J[JSON → report pages]
  S --> C[CSV export]
```

- Separate from daily Reports (`src/reports`, `reports`, `report_settings` unchanged).
- No reporting tables; queries read the views and the ledger. Re-evaluate only if a report exceeds ~2 s at production volume (§37).
- Every report query applies the same visibility predicate as the list (§27) and the same restricted-column rules as details.

---

## 23. Dashboard cards and charts

### v1 summary cards (`/bookings/reports/summary?from&to`)

Each card states its basis under the value.

| Card | Definition | Basis |
|---|---|---|
| Total bookings | Count, all statuses | `created_at` in range |
| Draft / Confirmed / Completed / Cancelled | Count by **current** status | `created_at` in range |
| Gross booking value | Σ `gross_amount` | confirmed + completed, `created_at` in range |
| Total discounts | Σ `discount` | same |
| Net booking value | Σ `net_amount` | same |
| Total collections | Σ payments − Σ payment reversals | `transaction_date` in range, any status |
| Total refunds | Σ refunds − Σ refund reversals | `transaction_date` in range |
| Outstanding balances | Σ `balance_due` | confirmed + completed, **as of now**, ignores date range |
| Cancellation charges due | Σ `charge_due` | cancelled, as of now |
| Pending refunds | Σ `refund_pending` | cancelled, as of now |
| Supplier costs *(super)* | Σ `supplier_cost_total` | confirmed + completed, `created_at` in range, complete only; "+ N incomplete" note |
| Gross profit *(super)* | Σ `gross_profit` | same |
| Profit margin *(super)* | Σ gross_profit ÷ Σ net_amount over complete bookings; "—" if Σ net = 0 | same |

### v1.1 charts (Recharts)

| Chart | Type | Data |
|---|---|---|
| Monthly booking trends | Column (count) + line (net value) | confirmed+completed by `created_at` month |
| Monthly collections | Column, refunds as negative column | ledger by `transaction_date` month |
| Monthly gross profit *(super)* | Column, incomplete share shaded | by `created_at` month |
| Booking status distribution | Horizontal bar (not pie) | current status counts |
| Staff performance | Horizontal bar per assignee | net value; collections |
| Popular destinations | Horizontal bar, top 10 | normalized destination, count |

---

## 24. Individual report definitions

| # | Report | Version | Rows | Columns | Default filter / basis |
|---|---|---|---|---|---|
| 1 | Booking Summary | v1 | Cards | §23 | Current month |
| 2 | Booking Register | v1 | One per booking | Number, created, client, destination, travel start–end, pax, net, paid (net_paid), balance, payment status, status, assignee | `created_at` (toggle `travel_start`) |
| 3 | Payments Collected | v1 | One per ledger entry of type payment (+ reversals of payments if `includeReversals`) | Date, booking, client, type, amount (reversals negative), method, reference, recorded by; footer totals by method | `transaction_date` |
| 4 | Outstanding Balances | v1 | Confirmed + completed with `balance_due > 0` | Booking, client, travel dates, net, paid, outstanding, days until departure (negative = past), assignee | as of now; sorted by travel_start |
| 5 | Upcoming Departures | v1 | Confirmed with `travel_start` in [today, today+N] | Booking, client, destination, dates, pax, payment status, balance, assignee | N = 7/15/30 |
| 6 | Cancellations | v1 | Cancelled bookings | Booking, client, cancelled at, cancelled by, reason, net (original), charge, net paid, refund pending, charge due, refunded; *(super)* cancellation costs, cancellation profit | `cancelled_at` |
| 7 | Refunds | v1 | Refund entries (+ refund reversals) **and** cancelled bookings with refund_pending > 0 | Date, booking, client, amount, method, reason, reference, recorded by, state (issued/pending/reversed) | `transaction_date` for issued; as-of-now for pending |
| 8 | Profitability *(super only)* | v1 | One per confirmed/completed booking | Gross, discount, net, supplier cost, gross profit, margin, completeness flag; header note: **"Estimated profitability from recorded selling prices and supplier costs. Not accounting profit."** Totals over complete rows; count of incomplete | `created_at` (toggle `travel_start`) |
| 9 | Staff Performance | v1.1 | One per assignee | Total, confirmed, completed, cancelled, net value, collections, *(super)* gross profit | `created_at`; collections by `transaction_date` |
| 10 | Package & Resort Performance | v1.1 | One per catalogue item (`resort_id`/`package_id`), plus "Not in catalogue" | Bookings (distinct), travellers (adults+children of bookings containing it — labelled "travellers on bookings containing this item"), item value (`item_net_amount`), *(super)* supplier cost, gross profit | confirmed+completed, `created_at` |
| 11 | Monthly Business | v1.1 | One per month | Bookings created, confirmed (by `confirmed_at`), completed (by `completed_at`), net value (by `created_at`), collections & refunds (by `transaction_date`), *(super)* supplier cost, gross profit | Month range |
| 12 | Destination | v2 | One per normalized destination | Bookings, net value, travellers | `created_at` |
| 13 | Customer Booking | v2 | One per client | Bookings, repeat flag (≥2 non-cancelled), total net value, net payments | `created_at` |

---

## 25. Report calculations and date filters

### Date bases

| Date | Column | Used by |
|---|---|---|
| Booking date | `bookings.created_at` (IST date) | Summary booking cards, Register (default), Profitability (default), Monthly counts/value, Staff, Catalogue, Destination, Customer |
| Travel date | `bookings.travel_start` | Register/Profitability toggle, Upcoming, Outstanding filter, Calendar |
| Confirmation date | `bookings.confirmed_at` | Monthly "confirmed" column |
| Completion date | `bookings.completed_at` | Monthly "completed" column |
| Payment date | `booking_transactions.transaction_date` (payment, reversal of payment) | Collections card, Payments report, Monthly collections |
| Refund date | `transaction_date` (refund, reversal of refund) | Refunds card/report, Monthly refunds |
| Cancellation date | `bookings.cancelled_at` | Cancellations report |

Example: booking created 10 Dec, ₹20,000 paid 5 Jan, travel 14 Feb → December Register/booking value, January Collections, February Upcoming/travel-date Register.

### Status contribution

| Metric | draft | confirmed | completed | cancelled |
|---|---|---|---|---|
| Booking counts | ✔ (own card) | ✔ | ✔ | ✔ (own card) |
| Gross / discount / net value | – | ✔ | ✔ | – (original value shown only in Cancellations) |
| Collections, refunds | ✔ | ✔ | ✔ | ✔ (cash is cash) |
| Outstanding balance | – | ✔ | ✔ | – (charge due shown separately) |
| Pending refunds, charge due | – | – | – | ✔ |
| Supplier cost, gross profit, margin | – | ✔ | ✔ | – (cancellation profit in Cancellations) |

Booking value is never presented as collections or revenue.

### Correctness rules
- Booking-level aggregates read `booking_financials` (one row per booking), so multi-item bookings never multiply counts or payments. Item-level reports use `booking_item_financials` and count bookings with `count(DISTINCT booking_id)`.
- All sums are SQL `numeric`; percentages via `nullif(denominator, 0)` → `NULL` shown as "—".
- Unknown supplier costs: incomplete bookings excluded from profit totals and counted separately; complete ones with zero cost are included as zero.
- Reversals are dated on their own `transaction_date`; a December payment reversed in January lowers January collections. Reports list reversals as separate, labelled rows.
- Dates use IST: `(created_at AT TIME ZONE $tz)::date`, with `$tz = REPORTS_TIMEZONE` from `src/reports/report-time.ts`; "today" from `zonedNow()`.
- Destination grouping key: `lower(regexp_replace(btrim(destination), '\s+', ' ', 'g'))`; display the most frequent original spelling; NULL → "Not set".
- **Current values**: reports reflect bookings as they are now. If a booking is edited, cancelled or reopened later, earlier months' booking-based figures change. Ledger-based figures (collections, refunds) only change when a new entry is dated in that month. This note is printed on the Reports page.
- Acceptance check: for any filter, Σ register `net_paid` over bookings = Σ ledger effect for those bookings; Σ summary values = Σ register rows (tested, §32).

---

## 26. CSV and Excel exports

- `format=csv` on every report endpoint, same filters and visibility, all rows up to 50,000 (409 asking to narrow the range above that).
- UTF-8 **with BOM** so Excel opens it correctly; `Content-Disposition: attachment; filename="booking-register_2026-12-01_2026-12-31.csv"`.
- Money as plain numbers with 2 decimals (no ₹ symbol) so Excel can sum them; dates `YYYY-MM-DD`.
- Restricted columns (supplier cost, profit, margin, cancellation costs/profit) are **omitted** for non-super users, not blanked.
- Cells starting with `=`, `+`, `-`, `@` (except numeric money) are prefixed with `'` to prevent formula injection.
- Native `.xlsx`: not in v1 (needs `exceljs`, §37 R3). CSV opens in Excel, which meets "Excel if practical".

---

## 27. Roles, permissions and visibility

### Menu grants
- `menu:bookings`: list, details, create, edit, money, calendar layer, CRM/client sections.
- `menu:booking_reports`: reports page and endpoints.
- Granted in Settings → Permissions like other menus; super roles bypass.

### Visibility predicate (one SQL fragment in `booking-access.ts`, used everywhere)
```sql
-- super roles: no filter
-- others:
(b.assigned_user_id = :me
 OR (:role = 'admin' AND b.deal_id IN (
       SELECT d.id FROM crm_deals d JOIN crm_pipelines p ON p.id = d.pipeline_id
       WHERE p.created_by = :me
          OR EXISTS (SELECT 1 FROM crm_pipeline_users u WHERE u.pipeline_id = p.id AND u.user_id = :me))))
```
This mirrors `ownDealsOnly` and `canManagePipeline` in `src/crm/crm-access.ts` (staff: own; admins: own + deals in pipelines they manage; super: all). Bookings the user cannot see return **404** (as CRM does). See §37 R1 for admin-created bookings without a deal.

Applied to: list, details, prefill, deal section, client tab, calendar, history, every report and export, transactions.

### Action matrix (on bookings the user can see)

| Action | staff (assignee) | admin | superadmin | superuser |
|---|---|---|---|---|
| Create (assign to self) | ✔ | ✔ | ✔ | ✔ |
| Assign to others | – | ✔ | ✔ | ✔ |
| Edit draft/confirmed, items | ✔ | ✔ | ✔ | ✔ |
| Confirm, complete | ✔ | ✔ | ✔ | ✔ |
| Cancel draft | ✔ | ✔ | ✔ | ✔ |
| Cancel confirmed | – | ✔ | ✔ | ✔ |
| Reopen | – | – | ✔ | – |
| Delete draft (no ledger) | ✔ | ✔ | ✔ | ✔ |
| Record payment/refund/reversal | ✔ | ✔ | ✔ | ✔ |
| See / edit supplier costs, profit, cancellation costs | – | – | ✔ | ✔ |
| Edit cancellation settlement | – | – | ✔ | ✔ |
| Profitability report | – | – | ✔ | ✔ |

### Restricted data enforcement
`booking-serializer.ts` is the only code that turns rows into API output. For non-super viewers it removes `supplierCost`, `cancellationSupplierCost`, `supplierCostTotal`, `supplierCostKnown`, `grossProfit`, `profitMargin`, `profitComplete`, `cancellationCostTotal`, `cancellationProfit`. Report column lists are role-dependent; CSV uses the same lists. Activity-log meta for cost changes is written with a `restricted: true` flag and its values are stripped for non-super viewers. Tests assert no restricted key appears in any non-super response (§32).

---

## 28. Validation and business rules

| Rule | Where |
|---|---|
| Field lengths, ranges, dates, enums, money format (`^\d{1,10}(\.\d{1,2})?$`) | DTOs (class-validator) + DB CHECKs |
| Client exists; deal exists, belongs to client, visible in CRM | Service (`CrmService.getVisiblePipeline` after loading the deal) |
| Catalogue id exists and matches item type | Service + FK + CHECK |
| `discount ≤ gross` | Service, under lock |
| `net_amount ≥ net_paid` on non-cancelled edits | Service, under lock |
| ≥ 1 item to confirm | Service |
| Complete only when today ≥ `travel_end` (IST) | Service |
| Cancellation charge ≤ net amount; reason required | DTO + Service + CHECK |
| Ledger limits | Service (§10) + DB uniqueness/trigger |
| `transaction_date` not in the future (IST) and not before 2020-01-01 | DTO + Service |
| Staff can assign only themselves; assignee must be active | Service |
| Locked fields on completed/cancelled | Service |
| Super-only fields sent by others | 403 "Only superadmin and superuser can set supplier costs." |

---

## 29. Concurrency and transactional consistency

- Every write that touches a booking, its items or its ledger runs in **one** `db.transaction`, first `SELECT … FROM bookings WHERE id = $1 FOR UPDATE` (Drizzle `.for('update')`), then reads `booking_financials`, validates, writes, logs, bumps `version`/`updated_at`.
- Two simultaneous payments on one booking serialize on the row lock; the second sees the first's effect and fails the limit if it would overpay.
- Optimistic locking: edits compare the client's `version` with the locked row → 409 if different.
- Idempotency: `request_key` unique on bookings and transactions. On unique violation (`isUniqueViolation` from `src/crm/db-errors.ts`), the service returns the existing row if it belongs to the same booking/user, else 409.
- Client deletion vs booking creation race: FK `RESTRICT` guarantees integrity; the delete path maps `23503` to the friendly 409.
- Deal deletion vs booking creation race: FK `SET NULL` after the fact; creation validates the deal inside the transaction (`FOR SHARE` on the deal row).
- Booking number: `nextval` is atomic; gaps (rolled-back inserts) are acceptable and documented.

---

## 30. Activity logging and audit history

`booking_activity_log` actions (CHECK list):
`created`, `updated` (meta.changes: `{field: [from, to]}`), `item_added`, `item_updated`, `item_removed`, `confirmed`, `completed`, `cancelled` (reason, charge, net_paid at that time), `cancellation_updated`, `reopened` (reason, previous status, previous settlement values), `payment_recorded`, `refund_recorded`, `transaction_reversed` (target id, type, amount, reason), `assignee_changed`, `deal_linked`, `deal_unlinked`.

- Written via `logBookingActivities(tx, entries)` in the same transaction as the change; `actor_name` stored at write time.
- Mirror entries in `client_activity_log` (with `deal_id` when linked): `booking_created`, `booking_status_changed`, `booking_deleted`.
- Deal deletion clearing `deal_id` is done by the FK and is **not** logged in the booking log (no CRM code change); the booking's `created`/`deal_linked` entries keep the pipeline name in meta.
- History endpoint pages 20 at a time, newest first; restricted meta stripped for non-super viewers.

---

## 31. Error handling and edge cases

| Case | Behaviour |
|---|---|
| Stale `version` | 409, "changed by someone else, reload" |
| Double click on Save / Record payment | Same `requestKey` → one row; UI disables button while saving |
| Overpayment attempt | 409 with the maximum allowed amount |
| Refund above limit | 409 with the refundable amount |
| Reversing an already-reversed entry | 409 "already reversed" (also DB unique) |
| Zero-value booking (all items ₹0) | Net 0, payment status `paid`, margin "—", no division errors |
| Booking with no items | Allowed as draft; cannot confirm |
| Unknown supplier cost | Profit "Incomplete" badge; excluded from profit totals |
| Catalogue item deleted later | Item keeps snapshot; link becomes NULL, shown "No longer in catalogue" |
| Deal deleted | Booking shows "Linked deal was deleted" if activity has a deal but `deal_id` is NULL |
| Assigned user deleted | `assigned_user_id` NULL → visible to super roles (and admins via deal); "Unassigned" filter; reassign |
| Assigned user deactivated | Keeps bookings; cannot be chosen for new assignments |
| Client delete with bookings | 409 with counts/names (§20) |
| Cancel with nothing paid and charge > 0 | `charge_due` = charge |
| Reopen after refunds | Balance due increases by refunds; shown in a warning before confirming the reopen |
| Edit dates of confirmed booking so travel_end moves past/future | Allowed; completion rule re-evaluated |
| Report range > 366 days or CSV > 50,000 rows | 400 / 409 asking to narrow filters |
| User lacks `menu:bookings` | Bookings sections/buttons hidden in CRM, client and calendar; API 403 |
| Timezone near midnight | IST dates from `zonedNow()`; tests cover 23:59/00:01 IST |

---

## 32. Testing strategy

New **dev** dependencies (backend only): `jest`, `ts-jest`, `@types/jest`, `@nestjs/testing`, `supertest`, `@types/supertest`. Scripts: `npm test` (unit), `npm run test:int` (integration).

Test database: a separate Postgres from `TEST_DATABASE_URL` (a Neon branch or local `postgres:16` container). Integration setup runs `scripts/migrate.cjs` against it once, then each test truncates booking/client/CRM tables. Tests refuse to run if `TEST_DATABASE_URL` equals `DATABASE_URL`.

| Area | Type | Key cases |
|---|---|---|
| Money helpers | Unit | parsing, paise conversion, limit comparisons |
| Financial view | Integration | gross/net/paid/balance; unknown vs zero cost; margin with net 0 |
| Discount allocation | Integration | Σ alloc = discount for random items (property-style loop), gross 0, single item, 0.01 rounding |
| Partial payments | Integration | advance → partial → full; overpay rejected |
| Refunds & reversals | Integration | refund limits active/cancelled; reverse payment/refund; double reversal rejected; reversal of reversal rejected; ledger UPDATE/DELETE rejected by trigger |
| Cancellation settlement | Integration | ₹10,000 paid, ₹2,000 charge → ₹8,000 pending → refund → `refunded`; charge > paid → `charge_due` → payment → `settled`; reopen after refund |
| Concurrent payments | Integration | two parallel payments that together overpay → exactly one succeeds |
| Duplicate submissions | Integration | same `requestKey` twice (sequential and parallel) → one row |
| Status rules | Integration | each transition × role; complete before travel_end rejected; timestamps after reopen/cancel again |
| Permissions & visibility | Integration (HTTP via supertest) | staff sees own only; admin sees managed-pipeline deals' bookings; super sees all; 404 for invisible; **no restricted keys** in non-super JSON, history and CSV |
| Reports | Integration | date bases (Dec/Jan/Feb example); multi-item no double count; cancelled excluded from outstanding; summary = Σ register; collections = Σ ledger |
| Regressions | Integration | client remove/removeMany/removeImportBatch with and without bookings; CRM deal delete, bulk delete and pipeline delete set `deal_id` NULL and keep bookings; client_activity_log old actions still accepted; calendar list unchanged |

Frontend: no test framework exists; v1 relies on `oxlint` plus a written manual QA checklist (in the PR) covering each page, role and integration point.

---

## 33. Phase-wise implementation plan

| Phase | Work | Done when |
|---|---|---|
| 0 | Owner approves this plan and §37 decisions; confirm current frontend source (§37 R5) | Decisions recorded at top of this doc |
| 1 | Test harness (Jest, test DB) | `npm run test:int` runs an empty suite against the test DB |
| 2 | Migrations 0029–0031, Drizzle schema | Migrations apply on a Neon branch of prod; view/constraint tests pass |
| 3 | Backend core: bookings CRUD, items, lookups, prefill, visibility, serializer, activity log, status flow | API tests for rules, roles, visibility pass |
| 4 | Ledger and cancellation settlement | All money and concurrency tests pass |
| 5 | Changes to existing backend: client delete guards | Regression tests pass |
| 6 | Frontend: list, form, details, transactions, cancel/reopen | Manual QA checklist for all roles |
| 7 | Frontend integrations: CRM deal section, client tab + history labels, calendar layer, nav | QA checklist; existing CRM/client/calendar flows unchanged |
| 8 | Booking reports v1: summary cards, 7 report tables + profitability, CSV | Report tests pass; totals cross-checked with details |
| 9 | Release: migrate prod, grant menus, smoke test | Owner sign-off |
| 10 (v1.1) | Recharts, charts, Staff, Catalogue, Monthly reports | — |
| 11 (v2) | Destination, Customer reports | — |

Frontend phases 6–8 may start after phase 3's API contract is merged, against a dev database.

---

## 34. Version-wise feature breakdown

| Feature | v1 | v1.1 | v2 |
|---|---|---|---|
| Bookings module, manual creation (menu, CRM, client), items (resort, package, transport, activity, other) | ✔ | | |
| Supplier costs, pricing, discount, profit (super only) | ✔ | | |
| Status workflow, reopen, timestamps | ✔ | | |
| Payments, refunds, reversals, cancellation settlement | ✔ | | |
| CRM Create booking + Linked bookings; client tab; calendar layer; activity history | ✔ | | |
| Summary cards; reports: Summary, Register, Payments, Outstanding, Upcoming, Cancellations, Refunds, Profitability; filters; CSV | ✔ | | |
| Native `.xlsx` export | | if approved | |
| Recharts + 6 dashboard charts | | ✔ | |
| Staff Performance, Package & Resort Performance, Monthly Business reports | | ✔ | |
| Destination, Customer Booking reports; other analytics | | | ✔ |

---

## 35. Changes required in existing modules

| Module | File(s) | Change | Risk |
|---|---|---|---|
| App | `src/app.module.ts` | Register `BookingsModule` | None |
| Schema | `src/schema/index.ts`, new `src/schema/bookings.ts`; `src/schema/clients.ts` | Export new tables; extend `CLIENT_ACTIVITY_ACTIONS` | Low |
| DB | `client_activity_log` constraint | Swap CHECK to add three actions (migration 0031) | Low; additive |
| Access | `access_items` rows | Two new menu items; Calendar description text | None; no grants changed |
| Clients (backend) | `src/clients/clients.service.ts` (`remove`, `removeMany`, `removeImportBatch`) | Block deletion of clients with bookings, clear 409 | Low; only affects clients that have bookings |
| CRM (backend) | — | **None** (FK `SET NULL` handles deal/pipeline deletion; `CrmService` reused via module export) | None |
| Calendar (backend) | — | **None** | None |
| Daily Reports | — | **None** | None |
| Settings / users | — | **None** (FK `SET NULL` on user delete) | None |
| Frontend nav/routes | `erplayout/nav.js`, `App.jsx` | Bookings item and routes | None |
| Frontend CRM | `crm/components/deal-details-drawer.jsx` | Create booking button, Linked bookings section; history labels for booking actions | Low |
| Frontend Clients | `clients/components/client-details.jsx` | Bookings tab; `ACTION_LABELS` for booking actions | Low |
| Frontend Calendar | `calendar/pages/*`, `calendar/components/calendar-grid.jsx`, `side-panels.jsx`, `calendar/api.js` (or a call into `bookings/api.js`) | Bookings toggle, markers, day-panel entries | Medium (UI layout); calendar data flow unchanged |
| Backend package.json | dev deps + test scripts | §32 | None at runtime |
| Frontend package.json | `recharts` (v1.1) | §23 | Bundle size (~100 KB gz est.) |

---

## 36. Out-of-scope functionality

Online/customer self-booking; availability, inventory or room blocking; supplier master, supplier payments and payables; GST, tax invoices, credit notes, accounting ledgers, revenue recognition; multi-currency; traveller passport/ID records; PDF vouchers and invoices; email/SMS/WhatsApp and in-app notifications for bookings; automatic booking creation; CRM won/lost stages or new pipelines; historical report snapshots; partial reversals; booking import; approval workflows; frontend automated tests.

---

## 37. Remaining risks and unresolved decisions

**Decisions needing owner approval**

| # | Item | Recommendation |
|---|---|---|
| R1 | **Admin visibility of bookings without a deal.** Pure CRM mirroring means an admin who creates a booking with no deal and assigns it to a staff member can no longer see it. | Also let admins see bookings **they created** (`OR b.created_by = :me` for admins). Small, predictable deviation from CRM. |
| R2 | **Reopen is superadmin only** (as instructed), unlike other super-only actions which include superuser. | Confirm superuser is intentionally excluded. |
| R3 | **Native Excel (.xlsx)** needs `exceljs` (backend dependency). | v1 CSV with BOM only; add `exceljs` in v1.1 if users need formatted sheets. |
| R4 | **Test dependencies and test database** (`jest`, `ts-jest`, `@types/jest`, `@nestjs/testing`, `supertest`, `@types/supertest`; a Neon branch or local Postgres for `TEST_DATABASE_URL`). | Approve; use a dedicated Neon branch. |
| R5 | **Local frontend copy may be stale.** `erp_fron` is not a git repository, and `docs/reports-module.md` describes a shared `PageBar` component that does not exist in `erp_fron/src`. | Provide/clone the current frontend repo before phase 6; re-check §18/§35 paths then. |
| R6 | **Added payment status `charge_due`** (not in the requested list) to show outstanding cancellation charges. | Approve. |
| R7 | **Reversals dated on their own date** (a December payment reversed in January reduces January collections). | Approve (matches "actual transaction dates"). |
| R8 | **Supplier cancellation costs per item** and only super roles can enter them, so admin-cancelled bookings show "cancellation costs incomplete" until a super user fills them. | Approve. |
| R9 | **Draft deletion is permanent** (only drafts with no ledger entries), not soft delete. | Approve; audit kept in client history. |
| R10 | **Confirmed bookings can be cancelled only by admin and super roles**; staff can cancel drafts. | Approve. |
| R11 | Booking numbers use one global sequence (`EW-2027-00043` follows `EW-2026-00042`), not reset yearly; gaps possible. | Approve. |
| R12 | Supplier name stays visible to all booking users (only costs are restricted). | Approve or restrict too. |

**Risks**

| Risk | Mitigation |
|---|---|
| Visibility SQL duplicates CRM's rule in SQL form; CRM rule changes could drift | Comment linking to `crm-access.ts`; integration test comparing deal visibility with booking visibility |
| View performance at scale | Indexes in §14; measure with production-size seed; materialize only with evidence |
| Calendar UI with many bookings per day | Day panel paging already exists; markers capped per day |
| Money as strings in the frontend | `lib/money.js` with paise integers; never `parseFloat` for comparisons |
| Neon serverless connection limits under report exports | CSV row cap; queries use existing pool |

---

## 38. Acceptance criteria

**Bookings**
1. A user with `menu:bookings` can create a booking from the menu, a CRM deal (client, deal, assignee prefilled) and a client (client prefilled), with several items of different types.
2. Booking numbers are unique, server-generated and never reused; double-clicking Save creates one booking.
3. Catalogue price changes or deletions do not change existing bookings.
4. Status transitions, permissions, timestamps and locks behave exactly as §8 and §27; nothing completes automatically.
5. Confirming with nothing paid shows a warning and requires acknowledgement.

**Money**
6. Gross, discount, net, paid, balance, settlement and payment status match §9–§12 for the test scenarios, including ₹10,000 paid / ₹2,000 charge → ₹8,000 refundable.
7. Two simultaneous payments cannot overpay; the same request key never creates two entries; an entry cannot be reversed twice; ledger rows cannot be updated or deleted.
8. Cancelled bookings never appear in Outstanding Balances; their charges due appear separately.
9. Item discount allocations always sum exactly to the booking discount.

**Security**
10. Staff see only their bookings; admins see theirs plus bookings on deals in pipelines they manage; super roles see all — in lists, details, CRM, client tab, calendar, reports and CSV.
11. No supplier cost, profit or margin value appears in any response, history entry or export for staff or admins.

**Integrations**
12. CRM deal details show Create booking and Linked bookings; deleting a deal or pipeline keeps its bookings with no deal.
13. Client details show a Bookings tab and booking events in History; deleting a client with bookings (single, bulk, import batch) fails with a clear message and deletes nothing.
14. The calendar shows bookings on every travel day when the toggle is on (draft/cancelled hidden by default) and opens details on click; no `calendar_events` rows are created.
15. Existing CRM, client, calendar and daily-report behaviour is unchanged for users and data without bookings (regression tests pass).

**Reports**
16. The eight v1 reports and summary cards use the date bases and status rules of §25; summary totals equal register totals; collections equal the ledger.
17. Profitability is labelled as estimated, separates incomplete bookings, and is visible to super roles only.
18. Every report exports to CSV with the same filters, visibility and column restrictions.
