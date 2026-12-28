# Clients Module

## Overview

The Clients module provides authenticated client search, server-side pagination, client creation, client details, inline editing, and deletion in the Explore Wings ERP.

- Frontend: `erpfrontend/src/clients`
- Backend: `erpnestbackend/src/clients`
- Database model: `erpnestbackend/src/schema/clients.ts`
- Route: `/erp/clients`
- API base path: `/rest/v1`

The backend module is registered in `erpnestbackend/src/app.module.ts`, and the frontend page is registered in `erpfrontend/src/App.jsx`.

## Architecture and decisions

### Data model

The `clients` table stores:

| Column | Type | Notes |
|---|---|---|
| `id` | serial integer | Primary key |
| `name` | text | Required |
| `email` | text, nullable | One of email or phone is required |
| `phone_number` | text, nullable | One of email or phone is required |
| `custom_fields` | JSONB | Object of string keys and values; defaults to `{}` |
| `import_id` | integer, nullable | Links an imported client to its saved import record; manual clients remain `NULL` |
| `source` | text | Where the client first entered the system: `manual` (typed in, including via CRM Add-deal) or `imported` (bulk import batch). Check-constrained; backfilled from `import_id` |
| `created_by` | uuid, nullable | User who added the client (`users.id`, `ON DELETE SET NULL`; `NULL` for legacy rows). Foundation for history and future user assignment |
| `created_at` | timestamptz | Set by the database |
| `updated_at` | timestamptz | Set by the database; bumped on every edit |

Activity history lives in `client_activity_log` (migration `0014_client_history.sql`), mirroring `calendar_event_log`: one row per event (`created`/`updated`) with `actor_id`, `meta` (`{ source, importId, importName?, via?, pipelineId?, changedFields? }`), and `created_at`. Existing clients are backfilled with a `created` entry from their `created_at`/`source` (actor `NULL` → shown as System). Since migration `0027` the log also holds every CRM deal event and remark, tagged with `deal_id` (see WI-4 in [`crm-plan.md`](crm-plan.md)). The `GET /clients/:id/history` endpoint returns the thread latest-first, 20 per page, with the actor's username.

Custom fields are stored as a JSONB object rather than individual database columns. This lets users add client-specific details without changing the table schema for each new field. The list/table and cards intentionally keep these fields out of their summaries; the details drawer displays them.

Bulk uploads are recorded in `client_imports`. Each imported client stores the nullable `import_id`; deleting an import record sets linked client values to `NULL` rather than deleting the clients.

The database check constraint `clients_email_or_phone_required` enforces the contact requirement even for writes that bypass the API. The frontend and service validate it as well to provide a clear error before or during submission.

### Validation and normalization

The create and update endpoints use `CreateClientDto`. The name is trimmed, required, and limited to 200 characters. Email is validated as an email address and limited to 320 characters; phone is limited to 40 characters. Blank email and phone values are normalized as absent, and the service requires at least one nonblank contact method.

Custom fields are normalized by the service:

- Maximum 50 fields.
- Names are trimmed and limited to 100 characters.
- Values are trimmed and limited to 1000 characters.
- Empty name/value pairs are discarded; partially filled pairs are rejected.
- Duplicate names are rejected case-insensitively.
- Values must be strings.

The update endpoint accepts the full editable client payload, including `customFields`. The drawer sends all editable values together, so editing replaces the custom-fields object as well as the contact fields. It is not a partial-field PATCH contract.

### Access control

All Clients routes are protected by `JwtGuard`, `RolesGuard`, and the explicit `menu:clients` grant. Listing is available to users with that grant.

**Which clients someone sees** (`clientVisibilityCondition`, `src/clients/client-visibility.ts`): superadmin/superuser see every client. Everyone else, admins included, sees clients they **created**, clients with a CRM deal **assigned to them**, and clients with a booking **assigned to them**. It applies to the list, a client's History, the Bookings client lookup and the booking form's contact check. Since deals and bookings follow their owner, handing a deal to someone else hands its client over too (unless you created the client). **Creating a client (`POST /clients`) is open to any signed-in user with Clients menu access** (this is what lets CRM Add-deal create the underlying client). Updating and deleting stay restricted: `PATCH`/`DELETE` require `superadmin` or `superuser`. The Clients page frontend still only *shows* create/manage actions to `superadmin`/`superuser` (`canCreate` in `clients.jsx`), so staff access to creation is only exposed through CRM today; API authorization remains the enforcement boundary for update/delete.

