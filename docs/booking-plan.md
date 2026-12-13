# Booking Management — Implementation Plan (v1)

| | |
|---|---|
| Status | **Implemented (backend + frontend), pending review and migration on Neon.** |
| Date | 2026-12-13 |
| Replaces | `booking-management-final-plan.md` (external 1,241-line plan) for v1 scope. That plan's ledger, refunds, cancellation settlement, items-per-booking and 8 reports are **out of scope**; this document is the v1 contract. |
| Backend | `erpnestbackend` — NestJS 10, Drizzle ORM 0.45, Postgres (Neon) |
| Frontend | `erpfrontend` — React 19, Vite, React Router 7 |
| API base | `/rest/v1` |
| New menu | `menu:bookings` (granted by super roles in Settings → Permissions) |

---

## 1. What a booking is (v1)

One booking = one client, one trip, **one** service — either a **resort** or a **package** — selected in tabs. It carries dates, members, notes, a money total, zero or more payments (each with an invoice id or an uploaded receipt), a lifecycle status, a derived payment status, an activity history, and optionally **one** calendar event.

Bookings are a **separate module**, not a CRM pipeline. They link to a client (`clients` row). A booking can optionally be created from a CRM deal (see §18); it never changes deals, pipelines or stages.

```
clients ──< bookings ──< booking_payments        (money + receipt files)
               │
               ├──> resorts  (trip_type = 'resort',  per-night price)
               ├──> tour_packages (trip_type = 'package', total price)
               ├──< booking_activity_log  (History tab)
               └──o calendar_events       (type = 'booking', one per booking)
```

### In scope

1. Bookings menu, list page, create/edit drawer, details drawer with a **History** tab.
2. Resort or package trip (tabs), first 20 catalogue rows + search.
3. Client as **Existing** (20 latest + search) or **New** (typed, saved straight into `clients`).
4. Lifecycle status + payment status (two columns, one dropdown in the UI).
5. Payments with invoice id **or** receipt upload to object storage; payment history.
6. Superadmin / superuser assigns **any** active staff member with `menu:bookings`.
7. A booking appears on the calendar **automatically** as soon as it is **partially paid or paid** — whether its status is Pending or Confirmed. Unpaid bookings never appear. No manual "Add to calendar" button.
8. Calendar: real `calendar_events` row with new type `booking`, opening the shared booking details drawer.
9. "Booking" item in the calendar's Add-event menu, **disabled**, with the note *"Bookings can be created under the bookings page for now."*
10. Full activity history per booking: **every** edit (field-level old → new), status, assignment, payment and calendar change, including automatic ones.

### Out of scope (v1)

Multiple items per booking, per-item supplier cost, discounts, profit/margin, refunds and reversals, cancellation settlement (`charge_due` / `refund_pending`), reports and CSV export, charts, booking import, notifications, PDF vouchers, GST, multi-currency, editing a booking after it is cancelled.

---

## 2. Decisions

| # | Decision |
|---|---|
| B1 | Bookings are their own module with own tables; clients are linked by `client_id` (NOT NULL). |
| B2 | One service per booking: `trip_type` ∈ `resort` \| `package`, exactly one catalogue FK set **at creation** (service-enforced). The DB only checks that each FK matches the type, so a catalogue row may later be deleted and its FK set NULL without breaking the row. |
| B3 | **Two status axes.** `status` = `pending` \| `confirmed` \| `cancelled`. `payment_status` = `unpaid` \| `partially_paid` \| `paid`, recalculated server-side from payments vs `total_amount`. The UI shows one dropdown with five labels, but only **Pending / Confirmed / Cancelled are actions**; Partially paid and Paid are derived from `booking_payments` and are rendered disabled until the money exists (choosing one opens the payment form instead of writing a state). |
| B4 | Money is `numeric(12,2)`; API returns decimal **strings** (same convention as the rest of the ERP). |
| B5 | Resort price is **per night** (`resorts.price`), snapshot into `unit_price`; `nights = travel_end − travel_start` (min 1); `total_amount = unit_price × nights`. Package: `total_amount` defaults to `tour_packages.price` and stays editable (negotiated price); nights are informational from `total_days`. |
| B6 | Travel start and end are entered manually and are required — the calendar needs them. |
| B7 | Payments are append-only rows. Each needs `invoice_id` **or** an uploaded receipt. `paid_at` is the date money moved. |
| B8 | A **new** client is created immediately in `clients` (source `manual`) in the same transaction as the booking — no deferred "add as client" step. |
| B9 | Calendar events of type `booking` are created **only** by the bookings module. `POST /calendar/events` rejects `type: 'booking'` with the required message. |
| B10 | One calendar event per booking (`UNIQUE (booking_id) WHERE booking_id IS NOT NULL`). |
| B11 | **Calendar visibility follows payment only.** A booking has a live calendar event exactly when `payment_status ∈ (partially_paid, paid)` and `status <> 'cancelled'`. `status` (Pending / Confirmed) does not matter — a pending booking with an advance shows. The event is created, restored or soft-deleted by the server in the same transaction as the payment change; there is no manual add/remove. Recording a payment does **not** change `status` (no auto-confirm). |
| B15 | **Permissions follow the existing module pattern.** Settings grants only the `menu:bookings` menu (no per-action permissions, no change to `access` / `access_items` handling). Actions inside Bookings are decided by role + ownership in `booking-access.ts`, like `calendar.policy.ts` and `crm-access.ts`. `superuser` is treated the same as `superadmin` everywhere. |
| B16 | **Every change is logged.** Every write path writes `booking_activity_log` rows in the same transaction, with old → new values for each changed field. Server-driven changes (payment status recompute, calendar sync) are logged too, as system effects of the user action that caused them. |
| B12 | Bookings use optimistic locking (`version`) like `calendar_events`. |
| B13 | No soft delete for bookings: a pending booking with no payments may be deleted; everything else is cancelled and kept. |
| B14 | Booking users see all bookings (no per-user visibility scoping in v1). |

