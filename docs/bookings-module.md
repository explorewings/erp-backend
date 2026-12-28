# Bookings Module — Current Behavior

This document describes the implemented Bookings module, not a proposed plan.

## Locations and access

- Backend: `erpnestbackend/src/bookings`
- Database schema: `erpnestbackend/src/schema/bookings.ts`
- Frontend: `erpfrontend/src/bookings`
- Frontend route: `/erp/bookings`
- API controller: `/bookings` under the configured REST API prefix
- Menu permission: `menu:bookings`

The API requires authentication and the `menu:bookings` grant. Which bookings someone sees and works on is decided by ownership (see **Access** below); a booking outside it answers `404`, like a missing one.

## Access

A booking made from a CRM deal **belongs to the deal's owner**. Its assignee is the deal's owner when it is created and follows every later owner change. When the deal goes to someone else, the booking goes with it and the previous owner loses access, including a creator who is no longer the owner.

| Who | Sees and works on |
|---|---|
| Superadmin / superuser | every booking |
| Everyone else (admins included) | bookings **assigned to them**, plus unassigned bookings they created that never had a CRM deal (older bookings) |

- One rule, two forms: `bookingAccess` (SQL) and `canAccess` (a loaded row) in `src/bookings/booking-access.ts`. It applies to the list, details, History, remarks, edits, status changes, payments, receipt downloads and delete.
- **Working on a booking:** if you can see it and it isn't cancelled, you can edit, confirm, cancel, record payments and add updates. Delete also needs Pending with no payments. Removing a payment stays superadmin/superuser only.
- **A deal with no owner** (unassigned in CRM): its bookings are unassigned, and only superadmin/superuser see them until the deal gets an owner.
- **A deleted deal:** the booking keeps its last owner and loses the link.
- **Manual assignment** (`POST /:id/assign`) is only for bookings without a CRM deal. For the rest, reassign the deal in CRM.
- **When the owner changes:** `followDealOwners` (`src/bookings/booking-deal-owner.ts`) runs in the same transaction as every change of a deal's owner: the deal drawer, Share / Give / Unassign / Revert, removing a member in Access users, Transfer › Move, and deactivating or deleting a user. It writes an `assigned` History entry with the reason, and moves the booking's calendar event to the new owner.
- **Backfill:** migration `0034_booking_owner_follows_deal.sql` aligned existing deal-linked bookings once (applied 29 Dec 2026; none needed changes).

## Booking behavior

- A booking belongs to one client and one catalogue trip: a resort or a package.
- The catalogue title and prices are snapshotted. The booking keeps its title and pricing when its linked catalogue record is deleted; the nullable catalogue ID is cleared.
- Booking numbers use `EW-YYYY-NNNNN`, with the year based on the configured business timezone.
- Travel dates are inclusive. Nights are calculated from the dates, with a same-day booking counted as one night. Members range from 1 to 500.
- Resort totals default to the resort's per-night price multiplied by nights. Package totals default to the package price. Staff may override the total; a resort's automatic total then follows date changes only while it has not been overridden.
- New bookings start by selecting a visible pipeline and then one of **your own deals** in it (superadmin/superuser: any deal), like the CRM board.
- **New client:** users with `menu:clients` can create a client from the booking drawer, in a pipeline where they may add deals.
  - The form checks the phone and email before save, separately (`GET /lookups/client-contact`).
  - **Same client:** that client is used. Their deal in the pipeline is offered if it is yours; otherwise a deal is added on save.
  - **Two different clients** (`split`): saving is blocked until one is corrected.
  - **A client or deal you can't access:** reported as `unavailable`, without details.
  - **On save:** the form sends `client.matchedClientId` (the client it showed, or `null`). The server matches again and refuses with `409 CONTACT_SPLIT` or `409 CLIENT_MATCH_CHANGED` if the contact now resolves differently. The form then checks again.