## Backend API

All routes below are prefixed with `/rest/v1`.

| Method | Route | Access | Purpose |
|---|---|---|---|
| `GET` | `/clients?search=&page=&limit=&importId=` | Authenticated | Search and page clients, optionally filtered by import (includes `source`, `createdBy`, `createdByUsername`, `importName`, `updatedAt`) |
| `GET` | `/clients/:id/history?page=` | Authenticated | Thread history for one client, latest first, 20 per page; `404` if the client does not exist |
| `POST` | `/clients` | Authenticated (any signed-in user) | Create a client |
| `PATCH` | `/clients/:id` | `superadmin`, `superuser` | Replace editable client data |
| `DELETE` | `/clients/:id` | `superadmin`, `superuser` | Delete a client |
| `DELETE` | `/clients/bulk` | `superadmin`, `superuser` | Delete 1–100 clients by ID |
| `DELETE` | `/clients/imports/:importId/bulk` | `superadmin`, `superuser` | Delete up to 100 clients from an import and return remaining count |
| `GET` | `/client-imports` | Authenticated | List imports with current linked-client counts |
| `DELETE` | `/client-imports/:id` | `superadmin`, `superuser` | Delete an empty, non-processing import record |
| `POST` | `/client-imports` | `superadmin`, `superuser` | Create a saved import record |
| `POST` | `/client-imports/:id/batches` | `superadmin`, `superuser` | Add one batch of up to 100 clients |
| `POST` | `/client-imports/:id/complete` | `superadmin`, `superuser` | Mark a fully processed import complete |
| `POST` | `/client-imports/:id/fail` | `superadmin`, `superuser` | Mark an incomplete import failed |

There is no separate single-client GET endpoint: the details drawer opens with the selected client record from the list response, which already includes its custom fields.

### List behavior

- Search is case-insensitive and matches name, email, or phone number.
- Page defaults to 1; page size defaults to 100 and is clamped to 1–100.
- Results are ordered newest first by `created_at`, then by `id`.
- Supplying `importId` filters on the server to clients linked to that import; it must be a positive integer.
- Response shape:

```json
{
  "items": [],
  "total": 0,
  "page": 1,
  "pageSize": 100,
  "totalPages": 0
}
```

The `items` contain the client columns, including `customFields`.

### Create, update, and delete behavior

Create and update return the saved client record. Update returns 404 when the requested ID does not exist. Delete returns the deleted ID and returns 404 when there is no matching client. Bulk deletion validates the ID list and caps each request at 100 records. Import-batch deletion also caps each request at 100, returning both `deletedCount` and `remainingCount` so the frontend can repeat requests and report progress. Validation failures are returned as API errors and surfaced in the frontend.

**CRM cascade on client deletion (all paths, in 100-record chunks):** every client deletion path — single (`DELETE /clients/:id`), bulk (`DELETE /clients/bulk`), and import-batch (`DELETE /clients/imports/:importId/bulk`) — deletes the client row, and the `ON DELETE CASCADE` FK on `crm_deals.client_id` deletes that client's deals in **all** pipelines in the same operation. The frontend chunks bulk/import deletion at 100 records per request and repeats until the server reports nothing remaining; each chunk's cascade is atomic with that chunk's client deletions. Deleting a deal or pipeline never deletes a client. Before confirming bulk/single deletion the UI should show the CRM impact (total deals + distinct pipelines, counting every pipeline including inaccessible ones); that preview (`POST /clients/crm-impact`) is agreed and planned but not yet built; today the confirmation says the deals and history go too, without counts.

The imports list includes `clientCount`, the current number of client rows whose `import_id` points to each import (computed server-side via subquery); this is distinct from `importedRows`, which records how many rows the import processed, skipped duplicates included. Completed imports with no linked clients are omitted. The frontend refreshes this list when opening the Imports tab and after client deletion, and resolves each displayed count from the live server-side `GET /clients?importId=:id` total (in parallel, limit 1) — the list endpoint's own count has been observed to disagree with the live total, so the live total wins.

#### Import deletion: three distinct flows (not one)