---

## 3. Schema

Money columns use Drizzle `numeric` **default string mode** (not `mode: 'number'` as `resorts.price` does).

### 3.1 `bookings`

| Column | Type | Constraints |
|---|---|---|
| `id` | serial | PK |
| `booking_number` | text | NOT NULL, UNIQUE — `EW-<year>-<seq>`, year in `REPORTS_TIMEZONE` |
| `trip_type` | text | NOT NULL, CHECK in (`resort`,`package`) |
| `trip_title` | text | NOT NULL — snapshot of the catalogue label (`location` plus category/days for packages), so the booking still reads correctly after the catalogue row is deleted |
| `resort_id` | integer | NULL, FK `resorts(id)` ON DELETE SET NULL — display comes from `trip_title`, so this may become NULL |
| `package_id` | integer | NULL, FK `tour_packages(id)` ON DELETE SET NULL — same |
| `client_id` | integer | NOT NULL, FK `clients(id)` **ON DELETE RESTRICT** |
| `assigned_user_id` | uuid | NULL, FK `users(id)` ON DELETE SET NULL |
| `status` | text | NOT NULL DEFAULT `'pending'`, CHECK in (`pending`,`confirmed`,`cancelled`) |
| `payment_status` | text | NOT NULL DEFAULT `'unpaid'`, CHECK in (`unpaid`,`partially_paid`,`paid`) |
| `travel_start` | date | NOT NULL |
| `travel_end` | date | NOT NULL |
| `nights` | integer | NOT NULL DEFAULT 1, CHECK `>= 1` |
| `members` | integer | NOT NULL DEFAULT 1, CHECK `BETWEEN 1 AND 500` |
| `unit_price` | numeric(12,2) | NULL — resort per-night snapshot (NULL for packages) |
| `total_amount` | numeric(12,2) | NOT NULL DEFAULT 0, CHECK `>= 0` |
| `total_overridden` | boolean | NOT NULL DEFAULT false — true once a user typed the total, so date changes stop recalculating it (§5 rule 2); `totalAmount: null` resets it |
| `notes` | text | NULL, ≤ 4000 |
| `confirmed_at` | timestamptz | NULL |
| `cancelled_at` / `cancelled_by` / `cancel_reason` | timestamptz / uuid / text | NULL; FK users ON DELETE SET NULL |
| `version` | integer | NOT NULL DEFAULT 1 |
| `created_by` | uuid | NULL, FK users ON DELETE SET NULL |
| `created_at` / `updated_at` | timestamptz | NOT NULL DEFAULT now() |

```sql
CHECK (travel_end >= travel_start)
CHECK (resort_id  IS NULL OR trip_type = 'resort')
CHECK (package_id IS NULL OR trip_type = 'package')
CHECK (status <> 'confirmed' OR confirmed_at IS NOT NULL)
CHECK (status <> 'cancelled' OR (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL))
CHECK (status =  'cancelled' OR (cancelled_at IS NULL AND cancelled_by IS NULL AND cancel_reason IS NULL))
```

The one-way FK CHECKs are deliberate: `ON DELETE SET NULL` must be able to null a reference when a resort or package is deleted, and the snapshot columns (`trip_title`, `unit_price`, `total_amount`) keep the booking readable afterwards. "Exactly one catalogue reference at creation" is enforced in the service, not the database.

`payment_status` cannot be a cross-table CHECK; it is recomputed in the service inside the booking row lock after every payment **or `total_amount`** change:

```
sum(payments) = 0                      -> 'unpaid'
0 < sum(payments) < total_amount        -> 'partially_paid'
sum(payments) >= total_amount (or 0 total) -> 'paid'
```

### 3.2 `booking_payments`

| Column | Type | Constraints |
|---|---|---|
| `id` | serial | PK |
| `booking_id` | integer | NOT NULL, FK `bookings(id)` **ON DELETE CASCADE** |
| `amount` | numeric(12,2) | NOT NULL, CHECK `> 0` |
| `invoice_id` | text | NULL, ≤ 200 |
| `receipt_key` | text | NULL — object-storage key |
| `receipt_name` | text | NULL — original filename |
| `receipt_content_type` | text | NULL — `image/*` or `application/pdf` |
| `receipt_size` | integer | NULL, CHECK `>= 0` |
| `note` | text | NULL, ≤ 1000 |
| `paid_at` | date | NOT NULL — not in the future (IST) |
| `recorded_by` | uuid | NULL, FK users ON DELETE SET NULL |
| `recorded_by_name` | text | NULL — snapshot for history |
| `created_at` | timestamptz | NOT NULL DEFAULT now() |

```sql
CHECK (invoice_id IS NOT NULL OR receipt_key IS NOT NULL)
```

Storage: reuse `StorageService.upload(key, buffer, contentType)` and `signDownloadUrl(key, fileName)` with key `bookings/<bookingNumber>/receipts/<uuid>.<ext>` (uploaded before the payment row exists; deleted again if the transaction fails); 10 MB limit, `image/png|jpeg|webp` and `application/pdf`, mirroring the reports attachment pattern (`FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } })`).

### 3.3 `booking_activity_log`

`id`, `booking_id` (FK CASCADE), `actor_id` (FK SET NULL), `actor_name`, `action`, `meta jsonb DEFAULT '{}'`, `created_at`.

`action` CHECK: `created`, `updated`, `client_changed`, `trip_changed`, `status_changed`, `payment_status_changed`, `assigned`, `payment_added`, `payment_removed`, `calendar_added`, `calendar_removed`, `calendar_updated`.

