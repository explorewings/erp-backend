# Reports Module

## Purpose and navigation

Reports is an independent daily-reporting module. The top-level **Reports** menu appears directly below **Packages** and opens `/erp/reports`. The menu is registered as `menu:reports`; superadmins and superusers can grant or remove it in **Settings → Permissions**.

Reports remain independent records with only `created_by → users.id` as a foreign key. When the author has Bookings access, a report can also attach a generated CSV snapshot of bookings they created on the report date; no booking data is copied into the report database row.

## Report fields

- **Report date** — the date the report covers. It defaults to today; valid past dates are allowed, but future dates and configured off days are rejected.
- **Submitted at** — set by the database (`DEFAULT now()`) when the report is created and never changed afterwards. It is the authoritative submission time and the start of the edit window.
- **Updated at** — set when the report or its remarks change.
- **Edited at** — set when the report's content (date, points, or attachment) actually changes after submission, by the submitter or an elevated user. Saving unchanged content or changing remarks does not set it. When set, the card and the report drawer show an **Edited** tag next to the submission time, like WhatsApp; hovering it shows when. Only the latest edit time is kept; there is no edit history.
- **Created by** — the authenticated user; the client cannot choose or override it. If that user is later deleted, the column becomes `NULL` (`ON DELETE SET NULL`) and the UI shows "Unknown user".
- **Reports** — a JSONB array of pointwise text entries: 1 to 100 points, each trimmed and 1 to 5000 characters long.
- **Attachment** — optional, one of a URL, an uploaded file, or a generated bookings CSV.
  - URLs must be `http` or `https` and at most 2048 characters.
  - Files go to the existing private S3-compatible storage under `reports/<uuid>-<file name>`. They are limited to 10 MB and to these MIME types (as reported by the upload): PDF, Word (`.doc`/`.docx`), Excel (`.xls`/`.xlsx`), CSV, plain text, JPEG, PNG, and WebP.
  - The **Bookings** attachment option gathers the signed-in author's bookings created on the report date (in `REPORTS_TIMEZONE`) and attaches them as `bookings-YYYY-MM-DD.csv`. It uses the same private file storage and download flow as an uploaded CSV. The CSV is a snapshot; it does not change if the booking is edited later.
  - A database check constraint keeps the attachment columns consistent with the attachment type.
- **Remarks** — nullable reviewer comments, up to 4000 characters, editable only by superadmin and superuser. Blank remarks are saved as `NULL`.

## Access and editing

- The roles that can use Reports are staff, admin, superadmin, and superuser.
- Staff and admins can submit reports and see only their own. Superadmin and superuser see everyone's and can submit their own reports too. Both use 100-report server-side pages, newest `submittedAt` first.
- The Bookings attachment tab is shown only when the user has `menu:bookings` access. Its lookup is scoped to bookings whose `created_by` is the current user; it never includes bookings merely assigned to them.
- Each person can submit only one report per report date. A database unique constraint on `(created_by, report_date)` enforces this. The API returns `409 Conflict` ("You already submitted a report for this date.") on a second submission, or on an edit that moves a report to a date that already has one.
- A submitter can edit or delete their own report only during the first 15 minutes after `submittedAt`. The server enforces the deadline; the UI shows Edit and Delete only inside the same window.
- Superadmin and superuser can view, edit, and delete any report at any time and add or clear remarks. Remarks have no time limit.
- Reports access follows the shared explicit-grant model: staff and admins need an active `menu:reports` grant to see the menu or use its API, and missing grants are denied. Superadmin and superuser bypass menu grants. Report ownership and edit rules are enforced separately from the grant.
- Deleting is done from the report view drawer and always asks for confirmation through the shared app `Alert`.

## Settings and reminders

Superadmin and superuser see a settings icon to the right of **New report**. It opens a dropdown (not a drawer or modal) with:

- **Submission due time** — the time of day a day's report is due, in IST (`Asia/Kolkata`, overridable with the `REPORTS_TIMEZONE` env variable). It defaults to **9:00 PM** and can be changed at any time; clearing it turns reminders off.
- **Off days** — weekdays that do two jobs: no report can be dated on them, and no reminder is sent on them. The rule goes by the report's date, not the day it is submitted. The server rejects a new report, or an edit that moves a report, onto an off day ("Sunday is an off day. Reports can't be dated on it."), and that error is shown in the report drawer. On an off day, clicking **New report** shows the toast "Reports can't be submitted on off days." instead of opening the drawer, the same way the one-report-per-day rule does. A report already dated on a day that later became an off day keeps its date and stays editable. Off days apply to everyone, including superadmin and superuser. They are stored as `report_settings.skip_days` and sent as `skipDays` in the API.

The settings are one row in `report_settings`.

## Notifications

Reports writes to the shared notification bell:

- **Report not submitted** (`report_missing`) — every 5 minutes the API checks whether today's due time (in the Reports timezone) has passed and today is not an off day. If so, it notifies each active staff/admin with Reports access who has no report dated today. Each person gets at most one reminder per date, so restarts and multiple API instances don't repeat it, and a reminder missed while the API was down is still sent later the same day (but not after midnight). Superadmin and superuser are not reminded. Opening it goes to `/erp/reports?new=1`, which opens the new-report form. Set `REPORTS_REMINDER=off` to disable the check on an instance.
- **Remarks added / updated** (`report_remarks_added`, `report_remarks_updated`) — sent to the report's submitter when an elevated user adds or changes remarks. Clearing remarks sends nothing, and remarking your own report sends nothing. The notification shows the first 160 characters of the remarks and opens the report at `/erp/reports?report=<id>`.

## Filters

- **Date** — everyone can filter the list to a single report date.
- **User** — superadmin and superuser can filter the list to one submitter through a user search picker. For staff and admins the server ignores this filter and always returns only their own reports.

## Page layout

The Reports page is one daily-report feed for every role: filters, **New report** and settings sit in the shared `PageBar` (`pinned`) above the report cards. There are no report-type tabs or KPI/team-summary dashboard on this page. On phones the bar is a white strip directly under the header and filters / **New report** show icons only. The bar stays visible behind the report drawer, so opening the form no longer shifts the page.

## API

All endpoints are under `/rest/v1/reports` and need a valid JWT.

| Method | Route | Access | Purpose |
|---|---|---|---|
| `GET` | `/reports?page=1&limit=100&date=YYYY-MM-DD&userId=<uuid>` | Staff/admin and elevated roles | List own reports, or all reports for elevated roles. `page` defaults to 1; `limit` defaults to 100 and must be 1–100; `date` and `userId` are optional (`userId` applies to elevated roles only). The response includes `items`, `total`, `page`, `pageSize`, `totalPages`, `date`, and `userId` |
| `GET` | `/reports/:id` | Staff/admin and elevated roles | One report. Staff/admin get `404` for anyone else's report. Used by notification links |
| `GET` | `/reports/settings` | Staff/admin and elevated roles | Read `dueTime` (`HH:MM` or `null`), `skipDays` (0 = Sunday … 6 = Saturday), `timezone`, and `updatedAt`. Every Reports user can read it so the form knows the off days |
| `PATCH` | `/reports/settings` | Superadmin/superuser | Save `{ "dueTime": "HH:MM" \| null, "skipDays": number[] }` |
| `POST` | `/reports` | Staff/admin and elevated roles | Submit a report as `multipart/form-data` with `reportDate`, `reports` (a JSON array), `attachmentMode` (`none`, `url`, or `file`), and optionally `attachmentUrl` or `file` |
| `PATCH` | `/reports/:id` | Staff/admin and elevated roles | Edit within the submitter's 15-minute window; elevated roles can edit any report. Same fields as `POST`, plus `attachmentMode: keep` to leave the current attachment unchanged. A replaced or removed file is deleted from storage |
| `PATCH` | `/reports/:id/remarks` | Superadmin/superuser | Add or clear reviewer remarks (JSON body `{ "remarks": string \| null }`) |
| `DELETE` | `/reports/:id` | Staff/admin and elevated roles | Delete within the submitter's 15-minute window; elevated roles can delete any report. Also removes an uploaded file from storage |

The report form's Bookings option uses `GET /bookings/created-by-me?date=YYYY-MM-DD` (requires `menu:bookings`) to load the author's bookings for that date. It exports booking number, client, trip, travel dates, member count, totals, payment status and lifecycle status as a CSV and submits it through the normal report-file attachment flow.

Each report in a response contains `id`, `reportDate`, `reports`, `createdBy`, `createdByUsername`, `submittedAt`, `updatedAt`, `editedAt` (or `null`), `attachment`, and `remarks`. A URL attachment comes back as `{ type: 'url', url }`. A file attachment comes back as `{ type: 'file', url, name, contentType, size }`, where `url` is a pre-signed download link. Its lifetime comes from `S3_PRESIGN_TTL_SECONDS` (7 days by default). If a report is saved or deleted but its old file could not be removed from storage, the response includes a `cleanupWarning`.

## Database

Run `npm run db:migrate` from `erpnestbackend` to apply pending migrations.

- `0016_create_reports.sql` creates the `reports` table, its indexes and check constraints, and registers the `menu:reports` permission.
- `0017_explicit_menu_grants.sql` applies the explicit-grant behavior by removing stored menu deny rows, so only an explicit allow grants access.
- `0019_reports_unique_per_day.sql` adds the `(created_by, report_date)` unique constraint. If duplicates already exist, it stops with an error instead of deleting data. Rows whose `created_by` is `NULL` are not affected by the constraint.
- `0020_reports_edited_and_settings.sql` adds `reports.edited_at` and creates the single-row `report_settings` table (no off days).
- `0021_report_due_time_default.sql` makes 9:00 PM the default due time and applies it to the settings row if nobody has saved settings yet.

Staff and admins need a superadmin or superuser to grant Reports access before they can use it.