| Flow | Endpoint / UI | What happens to clients | What happens to CRM deals |
|---|---|---|---|
| Delete an import **record** | `DELETE /client-imports/:id` | Affected clients keep existing; their `import_id` is set to `NULL` (`ON DELETE SET NULL`). Only works when the import is not processing and has no linked clients. | None — clients survive, so deals survive. |
| Delete clients **from an import** | `DELETE /clients/imports/:importId/bulk` (≤100 per request) | Those client rows are deleted. | **Cascade-deleted** (see CRM cascade below). |
| Delete an import **card** (Clients page) | Frontend sequence: delete its clients in 100-record batches (flow above), then delete the now-empty record (flow 1) | Clients are deleted first. | **Cascade-deleted** with those clients. |

So "deleting an import" never silently deletes clients by itself — the card flow deletes clients explicitly, in batches, before removing the record.

#### CRM relationship: clients are the source of truth, deals reference them

- `clients` is the canonical record for identity/contact/custom fields. `crm_deals.client_id` is a FK to `clients.id` with `ON DELETE CASCADE`. CRM never copies client data; a deal is a client's participation in one pipeline at one stage (`crm_deals.pipeline_id` + `stage_id`).
- **One client, many pipelines; one deal, one pipeline.** A client can have one deal per pipeline (multiple deal rows), but a single deal row belongs to exactly one pipeline and one stage. A client can also be in no pipeline at all.
- **Deduplication is by `client_id`, and it is already enforced:** `UNIQUE (pipeline_id, client_id)` (`crm_deals_pipeline_client_unique`). Single create of an existing client in the same pipeline is rejected; bulk add (`POST /crm/pipelines/:id/deals/existing/bulk`, ≤100 IDs) uses `ON CONFLICT DO NOTHING` and reports `{ addedCount, alreadyInPipelineCount, missingCount }`.
- **One person, one client.** Two clients cannot share an email (ignoring case) or a phone number (digits only, so a number with and without its country code counts as different). Add and Edit client refuse it (`409`, naming the existing client); CRM Add deal uses the existing client as it is; imports skip those rows and report `duplicateCount`. The rule lives in `ClientsService` (`findOrCreate`, `insertNew`) and is guaranteed by the unique indexes of migration `0028`, which refuses to run while duplicates exist. There is no merge tool.
- **CRM user assignment is not implemented yet.** Deals have no owner/assignee field and there is no assign-users API/UI (it is deferred in the CRM plan). When it is built, decide whether the owner lives on the deal or the client. (Provenance — `clients.created_by`/`updated_at` and `crm_deals.created_by` — is already recorded; see above.)
- **Deal provenance:** `crm_deals.created_by` (`users.id`, `ON DELETE SET NULL`; `NULL` for legacy deals) records who added the client into the pipeline — set on both Add-deal (new client) and Add-existing (bulk). The deal drawer shows **Added by**; the client History thread also logs `added_to_pipeline` entries (`{ pipelineId, pipelineName }`), and CRM-created clients log `via: 'crm'` + pipeline name on their `created` entry.
- **Custom-field search is not implemented yet.** Search (Clients and CRM) currently matches name, email, and phone only. `custom_fields` (JSONB, string values, ≤50 fields) is displayed in details but not indexed or searchable. Making it searchable later will need a decision on scope (values only vs keys too) and an index strategy.

## Frontend behavior

### Clients page and listing

`src/clients/pages/clients.jsx` owns authentication, list loading, the search window, pagination, create/delete state, selection, and toast notifications. The search button opens the shared `SearchModal` (server-side, debounced by 300 ms, 20 results per page); picking a result opens the client drawer. The page requests 100 clients per page. The Clients and Imports tabs render separate panels; the Imports list refreshes when opened and after client or import deletion.

Clients can be filtered by import through the filter menu. Choosing an import adds its ID to the clients request, so filtering is server-side. The Imports card shortcut opens Clients with that import filter selected.

Management users can select individual clients, the current page, or all clients from one or more imports. Selecting an import selects all of its clients for deletion, and import batches are processed in chunks of up to 100. The bulk confirmation dialog displays deletion progress and keeps the action context visible while requests are running. Individual-client and import-card deletion have their own confirmation flows. Errors remain visible and can be retried; a partially completed operation does not silently report success.

`src/clients/components/clients-table.jsx` provides:

- A desktop table with name, email, phone, added date, and management actions.
- Independent mobile cards rather than placing mobile cards inside the desktop table container.
- View and delete actions on rows/cards. View uses the orange action style and double-chevron; delete uses a red button with a white trash icon.
- A desktop pagination footer and a viewport-fixed mobile footer reusing the shared `PackageFooter` component used by Resorts and Packages.

