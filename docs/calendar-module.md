# Calendar Module Plan — ExploreWings ERP (v2)

Status: **implement-ready, phased**. Supersedes v1. Each phase lists agent tasks with acceptance checks.
After **Phase 0 (contract freeze)**, frontend phases may run in parallel with backend phases against the frozen contract.

## Decisions locked (owner-confirmed)

| # | Decision |
|---|---|
| D1 | **Assignees by type:** `task` = single assignee, `followup` = single assignee, `meeting` = multiple members (or open to all), `announcement` = everyone (no assignees). |
| D2 | **Self-assigned tasks skip review:** `progress → completed` directly (no `on_review`). |
| D3 | **Private meetings are creator + members only, including superadmin.** No superadmin bypass. |

## Decisions made by default (override if wrong)

| # | Decision |
|---|---|
| A1 | Everyone may self-assign a task, **in addition to** the role table (incl. admin → self, superadmin → self). Nobody may assign to a superadmin except that superadmin themself. |
| A2 | Task **deadline = `ends_at`**. `starts_at` = when the task was created/started. Tasks render on the calendar on the deadline day only. |
| A3 | `failed` is **never settable by anyone** (incl. superadmin). Superadmin may move a `failed` task to any other status (reopen). |
| A4 | `on_review` and `request_cancelation` are **exempt from `failed`** (both wait on the creator). |
| A5 | `on_hold` requires `hold_until` (max `MAX_HOLD_DAYS`, default 7). When it passes, the task auto-reverts to its previous status and normal `failed` rules resume. |
| A6 | Hard delete is removed; **soft delete + activity log** everywhere. |
| A7 | Users are soft-deleted (`is_active=false`), never hard-deleted. Role changes do not retroactively invalidate existing assignments. |
| A8 | Admins do **not** get team-wide visibility into staff tasks (unchanged from v1). Out of scope. |
| A9 | Private meetings can be edited/deleted by the **creator only**. Open meetings: creator + admin + superadmin. |
| A10 | Followup has no `failed` status; overdue followups show a derived `overdue` badge only. |
| A11 | Status value `complete` (followup) is normalised to `completed`. |

## Decisions made 2026-11-08 (owner-confirmed, override the tables below)