- **Who gets a new client's deal:** the pipeline's rule decides. If it goes to someone else, the booking goes with it: create answers `{ id, bookingNumber, assignedUser, accessible: false }`, and the page says who it was assigned to instead of opening it.
- Creating a client, its deal, the booking and the history entries is one transaction. A booking created from an existing deal always uses that deal's client.

### Status and payment status

Booking status is `pending`, `confirmed`, or `cancelled`. A new booking can be pending or confirmed. Only pending bookings can be confirmed; cancellation requires a reason. There is no completed status or reopen flow.

Payment status is derived from recorded payments and the booking total: `unpaid`, `partially_paid`, or `paid`. Payments must be positive, cannot be future-dated, and require an invoice ID or receipt. Receipts may be PNG, JPEG, WebP, or PDF and are limited to 10 MB. Payment status is recalculated when a payment is added or removed, and when the total changes.

Only pending bookings with no payments can be deleted. Deletion removes the booking and its associated rows; cancellation is used for bookings that should remain in the record.

## Data and history

The main tables are:

- `bookings`: client, optional CRM deal and assignee, resort/package reference and title snapshot, travel dates, nights, members, unit price, total, status, cancellation details, notes, version, and creator/timestamps.
- `booking_payments`: positive payment amounts, paid date, invoice ID and/or receipt metadata, note, and recorder.
- `booking_activity_log`: actor and timestamped booking events with JSON metadata.

History records creation, edits, client/trip/status/payment-status changes, assignment, payment additions/removals, remarks, and booking-calendar synchronization. An `assigned` entry carries `meta.reason` when it came from the deal:
- `deal_owner`: at creation
- `deal_owner_changed`
- `deal_transferred`
- `user_removed_from_pipeline`
- `user_deactivated`
- `user_deleted`
- `backfill`

The drawer shows each reason as a short line. Entries are returned newest first. The History drawer supports **All history**, **Payments**, and **Updates** filters; filtering and pagination are server-side, with 100 entries per page and a total count. The first page loads on opening/changing the filter, and **Load more** fetches subsequent pages.

Booking details include `tripImage`: a signed URL for the linked resort/package's first catalogue image, or `null` when no image is available.

## Calendar and CRM integration

Each booking can have at most one linked calendar event. A partially paid or paid booking has a scheduled event; an unpaid booking's event is soft-deleted; a cancelled booking's live event is marked cancelled. Booking edits and assignment changes synchronize its event. These automatic changes are also recorded in booking history.

Every new booking is linked to a CRM deal. Older bookings, and bookings whose deal was deleted, have none. A `booking_created` activity is written to client History for every booking, linked to its deal. Client History is queried by client ID, so it includes that client's activity across child deals in every pipeline. Deleting a deal clears its optional booking link without deleting the booking.

## API

All routes below are under `/bookings`.

| Method and path | Purpose |
|---|---|
| `GET /` | Paginated list of the bookings you can access. Supports `q`, `status`, `paymentStatus`, `tripType`, `assignedUserId`, `crmDealId`, `travelFrom`, `travelTo`, `page`, `limit`, and `sort`. Default limit is 20 (the Bookings page asks for 50); maximum is 100. |
| `POST /` | Create a booking from `crmDealId`, or from a new client (`client.mode: 'new'` with `matchedClientId`) in `pipelineId`. The assignee is always the deal's owner. Returns the booking, or `{ id, bookingNumber, assignedUser, accessible: false }` when it went to someone else. |
| `GET /:id` | Booking details, payments, calendar event, CRM link, permissions, and signed trip image URL. |
| `PATCH /:id` | Update booking details using optimistic `version` checking. |
| `POST /:id/status` | Confirm or cancel; cancellation requires a reason and both actions require the current version. |
| `POST /:id/assign` | Assign or unassign staff on a booking **without** a CRM deal; superadmin/superuser only; `400` for deal-linked bookings. Requires the current version. |
| `DELETE /:id` | Delete an eligible pending booking; requires the current version. |
| `POST /:id/payments` | Record a payment (multipart form; invoice ID or receipt required). |
| `DELETE /:id/payments/:paymentId` | Remove a payment; superadmin/superuser only. |
| `GET /:id/history` | Paginated history; `filter=all`, `payments`, or `updates`. |
| `POST /:id/remarks` | Add a booking update/remark. |
| `GET /lookups/resorts`, `/lookups/packages` | Search options for the trip selector. |
| `GET /lookups/clients` | Search visible clients (Clients menu access). Not used by the current booking form; kept for editing older bookings. |
| `GET /lookups/pipelines` | Pipelines visible to the caller. |
| `GET /lookups/deals?pipelineId=...` | Search your own deals in a visible pipeline (superadmin/superuser: all its deals). |
| `GET /lookups/client-contact?pipelineId=...&phoneNumber=...&email=...` | New-client check: phone and email matched separately → `available`, `matched` (`matchedOn` phone/email/both, client, your deal or `null`), `split` (two clients; names only when visible) or `unavailable`. Requires Clients menu access and permission to add deals there. |
| `GET /lookups/staff` | Staff lookup for the staff filter and manual assignment; superadmin/superuser only. Optional `q` (username/email) and `limit` (max 20). |
| `GET /receipts/:paymentId` | Short-lived signed receipt download URL, for bookings you can access. |
| `GET /created-by-me?date=YYYY-MM-DD` | Bookings created by the signed-in user on the requested date. |