The Clients / Imports tabs and the action buttons sit in the shared `PageBar`. Below `md` it is a white strip directly under the app header that stays in place while the list scrolls.

`src/clients/components/client-imports-panel.jsx` renders the Imports tab independently from the clients list. Each import card shows the current linked-client count separately from the original imported-row progress, plus its status and creation date. The card actions can filter the Clients tab to that import or begin deleting the import and its linked clients. Completed imports with no remaining client records are not listed.

### Add client

`src/clients/components/add-client.jsx` renders the create form in a portal. Name and at least one contact method are required. Additional fields can be added or removed; the form validates incomplete and duplicate fields before submitting. Creating a client refreshes the list and shows a success toast.

### Import clients

The Clients add menu opens `src/clients/components/client-import-modal.jsx`, a four-step CSV/XLSX import flow:

1. **Upload:** one file per import, first worksheet for workbooks, and a maximum of 500 non-empty data rows. Files over the limit are rejected before proceeding and show a red inline warning: “This file exceeds the 500-row import limit.”
2. **Select:** all discovered headers are selected by default; unwanted columns can be excluded.
3. **Match:** select a spreadsheet column for client name, email, and phone. Name and at least one contact method (email or phone) are required; the other contact field may remain unmapped. Selected columns not mapped to these client fields are saved in `custom_fields`.
4. **Preview:** enter a required, manually chosen import name and inspect up to five rows in a horizontally scrollable table. Import remains disabled until the name is nonblank.

On confirmation, the browser sends records in sequential batches of up to 100 (at most five batches). The footer progress indicator updates as each batch is committed. A migration-created `client_imports` row records the import name, initiating user, status, expected row count, imported row count, and timestamps. Each batch insert and its progress increment are transactional. A failed batch leaves previously committed clients linked to the saved import, and the import is marked failed when possible; cancellation during processing is not offered.

The import flow uses `read-excel-file` for XLSX parsing and a CSV parser for `.csv` input. It does not upload the source file to the server.

### Bulk deletion

`src/clients/components/bulk-client-delete-dialog.jsx` coordinates bulk deletion and uses the shared `appcomponents/alert.jsx` for confirmation and progress. Directly selected client IDs are sent to `DELETE /clients/bulk` in groups of at most 100. Selected import IDs use `DELETE /clients/imports/:importId/bulk` repeatedly until the server reports no remaining clients. On success, the page clears selection and refreshes both the clients and imports data; on failure, it displays the error and allows retrying.

Deleting an import card removes its clients in 100-record batches, then calls `DELETE /client-imports/:id` to remove the now-empty import record. Deleting a client individually refreshes the imports list as well, so the live count stays current.

### Details drawer and inline edit

`src/clients/components/client-details.jsx` renders the drawer in a portal with two header tabs, **Details** and **History** (the shared `SlidingTabs` control, the same component and size as the Clients/Imports tabs; the History *thread* UI is copied from the calendar event drawer):

- **Details** — contact information, added date, **added by** (username from `created_by`), **source** (`Manual` or `Imported via "…"`), and custom fields. The drawer background is blurred and dimmed; it closes through its close button, backdrop, Escape key, or browser Back action.
- **History** — the shared `activity-thread.jsx` timeline (dot + connector line + card per entry, actor bold, timestamp right, “Load more” at 20/page), **latest first**. Shows the full trail from `client_activity_log`: who added the client (manually, via CRM, or through which import), each later edit with the fields that changed, and everything that happened to each of the client's deals — added to a pipeline, stage moves, owner changes, pipeline moves, remarks and deletion. This is the source of truth: a deal's own History tab is the same log filtered to that deal, and entries stay here after the deal is deleted. Anyone with Clients access sees all of it, including entries from pipelines they cannot open. Edit always returns to the Details tab.

### Selection UX (bulk actions)

The header **Select** button shows the live count — `Select (N)` — and covers all pages: selection is a Set of client IDs that page navigation never clears, so ticking on page 1, moving to page 2, and ticking more accumulates into one total (CRM/Delete act on the whole set). Checkboxes on any page show only that page's ticks.