| # | Decision |
|---|---|
| D4 | `failed` → `assigned` only, by C/S, with a new deadline > now. Superadmin may also cancel. Overrides A3. |
| D5 | `hold_until` must be ≤ the deadline (replaces the `MAX_HOLD_DAYS` cap). Lifting a hold returns to `previous_status`. `on_hold → on_review` is removed; review is requested from `progress` only. |
| D6 | Superadmin reopens `completed`/`cancelled` to `assigned` only; new deadline required if the old one has passed. |
| D7 | Staff are stored with role `staff` (the plan's `user`); both are treated as staff. |
| D9 | Extension requests: the assignee may ask for a later deadline (`request_extension`: proposed date after the current deadline + reason) while a task is `assigned`, `progress` or `failed`. One pending request at a time; status is unchanged until C/S approves (`approve_extension`, deadline defaults to the requested date; a failed task returns to `assigned`) or declines (`decline_extension`). The assignee may withdraw. Unlimited requests over time, all logged. Columns `extension_until`, `extension_reason` (migration 0012). |
| D10 | Notifications are a shared module — see **`notification-module.md`** for the full implementation. In short: shared `notifications` table + `erpnestbackend/src/notifications` (migration 0013) replacing the calendar-only `calendar_notifications` table; `CalendarNotifier` writes a row per recipient inside the same transaction as the change (actor never notified); workflow triggers + meeting invites/cancellations + announcements to all active users + auto-failed. Header bell polls the unread count every 30 s; drawer pages 50 at a time (server-side, Load more); links deep-open the event (`/erp/calendar?event=ID`). |
| D8 | Workflow steps are sent as `PATCH { version, action, ...fields }` (e.g. `action: "hold"`), not a raw `status`. Each event's `permissions.actions` lists `{ action, to, fields }`; `allowedStatuses` / `requiredFieldsByStatus` are still sent. Reassigning resets `reject_count` to 0. |
| D11 | Mobile calendar layout (<lg): the month `DateSwitcher` sits left in the month header (compact: 32px tall, short date "Nov 8, 2026"); to its right an icon-only **+** button (opens the create drawer, menu right-aligned). There is **no Events button** — tapping a date in the grid (including the already-selected day) opens the schedule drawer directly, already showing that day. The drawer (DrawerShell) header shows "Events" with the date in small muted text under it, the reload button left of the close button, and the events lane starting right under the header. Desktop (lg+) keeps the two-column layout: schedule column (Schedule + date + reload + Add event) left, month right with the full-size switcher. The schedule panel lists the day's events **newest-update-first** (`updatedAt` desc, client-side sort; month grid and API order unchanged). |
| D12 | Every drawer closes on **Escape and the browser/phone back button**. Shared helpers live in `erpfrontend/src/components/drawer-back.js`: a drawer stack (Escape/back affect only the topmost drawer when stacked, e.g. event details over the mobile Events drawer) and `useCloseOnBack(enabled, onClose)` returning `close()` (pop the history marker) and `release()` (close without popping — used before in-app navigations like notification deep-links). Drawers push a unique `ewDrawer` history marker on open; back pops it instead of leaving the page. Applied to: mobile Events drawer, event details drawer, create-event drawer, notifications drawer. |
| D13 | **Event history tab.** The event drawer header is two tabs — the type label (Task/Meeting/Announcement) and **History** — showing the event's full `calendar_event_log` trail since creation: actor, human-readable action (workflow steps land in the log as `status_changed` + `meta.step`, translated to labels like "Submitted for review"), status transitions (`from → to`), reason, timestamp; 20 per page + Load more; refetches on event update. Served by `GET /calendar/:id/history` with the same visibility predicate as `findOne` (only people who can see the event read its trail). History is a view-mode tab; edit mode keeps the form. Timeline styling: orange checkpoint dots joined by a thin orange connector line on the left of the cards. |

Implemented in this pass: migration `0011_calendar_v2.sql`, `CalendarPolicy`, task/announcement/meeting endpoints, sweeper, event log and `GET /calendar/updates`. Not yet: image upload, `reassign-user`.

---

## 0. Spec summary

### Types (single table `calendar_events`, discriminator `type`)
- `task` — delegated work, deadline, priority, single assignee
- `announcement` — broadcast to all active users
- `meeting` — time-boxed, single slot, `open` / `private`, members
- `followup` — **LAST PHASE**, CRM-linked, single assignee; blocked server-side until Phase 7

### Roles
- `superadmin` (= `superuser`): sees all tasks, announcements, followups and open meetings; full CRUD on those; toggles any status except `failed`; **sees a private meeting only if creator/member**.
- `admin`: sees own + assigned + announcements + open meetings + private meetings where member. Creates tasks for staff or self; creates/edits/deletes any announcement.
- `staff` / `user`: same visibility as admin. Creates tasks (self only), meetings, followups (self only).

### Task assignment constraints
| Creator | Can assign to |
|---|---|
| superadmin | any non-superadmin user, or self |
| admin | staff (`user`) only, or self |
| staff | self only |

Validated **at assignment time only** (A7). Meeting members and followup assignees use their own validators (no shared join table).

### Visibility predicate (ONE function, used by list, findOne, create-return, PATCH, DELETE, search, `assigneeId` filter, updates feed)
```
superadmin:
  tasks/followups/announcements: all
  meetings: open, or private where created_by=me or member
others:
  created_by = me
  OR assignee_id = me                       (task/followup)
  OR type = 'announcement'
  OR (type='meeting' AND visibility='open')
  OR (type='meeting' AND visibility='private' AND member=me)
AND deleted_at IS NULL
```
Invisible rows return **404** (not 403) on every endpoint. 403 is only for visible-but-not-allowed actions.

---

## 1. Task lifecycle

### Stored statuses
`assigned, progress, on_review, completed, on_hold, request_cancelation, cancelled, failed`

UI label: `assigned (n+1)` when `reject_count > 0` (stored value stays `assigned`).

### Fields
- Required: `title`, `deadline` (→ `ends_at`), `assignee_id`
- Optional: `description`, `priority` (`low|medium|high|urgent`, default `medium`, **creator/superadmin only**)
- Workflow fields: `hold_reason`, `hold_until`, `cancel_reason`, `completion_remarks`, `reject_count`, `previous_status`

### Transition matrix (assignee-reviewed tasks: creator ≠ assignee)
`A`=assignee, `C`=creator, `S`=superadmin

| From | To | Who | Requires / effects |
|---|---|---|---|
| `assigned` | `progress` | A, S | — |
| `progress` | `on_review` | A, S | — |
| `on_hold` | `on_review` | A, S | clears hold fields |
| `assigned`, `progress` | `on_hold` | A | `hold_reason` + `hold_until` required; stores `previous_status` |
| `assigned`, `progress` | `on_hold` | C, S | `hold_until` required; `hold_reason` optional |
| `on_hold` | `previous_status` (`assigned`/`progress`) | C, S, system | system fires at `hold_until`; clears hold fields |
| `on_review` | `completed` | C, S | optional `completion_remarks` |
| `on_review` | `assigned` | C, S | reject: `reject_count += 1`, optional note |
| `assigned`, `progress`, `on_hold` | `request_cancelation` | A | `cancel_reason` required; stores `previous_status`; does NOT cancel |
| `request_cancelation` | `cancelled` | C, S | approve |
| `request_cancelation` | `previous_status` | C, S (decline), A (withdraw) | clears `cancel_reason` |
| any non-terminal | `cancelled` | C, S only | optional `cancel_reason` |
| `failed` | `assigned` | C, S | **new deadline > now required** (extension) |
| `completed`, `cancelled` | any except `failed` | S only | reopen; new deadline required if already past |
| `assigned`, `progress` | `failed` | **system only** | `ends_at < now` (see 1.2) |

Anything not in the table is rejected (400 `INVALID_TRANSITION`). Notable rejections: `assigned → on_review`, `on_review → on_hold`, `on_review → progress`.

### Self-assigned tasks (creator = assignee; evaluated dynamically)
| From | To | Who |
|---|---|---|
| `assigned` | `progress` | creator |
| `progress` | `completed` | creator (**skips review**, D2) |
| `assigned`, `progress` | `on_hold` | creator (`hold_until` required) |
| any non-terminal | `cancelled` | creator (direct; no `request_cancelation`) |
| `failed` | `assigned` | creator (new deadline required) |
`on_review` and `request_cancelation` are not available. Reassigning to another user resets status to `assigned` and switches the task to the reviewed matrix.

### 1.2 `failed` — single source of truth
One predicate `isTaskFailed(task, now)` = `ends_at < now AND status IN ('assigned','progress')`. It is used by:
1. read-time derivation (`effectiveStatus` in API response),
2. the SQL filter fragment for status queries,
3. a **sweeper** (every 5 min) that persists `failed`, writes a log entry and notifies the creator.

Because all three share the predicate, list filters, badges and notifications cannot disagree. `on_hold` is exempt until `hold_until`; after that the task reverts and the predicate applies again.

### Edit rules
- Creator/superadmin may edit title, description, deadline, priority, assignee while status ∈ {`assigned`, `progress`, `on_hold`, `failed`}. Not while `on_review` (reject first).
- Assignee PATCH may only carry: status transition + `hold_reason`, `hold_until`, `cancel_reason`, `completion_remarks`. Any other field → 400.
- Deadline extension on a `failed` task reverts it to `assigned`.

---

## 2. Announcement
- Stored status: `scheduled | cancelled`. `upcoming | live | ended` are **derived on read** from the time window; `cancelled` is never overridden.
- Multi-day span: `starts_at` + `duration` (API takes `durationMinutes`, UI offers days/hours; server computes `ends_at`).
- Create: admin, superadmin. Edit/delete/cancel: creator, any admin, superadmin.
- Required: `title`, `description`, `startsAt`, `durationMinutes`. Optional: image (via upload endpoint, section 7).
- Audience: all active users. No assignee rows.
- Ended announcements are read-only except delete.

## 3. Meeting
- Stored status: `scheduled | cancelled`; `upcoming | live | ended` derived on read.
- Single slot. Required: `title`, `startsAt`, `durationMinutes`, `visibility` (`open|private`), `location` (link OR physical place).
- Members: `calendar_meeting_members`, any role including superadmin. Creator is always implicitly a member.
- Open: visible to everyone; members are invitees (notified). Private: creator + members only (D3).
- Create: all staff. Edit/delete/cancel: creator always; admin/superadmin **only for open meetings** (A9). Members are view-only.
- Ended meetings are read-only except delete.

## 4. Followup (LAST PHASE)
- Statuses: `assigned → completed | cancelled`. No auto-fail (A10).
- Fields: `title`, `date`, `status`, `remarks` (stored in `completion_remarks`, **required only on completion**), `pipeline_id` FK, `deal_id` FK, `assignee_id`, optional `description`.
- Cascade: pipeline → deal → assignee. Admin limited to pipelines they can access + staff on that pipeline/deal; staff self only.
- `POST type=followup` returns 400 `FOLLOWUP_DISABLED` unless `CALENDAR_FOLLOWUP_ENABLED=true`.

---

## 5. Data model

### `calendar_events`
| Column | Notes |
|---|---|
| `id` serial PK | |
| `type` | CHECK ∈ task, announcement, meeting, followup |
| `title`, `description` | title non-empty |
| `status` | **per-type CHECK**: task ∈ {assigned, progress, on_review, completed, on_hold, request_cancelation, cancelled, failed}; announcement/meeting ∈ {scheduled, cancelled}; followup ∈ {assigned, completed, cancelled} |
| `starts_at`, `ends_at` | `timestamptz`, CHECK `ends_at >= starts_at` (task: `ends_at` = deadline) |
| `location` | meeting venue/link (required for meeting) |
| `visibility` | meeting only: `open|private`, default `open` |
| `priority` | task only, default `medium` |
| `image_url` | announcement only |
| `assignee_id` uuid FK users | task/followup: NOT NULL; others: NULL (CHECK by type) |
| `previous_status` | hold/cancel-request revert target |
| `hold_reason`, `hold_until` | |
| `cancel_reason` | replaces the old `followup_cancellation` |
| `reject_count` int default 0 | drives `assigned (n)` |
| `completion_remarks` | single remarks column (drop `remarks`) |
| `version` int default 1 | optimistic concurrency |
| `created_by` uuid NOT NULL FK users, **ON DELETE RESTRICT** | |
| `deleted_at`, `deleted_by` | soft delete |
| `created_at`, `updated_at` | |
| `pipeline_id`, `deal_id` | **added in Phase 7 migration with real FKs** (`deal_id`, not `deal_name`) |

`extension_request`: stop reading/writing now (hold reason is the extension mechanism); drop in the Phase 6 cleanup migration after confirming it is empty or backfilled into `hold_reason`.

Indexes: `starts_at`, `ends_at`, `type`, `status`, `created_by`, `assignee_id`, partial `(deleted_at) WHERE deleted_at IS NULL`.

### `calendar_meeting_members(event_id, user_id, created_at)`
UNIQUE(event_id, user_id), FK event CASCADE, FK user RESTRICT. Replaces the shared `calendar_assignees` table (migration 0012 moves meeting rows here and task/followup rows to `assignee_id`; if a legacy task has >1 assignee, keep the earliest and log the rest).

### `calendar_event_log` (audit + Updates panel feed)
`id, event_id, actor_id, action, from_status, to_status, reason, meta jsonb, created_at`.
Actions: `created, updated, status_changed, reassigned, deadline_extended, hold_set, hold_lifted, cancel_requested, cancel_approved, cancel_declined, rejected, failed_auto, deleted`.
The `UpdatesPanel` reads this table, filtered by the visibility predicate. `assigned (n)` history comes from here as well.

### `notifications` (shared module — see **`notification-module.md`**)
Replaces the calendar-only `calendar_notifications` table planned earlier. Migration `0013_create_notifications.sql`; written by `CalendarNotifier` inside the same transaction as the change; served by `src/notifications` (list page size 50 server-side, unread-count, mark-read). All calendar triggers and kinds are listed in the notifications doc.

### Users lifecycle
- Soft delete only (`is_active`). Deactivation is **blocked** while the user has open tasks as creator or assignee, unless `reassignTo` is supplied (superadmin-only endpoint `POST /calendar/reassign-user {fromUserId, toUserId}`). This removes the orphaned-creator and zero-assignee cases.
- Role change: no retroactive invalidation (A7); a report of affected open tasks is returned to the superadmin.

---

## 6. API (`/rest/v1/calendar`)

| Endpoint | Method | Notes |
|---|---|---|
| `/calendar` | GET | **`from` and `to` required**; max range 62 days (400 otherwise). Filters `type`, `assigneeId`, `search`. No pagination; hard cap 2000 rows with `truncated: true`. Visibility predicate ANDed with every filter. |
| `/calendar/:id` | GET | Viewer-aware; 404 if invisible. |
| `/calendar` | POST | Creator-role gated per type; `created_by` = caller; return via viewer-aware `findOne`. |
| `/calendar/:id` | PATCH | Body carries `version`; 409 `VERSION_CONFLICT` (with current row) on mismatch. Merges patch with existing row **before** validating `ends_at >= starts_at`. |
| `/calendar/:id` | DELETE | Soft delete. Creator or superadmin; creator may delete a task only while `assigned` or `cancelled`, otherwise cancel it first. Admin may delete any announcement. |
| `/calendar/updates` | GET | Paginated activity feed (page_size 20) for the right panel. |
| `/calendar/:id/history` | GET | Audit trail of one event (D13): 404 unless visible to the viewer (same predicate as `:id`); newest-first log entries `{ action, fromStatus, toStatus, reason, meta, createdAt, actor }`, 20 per page + `hasMore`. |
| `/calendar/uploads` | POST | Announcement image upload (section 7). |
| `/calendar/reassign-user` | POST | Superadmin only. |

### Response shape (every event)
```json
{
  "id": 12, "type": "task",
  "status": "progress",
  "effectiveStatus": "failed",
  "label": "assigned (2)",
  "assignee": { "id": "...", "username": "...", "role": "user" },
  "members": [],
  "version": 4,
  "permissions": {
    "canEdit": true,
    "canDelete": false,
    "canReassign": true,
    "allowedStatuses": ["on_hold", "on_review"],
    "requiredFieldsByStatus": { "on_hold": ["hold_reason", "hold_until"] }
  }
}
```
**The frontend renders actions only from `permissions`.** It never re-implements the transition matrix.

### Error codes
400 validation / `INVALID_TRANSITION` / `FOLLOWUP_DISABLED`; 401 unauthenticated; 403 visible but not allowed; 404 missing or invisible; 409 `VERSION_CONFLICT`.

---

## 7. Cross-cutting rules

- **Time zones:** all columns `timestamptz` (UTC). Display zone from `APP_TIMEZONE` env (e.g. `Asia/Kolkata`), applied with `date-fns-tz`. A multi-day event appears on every **local** day between start and end; an event ending exactly at 00:00 does not spill into the next day.
- **Duration:** API accepts `durationMinutes`; server computes `ends_at`. Only `ends_at` is stored.
- **Image upload:** `POST /calendar/uploads` multipart; jpeg/png/webp only, magic-byte check, max 2 MB, stored via the existing storage service; `image_url` must originate from this endpoint; replaced/deleted images are purged by a cleanup job.
- **Guards:** `JwtGuard`, `RolesGuard`, and the shared explicit `menu:calendar` grant guard on every route. All fine-grained calendar rules live in one `CalendarPolicy` class used by the service.
- **Code structure:** transitions are **table-driven data** (`constants/task-transitions.ts`), not nested ifs, so the matrix above and the code stay identical.

---

## 8. Backend structure (`erpnestbackend/`)

```
src/calendar/
  calendar.module.ts
  calendar.controller.ts
  calendar.service.ts
  calendar.policy.ts               — visibility + permissions + allowedStatuses
  calendar.notifier.ts             — writes notification rows in the same transaction as the change (D10)
  calendar.sweeper.ts              — failed + hold-expiry sweeper (every 5 min)
  calendar-log.service.ts          — activity log
  dto/
    create-calendar-event.dto.ts
    update-calendar-event.dto.ts
    list-calendar-query.dto.ts     — from/to required, page/pageSize on GET /calendar
  constants/
    statuses.ts                    — per-type status enums
    task-transitions.ts            — matrix as data (section 1), incl. extension requests (D9)
    roles.ts                       — assignment + creator gates
src/notifications/                 — shared notifications module (D10; see notification-module.md)
  notifications.module.ts
  notifications.controller.ts      — GET /notifications, GET /notifications/unread-count, PATCH /notifications/read
  notifications.service.ts         — PAGE_SIZE = 50 (server-side only)
  dto/notifications.dto.ts
src/schema/
  calendar.ts                      — events, meeting_members, event_log
  notifications.ts                 — shared notifications table
src/db/migrations/
  0009_create_calendar_tables.sql
  0010_calendar_followup_columns.sql
  0011_calendar_v2.sql                     — spec columns, per-type status CHECKs, timestamptz, indexes
  0012_calendar_extension_requests.sql     — extension_until, extension_reason (D9)
  0013_create_notifications.sql            — shared notifications table (D10)
  0014_calendar_followup_fks.sql           (pipeline_id, deal_id FKs; check CRM table order) — Phase 7
```
Create type dispatch: DTO validation is per type (task requires deadline + assignee; meeting requires visibility + location; etc.) using `@ValidateIf`, so unrelated fields are rejected rather than silently stored.

---

## Phase 0 — Contract freeze
Agents: backend ×1, frontend ×1.

1. Commit `task-transitions.ts`, `statuses.ts`, `roles.ts` and the `permissions` response shape.
2. Publish OpenAPI (or shared TS types) for all endpoints in section 6, plus a mock server/fixtures so frontend phases can start immediately.

Acceptance: contract reviewed; fixtures cover every task status and both meeting visibilities.

## Phase 1 — Backend core
Agents: backend ×2, QA ×1.

1. Migrations 0011 + 0012 (includes legacy assignee data move). `npm run db:migrate` clean on a copy of prod data.
2. `CalendarPolicy`: visibility predicate, `validateTaskAssignee` (section 0 table), meeting-member validator, creator-role gates, `permissions` builder.
3. Service: viewer-aware `list/findOne/create/update/remove`; version check; merged-state date validation (**mass-update guard fixed here, not Phase 5**); reason-field cleanup on leaving `on_hold`, `completed`, `cancelled`, `request_cancelation`; soft delete; block `type=followup`.
4. Shared `isTaskFailed` + `effectiveStatus` derivation; derived `upcoming/live/ended`.
5. **Unit tests in this phase:** full transition matrix (reviewed + self-assigned), assignment matrix, visibility matrix (incl. private meeting vs superadmin), 403/404/409 cases.
6. `npm run db:migrate && npm run build`.

Acceptance: matrix tests green; GET by id for an invisible event returns 404; stale `version` returns 409; build clean.

## Phase 2 — Backend support
Agents: backend ×1.

1. Sweeper (failed + hold expiry) using the shared predicate.
2. Event log + notifications; `/calendar/updates`.
3. Image upload endpoint + purge job.
4. `reassign-user` endpoint; deactivation block.

Acceptance: auto-failed task writes a log entry and notifies the creator; hold expiry reverts status; upload rejects wrong type/size/magic bytes.

## Phase 3 — Frontend: API client + calendar shell
Agents: frontend ×1 (starts after Phase 0 on mocks).

1. `src/lib/api.js`: axios instance, JWT header, 401 → logout, typed error passthrough, 409 handling (refetch + prompt).
2. `CalendarComponent`: month grid, 70/30 layout, per-type dots, `eventsByDate` with local-timezone day bucketing and multi-day span. Always queries by month range; no pagination.
3. `EventsPanel` (selected day, independent fetch) and `UpdatesPanel` fed by `/calendar/updates`, refreshed on mutation.
4. Routing: all calendar routes → `calendar/pages/calendar.jsx`; `App.jsx` guard `menu:calendar` + staff-role check. Responsive: panels stack on mobile.

Acceptance: month nav, day select, panel refresh on mutation; no raw axios strings outside `api.js`.

## Phase 4 — Frontend: Task module
Agents: frontend ×2.

1. `events/task/components/`: `AddTaskModal`, `UpdateTaskModal` (creator edit vs assignee view), `TaskCard`, `TaskTabForm`. Assignee options by role: admin → staff + self; staff → self; superadmin → non-superadmin + self; **no other superadmin option**.
2. Status control renders **only `permissions.allowedStatuses`** and forces `requiredFieldsByStatus` inputs (`hold_reason` + `hold_until`, `cancel_reason`). `failed` is never selectable. Show `assigned (n)` label and `effectiveStatus` badge.
3. Self-assigned tasks show `Complete` directly from `progress`.
4. Priority editable by creator/superadmin only.

Acceptance walk: admin creates → staff assignee; assignee holds with reason + date; creator lifts; assignee submits; creator rejects (`assigned (2)`); resubmits; creator completes. Self-assigned task goes `progress → completed`. Failed task: creator extends deadline → `assigned`.

## Phase 5 — Frontend: Announcement + Meeting
Agents: frontend ×2.

1. `AddAnnouncementModal` (title, description, date, duration, image upload), `UpdateAnnouncementModal`, `AnnouncementCard`; multi-day span rendering.
2. `AddMeetingModal` (title, date/time, duration, open/private, location, members picker any role), `UpdateMeetingModal`, `MeetingCard`.
3. Derived status badge (upcoming/live/ended/cancelled).

Acceptance: private meeting invisible to non-members **and to a non-member superadmin**; open meeting visible to all; admin can edit an open meeting but not a private one; announcement dots span days correctly across the timezone boundary.

## Phase 6 — Integration tests + hardening
Agents: QA ×1, backend ×1.

1. Integration/e2e: role × type × status endpoint matrix, concurrent PATCH (409), search/assignee filter cannot leak invisible rows, sweeper timing, upload limits.
2. Migration 0013 cleanup (`extension_request`, `remarks`).
3. Load check: busiest month under 2000-row cap; index review.

Acceptance: suite green; no regressions in existing modules.

## Phase 7 — Followup (LAST, after CRM complete)
Agents: backend ×1, frontend ×1.

1. Migration 0014: `pipeline_id`, `deal_id` real FKs (verify CRM tables exist first). Enable `CALENDAR_FOLLOWUP_ENABLED`.
2. Cascade endpoint: pipelines the user can access → deals in pipeline → assignees (admin: staff per pipeline+deal access; staff: self). Server rejects any assignee outside the cascade with 400.
3. `events/followup/components/`: `AddFollowupModal` (pipeline → deal → assignee, each step disabled until the previous is chosen), `UpdateFollowupModal`.
4. Statuses `assigned / completed / cancelled`; `completion_remarks` (aftercall) required on completion; derived `overdue` badge.

Acceptance: cannot pick assignee before pipeline + deal; invalid assignment blocked server-side with 400.

---

## Out of scope (explicitly deferred)
Recurring events, reminders, meeting conflict detection / RSVP, task comments and attachments, admin team-wide visibility (A8), per-assignee task status.

## Change index (v1 issue → resolution)
| v1 issue | Resolution |
|---|---|
| `failed` on `on_review` tasks | A4, section 1.2 |
| `failed` never persisted / filters disagree | shared predicate + sweeper + read derivation |
| `on_hold` dodges deadline | A5 `hold_until` cap + auto-revert |
| Self-assignment vs table | A1 |
| Self-assigned review collision | D2, self-assigned matrix |
| Superadmin vs private meetings | D3, visibility predicate |
| Admin meeting permission mismatch | A9 |
| Superadmin "any status" vs `failed` | A3 |
| `assigned (2)` / missing columns | `reject_count`, `previous_status`, `cancel_reason`, `hold_until` |
| Deadline ambiguity | A2 |
| `deal_name` FK | `deal_id` |
| Duplicate/dead columns | single `completion_remarks`; `extension_request` dropped Phase 6 |
| No per-type status CHECK | per-type CHECKs in 0011 |
| Multi-assignee ambiguity / shared join table | D1: `assignee_id` + `calendar_meeting_members` |
| FK SET NULL / CASCADE orphans | RESTRICT + soft delete + deactivation block |
| Role changes | A7 |
| Stored vs derived status | stored `scheduled/cancelled` only for time-based types |
| Missing transition matrix | section 1 tables |
| No notifications / audit | `calendar_event_log`, `calendar_notifications` |
| `findOne` leak | viewer-aware everywhere, 404 for invisible |
| `RolesGuard` no-op / `menu:calendar` FE-only | `CalendarPolicy` + shared menu-access guard |
| No concurrency control | `version` + 409 |
| Pagination vs month view | required `from/to`, range cap, no pagination |
| Mass-update guard late | Phase 1, merged-state validation |
| Image upload undefined | upload endpoint + limits + purge |
| Time zones | `timestamptz`, `APP_TIMEZONE`, local-day bucketing |
| Followup `auto-failed` contradiction | removed (A10) |
| Followup `remarks` timing | required on completion only |
| Followup half-wired in Phase 1 | `FOLLOWUP_DISABLED` flag |
| Followup FK migration order | 0014 in Phase 7 |
| FE duplicates transition logic | `permissions` in API response |
| Tests only in Phase 5 | unit tests in Phase 1, integration in Phase 6 |
| No contract freeze | Phase 0 |

---
*This file (formerly `calendar-plan.md`) replaces v1 as the agent-assignment source.*