### Who can act

- See **Access** above: superadmin/superuser act on every booking. Everyone else acts on bookings assigned to them, plus older unassigned bookings they created without a deal.
- Superadmins and superusers can remove payments and manually assign bookings that have no CRM deal.
- Client list and History are scoped for everyone but superadmin/superuser to clients they created or whose deal or booking is assigned to them ([client-module.md](client-module.md) › Access control).
- Creating a client from Bookings requires `menu:clients`; the frontend hides the option and the backend enforces the same permission.
- The `created-by-me` endpoint (Daily Reports) lists bookings you created that day, even if they have since moved to another owner. It is a record of your own work. Staff, admins, superadmins and superusers with Bookings menu access can use it.

## Frontend

The Bookings page presents searchable, filterable booking cards with pagination and a new-booking drawer. The filter supports booking status, payment status, and (for superadmin/superuser) assigned staff. The new-booking drawer selects a pipeline and searches your own deals in it.

Users with Clients menu access can instead add a new client. A debounced phone and email check:
- warns and blocks saving when they belong to two different clients;
- notes an email-only match;
- reuses a matched client without a deal in the chosen pipeline, adding the deal on save.

The create form has no assignee picker: the owner comes from the deal.

The booking details drawer has **Overview** and **History** views. Overview shows booking ID followed by a compact, non-clickable resort/package image and summary, booking status and amounts, client, travel, members, assignment (with "Follows the CRM deal owner" for deal-linked bookings), and other available details. The header's **+** menu opens the Payment or Updates form. Edit and Delete actions are in the drawer footer.

The History view shows the complete activity trail, including the initial creation entry. Its filter sits in the header beside the **+** menu; loading is centered in the history content.

## Daily Reports integration

Daily Reports can extract bookings created by the signed-in user on the report date and attach the resulting CSV when the report is submitted. The extraction uses `GET /created-by-me?date=...` and the same configured business timezone as Reports. Booking analytics/aggregate insights are not part of the current module.

## Migrations

| Migration | Purpose |
|---|---|
| `0029_create_bookings.sql` | Booking, payment, and activity tables and indexes. |
| `0030_calendar_booking_events.sql` | Links booking records to their calendar events. |
| `0031_booking_access_item.sql` | Registers the `menu:bookings` permission. |
| `0032_booking_crm_deal.sql` | Adds the optional CRM deal link and client/deal history action. |
| `0033_booking_remark_history.sql` | Allows booking remarks in the activity log. |
| `0034_booking_owner_follows_deal.sql` | One-off: deal-linked bookings take their deal's owner, with History and calendar assignee. |

Apply the migrations with the backend migration runner before using the module in a database. Migration `0033` is required for saving Updates/remarks.