`meta` examples: `{"changes":{"total_amount":["25000.00","27000.00"],"notes":["old text","new text"]}}`, `{"from":"pending","to":"confirmed"}`, `{"from":"unpaid","to":"partially_paid","paid":"10000.00","total":"25000.00"}`, `{"paymentId":12,"amount":"10000.00","invoiceId":"INV-1042","receiptName":"receipt.jpg"}`, `{"fromUserId":null,"fromUsername":null,"toUserId":"…","toUsername":"asha"}`, `{"eventId":88,"reason":"payment_recorded"}`.

Logging rules:

- Every service method that writes `bookings` or `booking_payments` also writes its log rows **in the same transaction** — no write path may skip it.
- `updated` carries **every** changed field (dates, nights, members, total, unit price, notes) with old and new values; long text such as notes is stored in full.
- Changing the client or the resort/package is logged as `client_changed` / `trip_changed` with old and new id + label snapshot.
- Automatic effects are logged as their own rows with `meta.system = true` and the actor of the action that caused them (e.g. a payment that flips `payment_status` and creates the calendar event writes `payment_added`, `payment_status_changed` and `calendar_added`).
- Log rows are never updated or deleted, except by the FK cascade when a pending booking with no payments is deleted.

### 3.4 `calendar_events` changes

```sql
ALTER TABLE calendar_events
  ADD COLUMN IF NOT EXISTS booking_id integer REFERENCES bookings(id) ON DELETE CASCADE;

-- extend type
ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_type_valid;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_type_valid
  CHECK (type IN ('task','announcement','meeting','followup','booking'));

-- booking events are scheduled or cancelled
ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_status_by_type;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_status_by_type CHECK (
     (type = 'task'       AND status IN ('assigned','progress','on_review','completed','on_hold','request_cancelation','cancelled','failed'))
  OR (type IN ('announcement','meeting') AND status IN ('scheduled','cancelled'))
  OR (type = 'followup'   AND status IN ('assigned','completed','cancelled'))
  OR (type = 'booking'    AND status IN ('scheduled','cancelled'))
);

-- a booking event may or may not have an assignee (the assigned staff)
ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_assignee_by_type;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_assignee_by_type CHECK (
     (type IN ('task','followup') AND assignee_id IS NOT NULL)
  OR (type IN ('announcement','meeting') AND assignee_id IS NULL)
  OR (type = 'booking')
);

-- booking_id only on booking events, exactly one event per booking
ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_booking_link;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_booking_link
  CHECK ((type = 'booking') = (booking_id IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS calendar_events_booking_unique
  ON calendar_events (booking_id) WHERE booking_id IS NOT NULL;
```

Existing rows satisfy every new CHECK (`type <> 'booking'` and `booking_id IS NULL`). The visibility/priority CHECKs already force `NULL` for any non-meeting/non-task type.

### 3.5 Indexes

```sql
bookings (client_id) · (status) · (payment_status) · (assigned_user_id)
bookings (travel_start, travel_end) · (created_at)
booking_payments (booking_id, paid_at)
booking_activity_log (booking_id, created_at DESC, id DESC)
```

---

## 4. Migrations

Runner: `scripts/migrate.cjs` — one transaction per file, recorded in `app_migrations`, advisory-locked. Latest on disk is `0028_clients_unique_contact.sql`.

| File | Contents |
|---|---|
| `0029_create_bookings.sql` | `booking_number_seq`, `bookings`, `booking_payments`, `booking_activity_log`, CHECKs, indexes |
| `0030_calendar_booking_events.sql` | `calendar_events.booking_id`, widened type/status/assignee CHECKs, link CHECK, unique index |
| `0031_booking_access_item.sql` | `INSERT INTO access_items (code,type,name,description,display_order) VALUES ('menu:bookings','menu','Bookings','Trips booked for clients.',4) ON CONFLICT (code) DO NOTHING;` then shift `resorts 4→5, packages 5→6, reports 6→7, settings 7→8`. **No grants** (explicit-grant model from `0017_explicit_menu_grants.sql`). |

Rules: additive only; rehearse on a Neon branch; keep a down script in the PR description. `src/schema/bookings.ts` added and re-exported from `src/schema/index.ts` in the same PR; `calendarEventTypes` in `src/schema/calendar.ts` gains `'booking'`.

---

## 5. Status, transitions and money rules

| Transition | Who | Preconditions | Effect |
|---|---|---|---|
| create → `pending` | any `menu:bookings` | required fields valid | `created_at`, activity `created` |
| `pending` → `confirmed` | creator, assignee, admin, superadmin, superuser | dates valid, total ≥ 0 | `confirmed_at` set once; activity `status_changed` |
| `pending`/`confirmed` → `cancelled` | creator, assignee, admin, superadmin, superuser | reason 1–1000 chars; not already cancelled | `cancelled_at`, `cancelled_by`, `cancel_reason`; linked calendar event → `cancelled` with `cancel_reason` |
| payment added | creator, assignee, admin, superadmin, superuser | booking not cancelled; `amount > 0`; `paid_at ≤ today` | `payment_status` recomputed; if it becomes `partially_paid`/`paid` and no live event exists, the calendar event is created (or restored); `status` unchanged; activity `payment_added` (+ `payment_status_changed`, `calendar_added`) |
| payment removed | **superadmin, superuser** | booking not cancelled | `payment_status` recomputed; if it drops to `unpaid`, the calendar event is soft-deleted; receipt deleted from storage; activity `payment_removed` (+ `payment_status_changed`, `calendar_removed`) |
| assign staff | **superadmin, superuser** | assignee active **and** holds `menu:bookings` | `assigned_user_id`; activity `assigned`; calendar event assignee updated |
| delete booking | creator, admin, superadmin, superuser | `status = 'pending'` **and** zero payments (so there are no receipts and no calendar event) | row, payments and log removed |

Rules:

1. `total_amount` is never allowed to drop below `sum(payments)` once payments exist — 409 with *"This booking already has ₹X recorded in payments. Remove a payment first."*
2. `nights = max(1, travel_end − travel_start)`; changing dates on a resort booking recalculates `nights` and `total_amount = unit_price × nights` **unless** the user has overridden `total_amount`, in which case the override wins and a note is shown in the drawer.
3. `payment_status` is recomputed inside the same transaction after **any** change to `total_amount` or `booking_payments`; it is never set by hand.
4. Cancelling does **not** move money in v1: no refund is issued and there are no settlement fields. A cancelled booking keeps its payments and its `payment_status` as the record of what was collected.
5. Cancelled bookings are read-only except for viewing and downloads. No reopen in v1.
6. Payment `paid_at` may not be in the future (IST) or before 2020-01-01.
7. All money-changing writes run inside `db.transaction`, first `SELECT … FROM bookings WHERE id = $1 FOR UPDATE`, then recompute from the ledger-equivalent (`booking_payments`), then write, log, and bump `version`.

---

## 6. Backend module

```
src/bookings/
  bookings.module.ts          imports StorageModule + ClientsModule (for findOrCreate); registered in src/app.module.ts
  bookings.controller.ts      /bookings CRUD, status, assign, lookups, payments, receipt download
  bookings.service.ts         create/edit/status/assign/delete, booking number, payment_status recalculation
  booking-payments.service.ts payment rows, receipt upload/delete, storage keys, recompute
  booking-calendar.service.ts syncCalendar(tx, booking): create/restore/update/cancel/soft-delete the linked event from payment_status + status (writes calendar_events directly)
  booking-access.ts           permission helpers (isSuperRole from crm/crm-access.ts), actor checks
  booking-activity.ts         logBookingActivities(tx, entries) — mirrors clients/client-activity.ts
  booking-serializer.ts       one shaper for booking/payment rows; hides receipt_key, emits signed receipt URL only on request
  money.ts                    money helpers (paise comparisons)
  booking-dates.ts            plain-date parsing, nights, IST day bounds
  dto/
    create-booking.dto.ts  update-booking.dto.ts  booking-status.dto.ts  assign-booking.dto.ts
    create-payment.dto.ts  list-bookings.query.ts  lookup.query.ts
```

Guards on the controller: `@UseGuards(JwtGuard, MenuAccessGuard, RolesGuard)` + `@MenuAccess('menu:bookings')`. `@Roles('superadmin', 'superuser')` on assign and payment-delete routes. Business checks live in services.

No `booking_reports` menu, no reporting service, no views — totals are computed in the service from `booking_payments` (v1 volume is small; revisit only with evidence).

Payment endpoints do not take a `version`: the booking row lock plus the recompute makes concurrent payments safe, and a stale `version` on a payment would only produce false conflicts.

### 6.1 Changes outside the new module (required)

| File | Change | Why |
|---|---|---|
| `src/clients/clients.service.ts` | Before deleting, check for bookings: `remove(id)` → 409 *"This client has 3 bookings and can't be deleted."*; `removeMany(ids)` → pre-check the batch and delete nothing, listing the blocked names; `removeImportBatch(importId)` → abort with a 409 that names the count (skipping rows would make the frontend loop on `remainingCount` forever). Keep the `23503` catch as the race fallback with the same message. | `bookings.client_id` is `ON DELETE RESTRICT`; without this the client module now fails with a raw FK error. |
| `src/calendar/calendar.service.ts` | Reject `type: 'booking'` in `create` with 400 and the required sentence. | Bookings are created only from the bookings page (B9). |
| `src/calendar/dto/create-calendar-event.dto.ts` | No change to the decorator (`calendarEventTypes` now accepts `booking`), which is why the service guard above is mandatory. | |
| `src/settings/settings.controller.ts` | **No change.** Its existing `23503` handler already covers a booking event whose assignee is being deleted. | |
| `src/app.module.ts`, `src/schema/index.ts` | Register `BookingsModule`; export the new tables. | |

The clients guard queries the `bookings` table through Drizzle directly (schema import only), so `ClientsModule` gains no dependency on `BookingsModule` and there is no circular import.

---

## 7. API (all under `/rest/v1`, JWT)

Money in and out as decimal strings with ≤ 2 decimals. Errors: Nest standard `{ statusCode, message, error }` — 400 validation, 403 permission, 404 missing, 409 conflict/stale version/limit.