- **Visibility:** the Select/CRM/Delete buttons show when there *is* a selection (`hasSelection`: any client ticked **or** any import selected) — not when the client *count* merely happens to be > 0. Ticking an empty/failed import (count 0) still keeps the buttons.
- **Selected-import counts are live:** when imports are selected, their true totals are fetched (`GET /clients?importId=&limit=1`, only for the selected ones) and used for `Select (N)` and the CRM/Delete labels — the imports list's cached count can be stale.
- **Dropdown search:** the Select dropdown has a search field (server-side, 300ms debounce, same endpoint as the search modal). Matches render in the **main table / mobile cards** below (the modal cannot be summoned in selection state), where they're ticked. The search **persists after the menu closes** (like a filter) and clears only via the field's ✕ or Clear selection; it combines with the import filter and resets pagination to page 1.
- **No outside-click close:** the Select dropdown stays open while ticking results in the table (outside clicks only dismiss the Add/Filter menus). It closes via the Select toggle, Escape, Clear selection, or CRM/Delete.

For users with management access (Details tab footer), the orange pencil-only Edit button sits immediately left of the red Delete button. Edit mode starts with the selected client’s current values, including custom fields. It allows contact and additional-field changes, then sends a full update request (the server logs an `updated` entry with `changedFields` when anything actually changed). On success, the page replaces the matching list item and displays a success toast; on failure, the drawer keeps the form open and shows the error. Delete opens the shared confirmation dialog before making the request.

## Database migrations and local setup

The table and custom-fields column are created by:

- `src/db/migrations/0004_create_clients.sql`
- `src/db/migrations/0005_add_client_custom_fields.sql`

The migration runner reads `DATABASE_URL` from `erpnestbackend/.env`, applies numbered migrations in order, and records applied names in `app_migrations`. It uses a PostgreSQL advisory lock and a transaction per migration.

From the backend directory, run:

```sh
npm run db:migrate
```

Then start or build the backend as usual. Do not commit the `.env` file or database credentials.

## Main implementation files

### Frontend

- `src/clients/api.js` — authenticated client/import list, create, update, delete, and history (`fetchClientHistory`) requests. Import counts are resolved live per import (`GET /clients?importId=&limit=1`, in parallel) rather than trusting the list endpoint's own count.
- `src/clients/pages/clients.jsx` — page state and orchestration.
- `src/clients/components/clients-table.jsx` — responsive table/cards and pagination.
- `src/clients/components/client-imports-panel.jsx` — separate Imports tab panel.
- `src/clients/components/client-import-card.jsx` — import status, linked-client count, and actions.
- `src/clients/components/bulk-client-delete-dialog.jsx` — chunked bulk deletion and progress.
- `src/clients/components/add-client.jsx` — create form (built on the shared form below).
- `src/clients/client-form.js`, `src/clients/components/client-form-fields.jsx`, `src/clients/components/client-form-modal.jsx` — shared client form/validation/modal frame, also used by CRM Add-deal so both validate identically.
- `src/clients/components/client-to-pipeline.jsx` — add selected existing clients to a CRM pipeline in batches of ≤100 (`POST /crm/pipelines/:id/deals/existing/bulk`).
- `src/clients/components/client-search-modal.jsx` — thin wrapper giving the shared `src/appcomponents/search-modal.jsx` its client fields.
- `src/clients/components/activity-thread.jsx` — the history timeline, shared with the CRM deal drawer.
- `src/clients/components/client-import-modal.jsx` — file parsing, column selection/mapping, preview, and sequential batch upload.
- `src/clients/components/client-details.jsx` — details drawer with Details/History tabs, inline edit, and thread history.
- `src/appcomponents/alert.jsx` — reusable confirmation/progress alert used for bulk deletion.

### Backend

- `src/clients/clients.module.ts` — NestJS module registration.
- `src/clients/clients.controller.ts` — guarded route definitions.
- `src/clients/clients.service.ts` — Drizzle queries, normalization, validation, provenance, and history (`logClientActivity`/`logClientActivities` — bulk writes are a single multi-row INSERT, not one per row, so bulk add/import stays fast).
- `src/client-imports/` — authenticated import record and batch-processing endpoints.
- `src/clients/dto/create-client.dto.ts` — request validation.
- `src/schema/clients.ts` — Drizzle tables (`clients`, `client_activity_log`) and database constraints.
- `src/schema/client-imports.ts` — saved bulk-import metadata.
- `src/db/migrations/0004_create_clients.sql`, `0005_add_client_custom_fields.sql`, `0006_add_client_imports.sql`, `0014_client_history.sql` (source/created_by/updated_at + activity log), and `0015_crm_deal_creator.sql` (`crm_deals.created_by` + `added_to_pipeline` log action), and `0027_deal_history.sql` (`deal_id`, `actor_name` and the deal log actions) — database changes.
