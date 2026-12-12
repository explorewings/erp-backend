# Notifications Module — ExploreWings ERP

Status: **implemented for calendar (D10), shared for future modules**. This doc describes the notifications implementation as it stands; the calendar plan lives in `calendar-module.md`.

## Purpose
One shared in-app notification store and one header UI for every module. Modules write rows (calendar does, others will); the frontend reads and marks them read. No email/push — in-app only for now.

## Decisions
| # | Decision |
|---|---|
| N1 | Shared `notifications` table + shared backend module (`erpnestbackend/src/notifications`), not per-module tables. Replaces the calendar-only `calendar_notifications` planned in calendar v1. |
| N2 | Notifications are written **in the same DB transaction** as the change they describe (`notify(tx)`), so a rolled-back change never leaves a stray alert. |
| N3 | The **actor never gets notified** about their own action; duplicate recipients are de-duped; empty ids dropped (`NotificationsService.notify`). |
| N4 | Page size is **50, set only on the server** (`NotificationsService.PAGE_SIZE`); the frontend just asks for the next page. |
| N5 | The header bell **polls** the unread count every 30 s (plus on tab focus/visibility). Instant push is not built — see **Delivery** below for why, and what would change. |
| N6 | Opening a notification marks it read and follows its `link` (deep link). |
| N7 | Notifications are **not** gated by the menu-access system. They are a cross-cutting surface, so every signed-in user keeps the bell regardless of which menus they were granted. The controller uses `JwtGuard` only. |
| N8 | `kind` is free text — **no enum and no migration** is needed to add a new notification type. Kinds are grouped by prefix (`task_`, `meeting_`, `announcement_`) for icon/tone selection on the frontend. |

## Data model (`src/schema/notifications.ts`, migration `0013_create_notifications.sql`)
```
notifications(id serial pk,
  user_id    uuid not null → users.id ON DELETE CASCADE,   -- recipient
  actor_id   uuid null     → users.id ON DELETE SET NULL,  -- who caused it
  module     text not null,        -- 'calendar' today
  kind       text not null,        -- e.g. task_assigned, meeting_cancelled
  entity_type text null,           -- 'calendar_event'
  entity_id  text null,            -- event id as text
  title      text not null,
  body       text null,
  link       text null,            -- in-app path, e.g. /erp/calendar?event=12
  meta       jsonb null,
  read_at    timestamptz null,     -- null = unread
  created_at timestamptz not null default now())
```
Index: recipient + recency for the list query. Per-user scoping is enforced on every read (`where user_id = :me`) — there is no admin view of other people's notifications.