### 7.1 Bookings

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/bookings` | `q`, `status[]`, `paymentStatus[]`, `tripType`, `assignedUserId`, `travelFrom`, `travelTo`, `page`, `limit` ≤ 100, `sort` (`created_at` default, `travel_start`, `booking_number`) | `{ items, total, page, pageSize, totalPages }` (same shape as `reports.service.list`). Row: number, client {id,name,phone}, trip type, resort/package label, travel dates, members, status, paymentStatus, total, paid, balance, assigned staff, hasCalendarEvent |
| GET | `/bookings/:id` | — | Booking + payments (latest first) + `calendarEvent` (or null) + `permissions` {canEdit, canConfirm, canCancel, canAssign, canRecordPayment, canRemovePayment, canDelete} |
| POST | `/bookings` | `{ client: {mode:'existing', clientId} \| {mode:'new', name, email?, phoneNumber?, customFields?}, tripType, resortId?, packageId?, travelStart, travelEnd, totalAmount?, members, notes?, assignedUserId?, confirm?: boolean }` | 201. `mode:'new'` creates the client in the same transaction |
| PATCH | `/bookings/:id` | `{ version, …editable fields }` | Rules §5 |
| POST | `/bookings/:id/status` | `{ version, action: 'confirm' \| 'cancel', reason? }` | `cancel` requires `reason` |
| POST | `/bookings/:id/assign` | `{ version, assignedUserId }` | `@Roles('superadmin', 'superuser')` |
| DELETE | `/bookings/:id` | `{ version }` | Pending + zero payments only |
| GET | `/bookings/:id/history` | `page` | 20 per page, `{ items, hasMore, page }` |
| GET | `/bookings/receipts/:paymentId` | — | `{ url }` — a short-lived signed URL (`signDownloadUrl`); JSON rather than a 302 because the frontend calls it with a bearer token |

**Route order matters:** `GET /bookings/receipts/:paymentId`, `/lookups/*` and `/:id/history` must be declared **before** `GET /bookings/:id` in the controller, and the bookings controller must not shadow anything static. (Nest matches routes in declaration order — see `crm-deals.controller.ts` for the existing ordering style.)

### 7.2 Payments

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/bookings/:id/payments` | `multipart/form-data`: `amount`, `paidAt`, `invoiceId?`, `note?`, `file?` | `amount`, `paidAt` required; `invoiceId` **or** `file` required; 10 MB; png/jpeg/webp/pdf |
| DELETE | `/bookings/:id/payments/:paymentId` | — | `@Roles('superadmin', 'superuser')`; deletes the storage object, recomputes status |

`CreatePaymentDto` validates `amount` with `^\d{1,10}(\.\d{1,2})?$`, `paidAt` as `YYYY-MM-DD`, `invoiceId` ≤ 200, `note` ≤ 1000. File type/size validated in the service (served by `FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } })`).

### 7.3 Lookups (all `menu:bookings`, so staff need no catalogue or client menu)

| Method | Path | Query | Returns |
|---|---|---|---|
| GET | `/bookings/lookups/resorts` | `q`, `limit` ≤ 20 | id, location, price, description — 20 newest when `q` empty; `ILIKE` on location/description otherwise |
| GET | `/bookings/lookups/packages` | `q`, `limit` ≤ 20 | id, location, category, total_days, price — same rule |
| GET | `/bookings/lookups/clients` | `q`, `limit` ≤ 20 | id, name, phone, email — 20 newest by `created_at`; `ILIKE` on name/phone/email otherwise |
| GET | `/bookings/lookups/staff` | — | Active users holding `menu:bookings`, for the superadmin assign dropdown |

Frontend behaviour: open the tab → the first 20 rows load immediately; typing filters server-side after 2 characters (300 ms debounce).

---

## 8. Client creation from the booking form

- **Existing tab:** 20 newest clients with search (client picker modelled on `clients/components/client-search-modal.jsx`).
- **New tab:** fields mirror `clients` — `name` (required), `email`, `phoneNumber`, `customFields` (optional key/value pairs). `clients` requires email **or** phone (`clients_email_or_phone_required`).
- Submitting a new client calls `ClientsService.findOrCreate(tx, …)` inside the booking transaction (so duplicate detection and its 409 message are the same code as the Clients module) and writes the usual `created` entry through `logClientActivity(tx, …)`, so the client's own History shows how it was added. The client and the booking are created in **one transaction**. If the unique email or phone index (`0028`) rejects it, return **409** with the existing client: *"A client with this phone number already exists: Asha K. Pick the existing client instead."* The frontend offers "Use existing client" and fills the Existing tab with it.
- This means the booking form works for staff who do **not** have `menu:clients`; no separate client permission is required. (Editing or deleting clients stays super-only, as today.)

---

## 9. Calendar integration

### 9.1 Event shape

| Field | Value |
|---|---|
| `type` | `'booking'` (new) |
| `title` | `<booking_number> · <client name> · <trip_title>` (the snapshot, so a deleted catalogue row does not blank the event) |
| `starts_at` | `travel_start` 00:00 IST |
| `ends_at` | `travel_end` 23:59:59 IST |
| `status` | `scheduled`, or `cancelled` after a booking cancellation |
| `assignee_id` | the booking's assigned staff (may be NULL if none/deleted) |
| `booking_id` | the booking |
| `created_by` | the user whose payment made the booking partially paid / paid |
| `visibility`, `priority` | NULL (already enforced by existing CHECKs for non-meeting/non-task) |

### 9.2 Rules

1. **Create (automatic, B11):** when a payment makes `payment_status` `partially_paid` or `paid` on a non-cancelled booking (Pending or Confirmed), the server creates the event — or restores a previously soft-deleted one — in the same transaction, logging `calendar_added`. No endpoint or button for this.
2. **Sync:** editing dates, client, trip or assignee updates the live event in the same transaction (`calendar_updated`). Calendar access of the user or assignee never blocks the event; a user without `menu:calendar` simply does not see it.
3. **Cancel booking:** linked event → `status = 'cancelled'`, `cancel_reason = 'Booking cancelled'`. Event history gets a normal calendar log row.
4. **Back to unpaid:** when a payment removal drops `payment_status` to `unpaid`, the event is soft-deleted (`deleted_at`, `deleted_by`) and `calendar_removed` is logged; a later payment restores it.
5. **Delete a booking:** only pending bookings with zero payments can be deleted, so they never have a live event; the FK cascade covers any soft-deleted leftover.
6. **Calendar API:** `POST /calendar/events` must reject `type: 'booking'` in `calendar.service.create` (before the `CAN_CREATE` lookup) with **400** and the exact message *"Bookings can be created under the bookings page for now."* — the same sentence as the disabled menu item.
7. **Calendar UI:** `new-event-menu.jsx` adds `booking` to `ITEMS` with `allowed = false` and `NOTES.booking = 'Bookings can be created under the bookings page for now.'` (the existing pattern for unavailable types); `EVENT_TYPES['booking']` gets a label and colour in `event-meta.js`.
8. **Opening from the calendar:** clicking a booking event opens the **shared booking details drawer** (the same component as the Bookings page) wrapped in `RequireMenuAccess menuKey="menu:bookings"`. A user without `menu:bookings` sees a permission notice instead of the drawer.
9. **Month grid:** one dot for the booking type on every day of the travel range (`calendar-grid.jsx` renders one dot per event type), and the day panel lists the booking under its own group.
10. **No assignee:** a booking with `assigned_user_id = NULL` gets an event with `assignee_id = NULL` (permitted by the widened CHECK).
12. **Who sees it:** booking events are visible in the calendar to every user with `menu:calendar` **and** `menu:bookings` (the calendar visibility predicate gains a `type = 'booking'` branch gated on `menu:bookings`).
11. **User deletion:** `calendar_events.assignee_id` stays `ON DELETE RESTRICT`, so deleting a staff member assigned to a booking that has a calendar event fails with the existing message *"This user still owns or is assigned calendar items. Deactivate them instead."* — expected behaviour, not a bookings bug.

### 9.3 Existing-code touch points

- `src/schema/calendar.ts` — extend `calendarEventTypes` with `'booking'`; add an optional `bookingId` column.
- `src/calendar/calendar.service.ts` — explicit rejection of `type: 'booking'` in `create`; confirm list/detail/update/history tolerate the new type (type is stored, not enumerated in queries).
- `src/calendar/dto/create-calendar-event.dto.ts` — `@IsIn(calendarEventTypes)` now accepts `booking`, so the service guard above is mandatory, not optional.
- `src/calendar/constants/statuses.ts` — add `booking: ['scheduled','cancelled']` to any type-keyed maps.
- Frontend `src/calendar/lib/event-meta.js`, `new-event-menu.jsx`, `calendar-grid.jsx`, `side-panels.jsx`, and the calendar page (fetch bookings for the visible range; open the shared drawer).

---

## 10. History tab

The details drawer has **Overview · Payments · History** tabs (same visual pattern as `crm/components/deal-history.jsx` and `clients/components/activity-thread.jsx`).

| Action | Row text |
|---|---|
| `created` | *"Booking created by <actor>"* |
| `updated` | *"Changed <field>: <from> → <to>"* (one line per changed field, every field) |
| `client_changed` / `trip_changed` | *"Client: Asha K → Ravi M"* / *"Trip: Munnar resort → Goa package"* |
| `payment_status_changed` | *"Payment status: Unpaid → Partially paid"* (system) |
| `calendar_updated` | *"Calendar event updated (dates / assignee)"* (system) |
| `status_changed` | *"Status: Pending → Confirmed"* plus any reason |
| `assigned` | *"Assigned to <name>"* / *"Unassigned"* |
| `payment_added` | *"Payment ₹10,000 recorded (INV-1042 / receipt.jpg)"* |
| `payment_removed` | *"Payment ₹10,000 removed by <actor>"* |
| `calendar_added` / `calendar_removed` | *"Shown on calendar (payment recorded)"* / *"Removed from calendar (no payments)"* (system) |

`actor_name` is snapshotted so entries survive user deletion. 20 per page, newest first, `{ items, hasMore, page }` — the same contract as `GET /clients/:id/history`.

---

## 11. Permissions

| Action | staff with `menu:bookings` | admin | superadmin | superuser |
|---|---|---|---|---|
| See list, details, history | ✔ (all bookings) | ✔ | ✔ | ✔ |
| Create (existing or new client) | ✔ | ✔ | ✔ | ✔ |
| Edit, confirm, cancel, record payment | creator or assignee | ✔ | ✔ | ✔ |
| Assign staff | – | – | ✔ | ✔ |
| Remove a payment | – | – | ✔ | ✔ |
| Delete a pending booking | creator | ✔ | ✔ | ✔ |
| Calendar event | automatic from payment status (B11) — nobody adds or removes it by hand | | | |

Settings grants only `menu:bookings` (B15). Server enforcement mirrors the table in `booking-access.ts`; the details response returns the computed `permissions` object so the UI shows only allowed actions.

---

## 12. Frontend

```
src/bookings/
  api.js                      fetch wrappers (style of clients/api.js, API_BASE_URL)
  lib/money.js                INR formatting, string → paise compare
  lib/booking-rules.js        status/payment labels + colours, canAddToCalendar
  pages/bookings.jsx          Booking List  /erp/bookings
  components/
    booking-drawer.jsx        shared details drawer (Bookings page + Calendar)
    booking-form-drawer.jsx   create/edit: Trip tabs (Resort | Package), Client tabs (Existing | New)
    resort-picker.jsx  package-picker.jsx  client-picker.jsx    20 newest + search
    payment-form.jsx          amount, paidAt, invoice id OR receipt upload
    payments-table.jsx  booking-history.jsx  booking-status-badge.jsx
    booking-filters.jsx  bookings-table.jsx  booking-cards.jsx
```

Wiring:

- `erplayout/nav.js` — `{ key: 'menu:bookings', label: 'Bookings', to: '/erp/bookings', Icon: BookingsIcon }` after CRM; new icon in `components/icons.jsx`.
- `App.jsx` — `/erp/bookings` wrapped in `RequireMenuAccess menuKey="menu:bookings"`; the list and both drawers live on that one route.
- The calendar page imports `booking-drawer.jsx` for booking events.
- Reuse `appcomponents/{alert,toast,loader,select,tooltip,drawer-backdrop}.jsx`, `components/drawer-back.js`, `erplayout/components/{page-header,empty-state}.jsx`, `crm/components/sliding-tabs.jsx`, `reports/components/report-date-filter.jsx` (date inputs), `clients/components/client-search-modal.jsx` (picker pattern).

### Booking form drawer

1. **Client** — tabs `Existing` | `New`. Existing: search box plus the first 20 clients; click to select (chip shows name/phone with a change link). New: name, email, phone (`clients` requires email or phone).
2. **Trip** — tabs `Resort` | `Package`. Search box plus the first 20 rows; selecting sets `trip_type`, the FK and the price. Resort rows show `₹price / night`; package rows show `₹price · N days`.
3. **Dates** — travel start and end (required). Resort: `nights` and `total = unit_price × nights` shown live. Package: nights informational from `total_days`, total prefilled from the package price and editable (§17.2). If the catalogue row was deleted after this booking was made, the picker shows the `trip_title` snapshot with the note *"No longer in catalogue"* instead of an empty selection.
4. **Status** — one dropdown: Pending, Confirmed, Partially paid, Paid, Cancelled. Payment options are disabled until a payment exists; Cancelled asks for a reason.
5. **Members** (number) and **Notes** (≤ 4000).
6. Superadmin only: **Assigned staff** dropdown (active users with `menu:bookings`).

### Details drawer

Header: booking number, status + payment badges, action buttons driven by `permissions`. Body: client / trip / dates / members block, money block (total, paid, balance), a read-only **On calendar / Not on calendar (no payment yet)** indicator, then tabs **Overview · Payments · History**. Payments tab lists amount, date, invoice id or receipt link, recorded by, and a remove action for superadmin / superuser.

---

## 13. Design system and list layout (mandatory)

**Read `erpfrontend/DESIGN.md` before writing any UI and follow it over personal preference.** The Bookings screens must feel like the rest of the console. The Clients page is the reference implementation for a list page, and `clients/components/clients-table.jsx` + `clients/components/client-cards.jsx` are the reference for the dual table/card rendering.

### 13.1 List page composition — copy `clients/pages/clients.jsx`

1. `PageBar` with `SlidingTabs` at the leading edge (`All · Pending · Confirmed · Cancelled`) and page actions at the trailing edge (`Filters`, `New booking`) — DESIGN.md *Page tabs and action rows*; action buttons are `32px` square below `sm`, `36px` from `sm`, `40px` from `md`.
2. Filter row below the bar: search, payment status, trip type, travel range; assignee filter for superadmin only.
3. One scroll container (`min-h-0 flex-1 overflow-y-auto`, `aria-busy` while loading) wrapping `mx-auto w-full max-w-6xl p-0 pb-16 md:p-4`, exactly like Clients.
4. **Dual rendering — both components mounted, switched by CSS, never a separate view toggle:**
   - `bookings-table.jsx` — a real table, `hidden … md:flex`, `rounded-2xl border-2` on `--ew-line`, `h-[70vh] max-h-[70vh]` with its own scroll area and sticky header.
   - `booking-cards.jsx` — stacked cards, `space-y-3 md:hidden`, one `article` per booking with `rounded-lg border p-5` on `--ew-surface`.
   - **Both receive the identical props** (`items, loading, error, page, totalPages, total, onPrevious, onNext, onView`) so behaviour cannot drift, and each carries the pagination footer.
   - Card content mirrors the table row: booking number + client, trip (resort/package name), travel dates, members, status + payment badges, total / paid / balance, assigned staff.
5. Empty, loading and error states follow DESIGN.md: the empty state names what is missing and offers *New booking*; loading blurs the list (`blur-sm`) and sets `aria-busy`; errors use danger-strong text with an alert role.

### 13.2 Status and payment badges — semantic tokens only

| State | Styling |
|---|---|
| Pending | muted stone text on ground, 1px hairline |
| Confirmed | `accent-soft` fill, `accent-strong` text |
| Partially paid | white surface, `accent-strong` text, 1px accent border |
| Paid | resolved-green tokens (a success state, never decoration) |
| Cancelled | danger wash + danger-strong text |

Pills use `rounded-pill`, the Label/Meta type steps and normal case — never all-caps. No colours outside the tokens documented in `DESIGN.md`.

### 13.3 Drawers, tabs and pickers

- Details and create/edit use the **right-side drawer**: `26–32rem` on desktop, full width below `md`, anchored under the topbar, fixed header and footer with a scrolling body (DESIGN.md *Dialogs, Modals, and Drawers*). Confirmations and delete prompts are compact modals (`24–32rem`), never full-screen.
- `SlidingTabs` for the two-peer choices — Client `Existing | New`, Trip `Resort | Package` — at the same size as everywhere else; the details drawer uses Overview / Payments / History tabs.
- Pickers are one search field plus rows (first 20) inside the drawer: primary label (client name, resort/package location) with muted meta (phone, `₹price / night`, days) and the accent-soft fill for the selected row. No nested modals.
- Icons come from `react-icons` / `components/icons.jsx` at `size 18` with a `1.75` stroke; nothing hand-rolls a glyph.
- Money renders through `lib/money.js` with `Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })`; the self-hosted Plex latin-ext subset carries the rupee sign.

### 13.4 Verification

Visual QA at 375px, 768px and 1280px against the Clients page: table from `md` up, cards below; no stacked shadows, no pure grey, no eyebrow headings; visible accent focus rings; `oxlint` clean in `erpfrontend`.

---

## 14. Validation summary

| Rule | Where |
|---|---|
| Field lengths, enums, dates, money format | DTOs + DB CHECKs |
| Client exists, or is created atomically with the booking | Service + FK |
| Catalogue row exists and matches `trip_type` | Service + FK + CHECK |
| `travel_end ≥ travel_start`; `members ≥ 1` | DTO + CHECK |
| `total_amount ≥ sum(payments)` on edit | Service, under row lock |
| `paid_at` not in the future, not before 2020-01-01 | DTO + Service |
| Invoice id **or** receipt on every payment | Service + CHECK |
| Receipt type (`png/jpeg/webp/pdf`) and size (10 MB) | Service |
| Assignee active **and** holds `menu:bookings` | Service |
| Calendar event exists ⇔ partially paid / paid and not cancelled (B11) | Service, same transaction as the payment change |
| Cancelled bookings read-only | Service |
| Stale `version` → 409 | Service |

---

## 15. Acceptance criteria (manual)

1. A user with `menu:bookings` but without `menu:clients` can create a booking with a **new** client, and that client appears in the Clients module immediately.
2. The Existing-client tab loads the 20 newest clients and finds any client by name, phone or email.
3. The Resort tab loads the 20 newest resorts with search; choosing one shows ₹price/night, and dates produce nights with `total = price × nights`.
4. The Package tab loads the 20 newest packages with search; choosing one prefills its price and days.
5. The status dropdown shows Pending / Confirmed / Partially paid / Paid / Cancelled; recording ₹10,000 on a ₹25,000 booking flips it to Partially paid without a reload.
6. A payment with no invoice id requires a receipt and vice versa; the receipt downloads from the Payments tab; a 20 MB file or an .exe is rejected with a clear message.
7. The History tab shows create, edit, status, assignment, payment and calendar entries, newest first, paged 20 at a time.
8. Superadmin assigns any active staff member holding `menu:bookings`; the details response and History reflect it.
9. An unpaid booking (pending or confirmed) is not on the calendar. Recording the first payment — even on a **pending** booking — creates exactly one event, visible on every travel day, without changing the status. Removing payments back to zero removes the event; paying again restores it.
10. Clicking that event in the calendar opens the same booking drawer; a user without `menu:bookings` cannot open it.
11. The calendar Add-event menu shows **Booking** greyed out with *"Bookings can be created under the bookings page for now."*; `POST /calendar/events` with `type: 'booking'` returns 400 with the same sentence.
12. Cancelling a booking cancels its event with a reason and makes the drawer read-only.
13. Deleting a pending booking with no payments removes it; deleting a confirmed booking, or any booking with payments, is refused.
14. `npm run build` passes in both repos; migrations `0029–0031` apply cleanly on a Neon branch; existing rows in `clients`, `resorts`, `tour_packages` and `calendar_events` are untouched.
15. The Bookings list renders a table from `md` up and stacked cards below `md`, both wired to the same data and pagination, matching the Clients page side by side.
16. Every Bookings screen follows `DESIGN.md`: PageBar composition, segmented `SlidingTabs`, right-side drawers at 26–32rem, token colours only, visible focus rings, no stacked shadows.
17. Deleting a client who has bookings (single, bulk or import batch) is refused with a clear 409 and deletes nothing; the import batch loop stops instead of retrying forever.
18. Deleting a resort or package that a booking references leaves the booking intact and readable (snapshot title, price and total unchanged); the reference shows as "No longer in catalogue".
19. Cancelling a booking keeps its recorded payments and payment badge — no refund, no settlement, and the drawer becomes read-only.

---

## 16. Phases

| Phase | Work | Done when |
|---|---|---|
| 0 | Owner approves this doc and §17 | decisions recorded here |
| 1 | `0029–0031`, `src/schema/bookings.ts`, `calendarEventTypes` | migrations apply on a Neon branch |
| 2 | Backend core: create/edit/status/assign/delete, lookups, atomic client creation, serializer, activity log | manual API probes pass |
| 3 | Payments + receipts (storage), `payment_status` recalculation, history endpoint | upload / download / delete verified |
| 4 | Calendar: type, automatic sync from payment status, `/calendar/events` rejection, calendar log | pay → shows, remove payments → hidden, cancel → cancelled |
| 5 | Frontend: nav, list, form drawer (client + trip tabs), details drawer, payments, history | QA checklist per role |
| 6 | Calendar UI: disabled menu note, booking dots, day panel, shared drawer | QA checklist |
| 7 | Release: migrate, grant `menu:bookings`, smoke test | owner sign-off |

No automated test harness in v1 (the repo has none); acceptance is the manual list above. A Jest harness can be added later without changing this design.

---

## 17. Open items for the owner

1. ~~Superuser parity~~ — **resolved:** superuser = superadmin (B15).
2. **Package total editable.** Implemented as editable (negotiated price), prefilled from the package. Confirm.
3. **Payment removal.** Superadmin / superuser can remove a payment (needed for typos). Confirm, or should payments be immutable with a correction row instead?
4. ~~Assignee calendar access~~ — **resolved:** no manual add; calendar follows payment status (B11).


## 18. Bookings from CRM deals (added after sign-off)

- **Button:** the CRM deal drawer has a *Bookings* section (only for users with `menu:bookings`) listing the deal's bookings and a **Create booking** button. It opens the same booking popup with the deal's client filled in and locked.
- **Link:** `bookings.crm_deal_id` (migration `0032_booking_crm_deal.sql`), optional, `ON DELETE SET NULL`. `POST /bookings` accepts `crmDealId`; the user must be able to work with the deal under the CRM rule (pipeline manager, or the deal's assignee) and the client must be the deal's client. A deal-linked booking's client can't be changed afterwards.
- **History:** the booking's `created` entry records the deal; the client/deal history gets a `booking_created` entry (`client_activity_log`, with `deal_id`).
- **Back link:** the booking's Overview shows *From CRM deal* with **Open in CRM** (for users with `menu:crm`), which opens `/erp/crm?pipeline=&deal=` via the new `GET /crm/deals/:dealId`.
- **Not done:** no automatic stage moves; `GET /bookings?crmDealId=` lists a deal's bookings.

## 19. Overall booking report (added after sign-off)

- **Where:** Reports menu → **Bookings** tab (`/erp/reports?view=bookings`), superadmin / superuser only; others see only daily reports.
- **API:** `GET /bookings/report` and `GET /bookings/report/export` (`{ filename, csv }`), both `@Roles('superadmin','superuser')`. Query: `from`, `to` (≤ 3 years), `basis` = `booked` (booking date in IST, default) or `travel` (travel start), optional `tripType`, `assignedUserId` (or `none`).
- **Numbers:** booked value, received and outstanding leave cancelled bookings out; cancelled count/value and money received on cancelled bookings are shown separately. *Received in period* is cash basis (payments by `paid_at`).
- **Breakdowns:** by month, status, payment status, assigned staff, top 15 trips. CSV: one row per booking (max 20,000), formula-safe.