## Backend (`erpnestbackend/src/notifications/`)
- `notifications.service.ts` — `notify(input, tx?)` (dedupe, drop actor, insert), `activeUserIds()` (all `status='active'` users, for broadcasts), `list(userId, page)` (newest first, `PAGE_SIZE + 1` rows to compute `hasMore`, joins the actor's username, returns `{ page, hasMore, unread, items }`), `unreadCount(userId)`, `markRead(userId, ids?)` (given ids or everything unread; returns the new unread count).
- `notifications.controller.ts` — `@Controller('notifications')`, `JwtGuard` **only** (see N7 — deliberately no `MenuAccessGuard`), always scoped to `req.user.id`:
  - `GET /rest/v1/notifications?page=1`
  - `GET /rest/v1/notifications/unread-count` → `{ unread }`
  - `PATCH /rest/v1/notifications/read` body `{ ids?: number[] }` → `{ unread }`
- `dto/notifications.dto.ts` — query + mark-read validation.
- Registered in `src/app.module.ts`.

### Writing notifications (producer side)
`NotificationsService.notify()` is the only write path. Call it inside your module's transaction:
```ts
await this.notifications.notify({
  recipients: [assigneeId],        // actor is dropped automatically
  actorId: viewer.id,
  module: 'calendar',              // your module key
  kind: 'task_assigned',
  entityType: 'calendar_event',
  entityId: event.id,
  title: 'New task assigned',
  body: `${actor} assigned you ${event.title}.`,
  link: `/erp/calendar?event=${event.id}`,
}, tx);
```

## Delivery

**Polling, not push.** There are no websocket/SSE dependencies in either `package.json`.

| What | How often | Endpoint |
|---|---|---|
| Unread badge | every 30 s (`POLL_MS`), plus on `window focus` and `visibilitychange` → visible | `GET /notifications/unread-count` |
| Drawer list | on open only, then page-by-page via "Load more" | `GET /notifications?page=N` |

The interval is **not** paused while the tab is hidden; only an extra fetch is added when it becomes visible. Measured cost: one indexed count query per user per 30 s (50 users ≈ 144k requests/day), which is the largest recurring load in the module — larger than every sweeper pass combined.

If that ever matters, in ascending order of work:

1. **Pause the interval while `document.hidden`** and refetch on focus. No backend change; removes most idle traffic. The hook already listens to `visibilitychange`, so this is a few lines.
2. **SSE** (`GET /notifications/stream`, `@Sse()`): one held connection per tab replaces the 30 s loop. Requires disabling proxy buffering (`X-Accel-Buffering: no`), a heartbeat comment every ~25 s, and a non-header token (query param or cookie) because `EventSource` cannot set `Authorization`.
3. **Multi-instance** is the real complexity jump: the instance that wrote a row must reach the instance holding the user's connection, via Postgres `LISTEN/NOTIFY` or Redis pub/sub.

Do not adopt SSE before running more than one API instance or seeing unread-count traffic become a real share of request load — polling a single indexed count is genuinely cheap.

## Sweeper-produced notifications

Some kinds cannot be produced by a user action, because the thing being announced is **derived from the clock** (a task's `failed`, a meeting being `live`). `CalendarSweeper` (`src/calendar/calendar.sweeper.ts`) runs every 5 minutes and is the only system actor:

| Pass | Produces |
|---|---|
| `liftExpiredHolds` | nothing (log only) |
| `failOverdue` | `task_failed`, with `actorId: null` |
| `announceLiveMeetings` | `meeting_live`, with `actorId: null` |
| `announceEndedMeetings` | `meeting_ended`, with `actorId: null` |

Rules that keep repeated sweeps safe:

- **Advisory lock** (`pg_try_advisory_lock`) — only one instance sweeps at a time.
- **Idempotency** — a task stops matching once stored as `failed`; `meeting_live` and `meeting_ended` de-duplicate against existing notification rows for that `entity_id`. Without this a 1-hour meeting would notify 12 times.
- **Lookback floor** — `meeting_ended` ignores meetings that ended more than `ENDED_MAX_AGE_MS` (24 h) ago. This is a floor for a fresh install against an old database, **not** the delivery mechanism: a short window would silently drop the notice whenever the API was restarting at the meeting's end time (observed in practice).
- **Latency** — anything time-triggered is up to 5 minutes late, plus up to 30 s of polling. Fine for a nudge; not acceptable for a hard deadline lock (validate at write time instead).
- `CALENDAR_SWEEPER=off` disables the sweeper (useful in dev).

## Calendar triggers (`src/calendar/calendar.notifier.ts`)
`CalendarNotifier` wraps `notify` with calendar-specific recipients/messages; the service calls it on create/edit/step/sweep. Kinds so far:

| Kind | Recipients |
|---|---|
| `task_assigned` | the (new) assignee — on create, reassign |
| `task_<action>` (start, submit review, approve, reject, hold, lift hold, request/approve/decline cancel, request/approve/decline extension, …) | creator, assignee or both per `TASK_STEPS[action].audience` |
| `task_deadline_changed` | assignee |
| `task_failed` | creator + assignee (sweeper; no actor) |
| `meeting_scheduled` | open meeting → **all active users**; private → invitees |
| `meeting_invited` | newly added private-meeting members |
| `meeting_cancelled` | open → all active users; private → members + creator |
| `meeting_live` | fired **once** by the sweeper when `starts_at <= now < ends_at`; open → all active users, private → members + creator. De-duplicated against existing `meeting_live` rows for the event, because `live` is derived from the time window rather than stored. |
| `meeting_ended` | fired **once** by the sweeper when `ends_at` has passed; same audience as `meeting_live`. Delivery is governed by per-event de-duplication, not a short time window, so a restart at the end time does not lose the notice; `ENDED_MAX_AGE_MS` (24 h) is only a floor against ancient history. |
| `announcement_posted` | all active users |

All carry `link: /erp/calendar?event=<id>` so the drawer deep-opens the event.

## Frontend (`erpfrontend/src/notifications/`)
- `api.js` — thin fetch client for the three endpoints (Bearer token, shared error handling).
- `hooks/use-notifications.js` — one hook owns both the **unread count** (poll 30 s + focus/visibility refresh) and the **paged list** (`loadFirst`/`loadMore`, request-id guard against stale responses). Mounted once, in the bell.
- `components/notification-bell.jsx` — topbar bell with unread badge (99+ cap). Responsive: **left half of the topbar pill below `lg`** (shared with the hamburger menu, thin divider between them), **orange `#cc785c` circle from `lg` up** (left of the profile avatar). Toggles the drawer; single instance, so a single poller.
- `components/notification-drawer.jsx` — right-side portal drawer under the topbar:
  - Header: "Notifications" + unread pill, "Mark read" (when unread), close button; reload lives left of close via the shared drawer pattern.
  - List: newest first, icon per kind (task/meeting/announcement/failure tones), relative time, unread dot; cards styled like the calendar event cards (raised, `#d9d2c9` border, soft shadow, warm hover); 50 per page + "Load more".
  - Empty state ("You're all caught up") and error/try-again states.
  - Clicking an item: marks it read, then follows `item.link` (`release()` from the shared back-close hook so the navigation is not undone by the drawer's history marker).
  - Closes on **Escape, browser/phone back, X and scrim** via the shared `components/drawer-back.js` helpers (`registerDrawer`/`isTopDrawer`/`useCloseOnBack`), consistent with the calendar drawers.

## What's not built (explicitly)
- Instant delivery (websocket/SSE push) — polling only (N5, see **Delivery**).
- Polling back-off while the tab is hidden (the recommended first optimisation, not yet applied).
- "Mark read" (marks everything unread) exists, but no per-item delete, no notification preferences/mute, no email/push channels.
- Only the calendar module produces notifications; other modules can adopt `notify()` as-is. The store is already module-agnostic (`module`, `kind`, `link`), so a new producer needs only a `kind` string and a `link` — no schema change (N8).
