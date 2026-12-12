# CRM Module — Product Spec & Work Plan

_Last updated: 2026-12-12 · WI-4 deal history + remarks built · Infynix OS multi-tenant CRM comparison added (tenant-specific behavior excluded; Q19 opened for Access users handover) · deal transfer split into [`crm-deal-transfer.md`](crm-deal-transfer.md); Move N+1 fixed; board paged per stage (100) · WI-1 built (rule for new deals — round robin / single user / creator / manual — separate from bulk tools (share, give, unassign, revert); assignment source per deal; super roles excluded from ownership and access lists) · WI-1b built (pipeline assignment history + **History** tab) · Q15 decided → **WI-1c** (deal visibility by drawer access; ships with Settings → Permissions) · **WI-2/WI-3 implemented** (bulk + single-deal transfer, board Select actions, card-menu actions, and bulk deletion) · next: manual acceptance for WI-1 / WI-1b / WI-2 / WI-3, WI-4 · manual acceptance checks are still pending_

> **How to use this document.** Part 1 is the product contract (rules that must not change). Part 2 is the inventory of what already exists. Part 3 contains the **work items** — each one is self-contained: goal, decisions, exact file/endpoint changes, acceptance criteria, and definition of done. Pick a work item, hand it to an implementer, and they should need nothing else from this file.
>
> **Legend:** ✅ built **and** acceptance-verified (manual checks passed) · 🔶 built, automated checks passed, **manual acceptance still pending** · ⬜ not started. (In the **WI-4 event matrix** only, 🔶 means *partially wired today* — some of the listed writes already exist.)
>
> **Companion files:**
> - [`crm-deal-assignments.md`](crm-deal-assignments.md) — deal assignment (rule for new deals, bulk tools, eligibility, Access users, assignment history). References like **D1.x** point there.
> - [`crm-deal-transfer.md`](crm-deal-transfer.md) — deal transfer: **Move** and **Add to another pipeline** (WI-2 / WI-3), single and bulk flows, board Select actions, card-menu actions, and bulk deletion. References like **D2.x** point there.

**Cross-project comparison:** the multi-tenant Infynix OS CRM port was reviewed; transferable behavior and tenant-specific differences are recorded in Part 4. Its completion status does not change this project's implementation or acceptance status.

---

# Part 1 — Product contract

## 1.1 What CRM is

A **pipeline-based deal board**. The canonical client record lives in `clients`; CRM never duplicates client identity. A CRM entry is a **deal**: one client's participation in one pipeline.

```
clients (canonical identity)
   │
   └── crm_deals  (client_id, pipeline_id, stage_id, assigned_user_id)   ← the deal
            │
            └── crm_pipelines ── crm_pipeline_stages
                     │
                     └── crm_pipeline_users  (who can see + own deals here; never super roles)
```

## 1.2 Invariants (never break these)

| # | Invariant | Enforced by |
|---|---|---|
| I1 | A client has **at most one deal per pipeline** | `UNIQUE (pipeline_id, client_id)` on `crm_deals` |
| I2 | A client may have deals in **several** pipelines | no constraint |
| I3 | A deal's **stage always belongs to its pipeline** | composite FK `(pipeline_id, stage_id)` |
| I4 | A deal's **owner is always a member of its pipeline** | composite FK `(pipeline_id, assigned_user_id)` |
| I5 | Deleting a deal or pipeline **never deletes a client** | `ON DELETE CASCADE` only on `crm_deals.client_id` |
| I6 | Deleting a client **deletes its deals in every pipeline** | `ON DELETE CASCADE` on `crm_deals.client_id` |
| I7 | Deleting a pipeline deletes its stages, access rows and deals | `RESTRICT` FKs + explicit delete in one transaction |
| I8 | `created_by` is provenance, **not** the current owner | separate columns |
| I9 | A client record is never mutated to express CRM membership | membership = a row in `crm_deals` |
| I10 | The UI never fabricates client or deal records | deals are created only through the authorized API |

## 1.3 Access rules

| Area | Who | Notes |
|---|---|---|
| See pipelines | superadmin/superuser: all. Others: created-by-me or in `crm_pipeline_users` | `CrmService.getVisiblePipeline`; invisible pipeline → `404` (existence never leaks) |
| Deals (list/create/assign/move) | **today:** anyone who can see the pipeline. **From WI-1c:** super roles + assignment managers see every deal and can add under any rule; other admins/staff see only deals **assigned to them** and may add only under the Creator rule | same rule as viewing; see the amendment under this table |
| Deal owner eligibility | active user **and** CRM menu access **and** pipeline member (or the pipeline creator) **and not a super role** | `CrmAssignmentService.eligibleAssignees` (D1.8) |
| Rename/delete a pipeline | superadmin/superuser (any) · creator (own) · admin (only granted) · staff never | visible-not-manageable → `403` |
| Edit pipeline access (Access users → Edit → Save) | superadmin/superuser **for now** | super roles themselves are never listed; a Permissions-menu item will govern it later |
| Set the rule for new deals, bulk tools (share / give / unassign / revert), move/copy deals (single + bulk) — WI-1–WI-3 | superadmin/superuser **for now** | per-action grants for other roles come later from **Settings → Permissions** |
| Create a pipeline | any authenticated user **(open question)** | |
| Create a client | any signed-in user | editing/deleting clients stays superadmin/superuser |

> **Amendment — 2026-11-17 (Q15 → WI-1c).** This table records the contract **as enforced today**. WI-1c changes the *Deals* row when it ships (together with Settings → Permissions, after WI-2/WI-3): deal visibility and the right to add become functions of **assignment-drawer access**, not of pipeline membership. Until then every pipeline member sees every deal — **do not roll CRM out to staff before WI-1c lands.**

## 1.4 Deletion behavior

- **Pipeline delete** — impact preview first (`stageCount`, `dealCount`), then one transaction: lock pipeline → delete deals → delete pipeline (stages + access rows cascade). Clients survive.
- **Stage delete** — `400` if it is the pipeline's last stage; `409` if it still has deals.
- **Client delete** — cascade removes the client's deals everywhere. Pending feature: an impact preview (`POST /clients/crm-impact`) showing total deals and an **"Active in X pipelines"** badge (counts all pipelines the user cannot see, all stages). If the preview fails, block confirmation.
- **User delete** — unassigns their deals (`assigned_user_id` and `assignment_source` cleared); a pipeline whose single-user target they were switches to `manual`; `created_by` becomes `NULL`. Super roles cannot be deleted.
- A failed impact preview always blocks confirmation (never show an empty result).

## 1.5 UI rules that apply everywhere

- Desktop-only. At mobile widths, show a notice asking the user to switch to desktop view instead of rendering CRM controls.
- Confirmations reuse the shared `Alert` modal (`appcomponents/alert.jsx`); never `window.confirm`.
- Errors are inline (never `alert()`), and a failed mutation never silently disappears.
- Activity logging (client log + deal log, same transaction as the change) is **WI-4**, built after WI-1–WI-3. Until then new work items add no log actions; existing writes (`created`, `added_to_pipeline`) stay. The one exception is **WI-1b**'s pipeline-scoped assignment history (see WI-1b).

---

# Part 2 — What exists today (✅)

## 2.1 Database (`erpnestbackend/src/schema/crm.ts`)

**`crm_pipelines`** — `id`, `name` (not blank), `position`, `created_by` (FK users, set null), `deal_assignment_method` (`round_robin` | `single_user` | `creator` | `manual`, default `creator`), `deal_assignment_user_id` (FK users, set null — the single-user target); see WI-1, `round_robin_cursor` (int ≥ 0), timestamps.

**`crm_pipeline_stages`** — `id`, `pipeline_id` (cascade), `name` (not blank; unique per pipeline, case-sensitive at DB level, case-insensitive at API level), `position`, `UNIQUE (pipeline_id, id)` (supports the deal's composite FK), timestamps.

**`crm_pipeline_users`** — `(pipeline_id, user_id)` PK, both cascade. Grants access. The pipeline creator is inserted unless they are a super role; super roles are never members (they see everything).

**`crm_deals`** — `id`, `client_id` (FK clients, cascade), `pipeline_id` (FK pipelines, restrict), `stage_id`, `created_by` (FK users, set null), `assigned_user_id` (FK users, set null), `assignment_source` (how the current owner was assigned — D1.6), timestamps. Constraints: `UNIQUE (pipeline_id, client_id)`, composite FK to stages (restrict), composite FK `(pipeline_id, assigned_user_id)` → `crm_pipeline_users` (restrict).

**`clients`** (`schema/clients.ts`) — `id`, `name`, `email`, `phone_number`, `custom_fields` (jsonb), `import_id`, `source` (`manual`|`imported`), `created_by`, timestamps. **No `status` column** (needed later for payments).

**`client_activity_log`** — `id`, `client_id` (cascade), `actor_id`, `action`, `meta` (jsonb), `created_at`. `action` is **not** free text: the check constraint `client_activity_action_valid` (last set by `0015_crm_deal_creator.sql`) allows only `created` | `updated` | `added_to_pipeline`. Any new action (e.g. `assignment_changed`, `pipeline_changed`) needs a migration that replaces this constraint first, or the insert fails and rolls back the whole transaction.

**`crm_pipeline_activity`** (`schema/crm.ts`, migration `0026`, WI-1b) — `id`, `pipeline_id` (FK cascade), `actor_id` (FK users, set null), `actor_name` (snapshot, survives rename/delete), `action` (`rule_changed` | `rule_auto_changed` | `deals_assigned` | `deals_unassigned` | `access_changed`), `run_id` (uuid; groups the chunks of one bulk run), `meta` (jsonb, structured — never free text), `created_at`. Indexes: feed `(pipeline_id, created_at DESC, id DESC)`, partial run `(pipeline_id, run_id) WHERE run_id IS NOT NULL`, actor `(actor_id)`. Written in the **same transaction** as the change it records (WI-1b).

## 2.2 Backend endpoints

Base controller: `erpnestbackend/src/crm/`. Guarded by `JwtGuard`, `MenuAccessGuard('menu:crm')`, `RolesGuard`.

| Method | Path | Service | Notes |
|---|---|---|---|
| GET | `/crm/pipelines` | `CrmService` | visible pipelines with `stages`, `allowedUserIds`, `dealCount` |
| POST | `/crm/pipelines` | `CrmService` | `{ name, stages[], allowedUserIds? }` (templates exist only in the frontend wizard; there is no `template` field and the validation pipe strips unknown fields); trims, rejects blank name/no stages/duplicate stage names (any case)/unknown or inactive users (`400`); one transaction; unique violation → `409` |
| PATCH | `/crm/pipelines/:id` | `CrmService` | rename `{ name }` |
| DELETE | `/crm/pipelines/:id` | `CrmService` | deletes deals first, same transaction → `{ id, deletedDeals }` |
| GET | `/crm/pipelines/:id/delete-impact` | `CrmService` | `{ dealCount, stageCount }` |
| GET | `/crm/pipelines/:id/assignment` | `CrmAssignmentService` | rule, totals, counts per source, per-user owners (WI-1) |
| GET | `/crm/pipelines/:id/activity` | `CrmAssignmentService` | pipeline assignment history (WI-1b) — newest first, **paged by runs**, `?cursor=&limit=1–50&action=` (comma-separated), read-only, pipeline viewers; `404` when invisible |
| PATCH | `/crm/pipelines/:id/deal-assignment` | `CrmAssignmentService` | `{ method, userId? }` — the rule for **new** deals (`userId` for `single_user`); super roles only |
| POST | `/crm/pipelines/:id/assignments/distribute` | `CrmAssignmentService` | tool: `{ method, userId? }` assigns ≤ 100 unassigned deals; never touches the rule; super roles only |
| POST | `/crm/pipelines/:id/assignments/unassign` | `CrmAssignmentService` | tool: `{ source, userId? }` unassigns ≤ 100 deals of that source (optionally one owner); super roles only |
| GET | `/crm/pipelines/:id/users` | `CrmService` | members + user identity (`id`, `username`, `role`, `status`) |
| POST | `/crm/pipelines/:id/users/preview` | `CrmService` | `{ userIds }` (the full desired list) → `{ added, removed: [{ userId, username, dealCount }], dealsToUnassign, singleUserRemoved }` — super roles only |
| PUT | `/crm/pipelines/:id/users` | `CrmService` | `{ userIds, confirmUnassign }` — replaces the member list in one transaction; creator always kept; removed users' deals are unassigned (`409` without `confirmUnassign`); removing the single-user target switches the rule to `manual` — super roles only. The old single `POST` / `DELETE …/users/:userId` were removed on 2026-11-14 |
| POST | `/crm/pipelines/:id/stages` | `CrmService` | `{ name }`; appended last |
| PATCH | `/crm/pipelines/:id/stages/:stageId` | `CrmService` | rename |
| DELETE | `/crm/pipelines/:id/stages/:stageId` | `CrmService` | last stage `400`, stage with deals `409` |
| PUT | `/crm/pipelines/:id/stages/order` | `CrmService` | `{ stageIds }` — full list, else `409` |
| GET | `/crm/pipelines/:id/deals` | `CrmDealsService` | every deal newest first, with the card fields — **no longer used by the board** (2026-11-18); kept for compatibility |
| GET | `/crm/pipelines/:id/board` | `CrmDealsService` | Kanban board: the newest **100 deals per stage** + each stage's true `total`, `nextCursor` per stage; `?q=` searches client name / email / phone (ILIKE, `%`/`_` literal); 3 queries regardless of size |
| GET | `/crm/pipelines/:id/stages/:stageId/deals` | `CrmDealsService` | next 100 of one stage, `?cursor=&q=` — keyset on `(created_at, id)` with full timestamp precision; invalid cursor → `400` |
| GET | `/crm/pipelines/:id/deal-ids` | `CrmDealsService` | `?stageIds=1,2` (1–100) → `{ ids }` — every deal in those stages (Deal transfer, D2.11) |
| GET | `/crm/pipelines/:id/assignees` | `CrmDealsService` | eligible owners |
| GET | `/crm/users/eligible` | `CrmDealsService` | active non-super users with CRM menu access (create-pipeline wizard) |
| POST | `/crm/pipelines/:id/deals` | `CrmDealsService` | `{ client: {...} }` — client + deal in one transaction, first stage, auto-assigned |
| POST | `/crm/pipelines/:id/deals/existing/bulk` | `CrmDealsService` | `{ clientIds }` (1–100) → `{ addedCount, alreadyInPipelineCount, missingCount }` |
| POST | `/crm/deals/transfer` | `CrmDealsService` | bulk **move / copy** (1–100 deal ids, all from one source pipeline) → `{ mode, counts, skippedDuplicates, missingCount, unassignedCount, deals }`; super roles only (WI-2/WI-3) |
| POST | `/crm/deals/:dealId/transfer` | `CrmDealsService` | single **move / add**; assignment always follows the target pipeline's rule; super roles only (WI-2/WI-3) |
| POST | `/crm/deals/delete` | `CrmDealsService` | `{ pipelineId, dealIds }` (1–100) → `{ deletedCount, missingCount }`; deletes deals only within the visible pipeline, never clients |
| PATCH | `/crm/deals/:dealId` | `CrmDealsService` | `{ stageId }` — stage must belong to the pipeline (`400`) |
| DELETE | `/crm/deals/:dealId` | `CrmDealsService` | deletes only the deal; client survives → `{ id, deleted: true }` |
| PATCH | `/crm/deals/:dealId/assignment` | `CrmDealsService` | `{ assignedUserId: string \| null }` — non-null must be eligible (`400`) |

### Assignment logic

See [`crm-deal-assignments.md`](crm-deal-assignments.md) → *Engine behaviour*.

### Key backend files

| File | Role |
|---|---|
| `crm/crm.controller.ts` | pipeline + stage + access endpoints |
| `crm/crm.service.ts` | pipeline CRUD, stages, access rows, assignment method |
| `crm/crm-deals.controller.ts` | deal endpoints |
| `crm/crm-deals.service.ts` | deal list/create/bulk-add/move/assign/delete; calls the assignment engine |
| `crm/crm-access.ts` | `canViewPipeline`, `canManagePipeline`, `canManagePipelineUsers`, `isSuperRole` |
| `crm/crm-assignment.service.ts` / `crm-assignment.controller.ts` | the single assignment engine + overview / rule / distribute / unassign endpoints (WI-1) |
| `crm/crm-assignment.ts` | **dependency-free constants + types** — `CRM_DEAL_ASSIGNMENT_METHODS`, `CRM_DISTRIBUTABLE_METHODS`, `CRM_DISTRIBUTE_CHUNK_SIZE` (imported by `schema/crm.ts`; it must never import services, to avoid a schema↔service import cycle) |
| `crm/pipeline-activity.ts` | WI-1b writer — `logPipelineActivity(tx, entry)` / `logPipelineActivities(tx, entries[])` (one insert); pure `tx` functions so `settings` can import them |
| `crm/dto/*.ts` | one DTO per endpoint (`create-deal`, `add-existing-deals`, `move-deal`, `assign-deal`, `update-deal-assignment`, `distribute-deals`, `unassign-by-source`, `save-pipeline-users`, …) |
| `crm/db-errors.ts` | `isUniqueViolation` |
| `clients/clients.service.ts` | `normalizeClientInput`, `logClientActivity`, `logClientActivities` (batch) |

## 2.3 Frontend (`erpfrontend/src/crm/`)

| File | Role |
|---|---|
| `pages/crm.jsx` | route page; **Pipeline** and **Actions** tabs; owns the pipeline list; persists active tab + selected pipeline per user in `localStorage` (`ew:crm:<userId>:tab`, `ew:crm:<userId>:pipeline`) |
| `hooks/use-crm-pipelines.js` | single source of truth for pipelines: load/error/retry + `addPipeline`, `updatePipeline`, `removePipeline` |
| `hooks/use-crm-deals.js` | deals of the selected pipeline, **paged per stage** (2026-11-18): loads the board (100 per stage + totals), `loadMore(stageId)`, server-side search (debounced 300 ms), per-stage totals kept in step with `addDeal` / `updateDeal` / `moveDeal` (optimistic, silent) / `removeDeal` |
| `components/kanban-board.jsx` | stage columns (whole column = drop target), header count = the stage's **true total**, next 100 auto-load when a column is scrolled near its bottom (IntersectionObserver; Load more / Retry fallback), drag overlay, keyboard navigation, SR announcements |
| `components/crm-card.jsx` | `CrmCard` + `DealCardOverlay`; card settings button → **Delete**, **Move to pipeline**, and **Add to another pipeline** |
| `components/deal-details-drawer.jsx` | right drawer: client identity + deal details, inline client edit, owner picker, deal-only delete |
| `components/deal-transfer-drawer.jsx` | **Deal transfer** drawer (Actions tab and card/Select actions) — see [`crm-deal-transfer.md`](crm-deal-transfer.md) (WI-2/WI-3) |
| `components/assign-users-drawer.jsx` | tabs in the header: **Access users** (members; Edit stages adds/removals → Save with an unassign popup when removed users own deals) + **Deal assign** (`deal-assign-panel.jsx` — WI-1) + **History** (`pipeline-history-panel.jsx` — WI-1b). Close is blocked while an action runs. |
| `components/pipeline-history-panel.jsx` | WI-1b **History** tab: funnel filter (All activity / Rule changes / Assigned / Unassigned / Access changes), one line per action or grouped run, expandable per-user split and added/removed lists, "Load more"; reloads after every drawer action |
| `components/user-select.jsx` | system-style user dropdown with debounced server search (`GET /settings/users?search=&limit=20`); options `hideSuperRoles`, `users` (fixed list), `collapsible` |
| `components/pipeline-select.jsx` | pipeline dropdown (truncated names, stage counts, keyboard nav) |
| `components/manage-pipeline-drawer.jsx` / `pipeline-list.jsx` / `create-pipeline-wizard.jsx` | pipeline management (rename/delete, 3-step create wizard); `manage-pipeline-modal.jsx` is now **only a deprecated re-export shim** of the drawer, with no remaining imports — safe to delete |
| `components/manage-stage-drawer.jsx` | stage rename/reorder/add/delete |
| `components/add-deal.jsx` | Add deal modal (new client → first stage) |
| `components/crm-search-modal.jsx`, `sliding-tabs.jsx`, `pipeline-tag.jsx`, `inline-error.jsx`, `board-scroll.js`, `utils.js` | shared UI pieces |
| `api.js` | every CRM API call (`fetchCrm*`, `createCrm*`, `moveCrmDeal`, `assignCrmDeal`, `deleteCrmDeal`, …) |

Shared with Clients: `erpfrontend/src/clients/client-form.js`, `components/client-form-fields.jsx`, `components/client-form-modal.jsx`.

## 2.4 Migrations

`erpnestbackend/src/db/migrations` — 28 files, numbered `0001`–`0027` with `0010` used twice (`0019`–`0021` belong to the Reports module; `0022`–`0025` are WI-1; `0026` is WI-1b; `0027` is WI-4). **Last used is `0027`; take the next free number from the directory.** `0010` is used twice (`0010_calendar_followup_columns.sql`, `0010_drop_redundant_crm_indexes.sql`); the runner sorts by full filename and records each, so both run — **never reuse a number prefix**.

CRM-relevant: `0007_create_crm_tables.sql`, `0008_create_crm_pipeline_users.sql`, `0010_drop_redundant_crm_indexes.sql`, `0014_client_history.sql` (client provenance + `client_activity_log`), `0015_crm_deal_creator.sql` (`created_by` + `added_to_pipeline` action), `0018_crm_deal_assignments.sql` (owners, strategies/cursor, creator backfill, composite owner FK), `0022`–`0025` (WI-1: rules, single user, assignment source, super roles excluded), `0026_crm_pipeline_activity.sql` (WI-1b: pipeline assignment history).

Apply with `npm run db:migrate` in `erpnestbackend`. The runner only moves forward — fix a migration by adding a new one, never by editing an applied one. `schema/crm.ts` uses the same constraint names as the database.

## 2.5 Known issues

- `allowedUserIds` for every visible pipeline is returned to non-admins — decide whether they need it.
- `GET /settings/users` is superadmin/superuser only; `user-select.jsx` uses it for server-side search (super-role editors only today).
- Pipeline names are not unique → two pipelines named "Sales" look identical in the selector.
- Deal search is client-side only (`GET /crm/pipelines/:id/deals/search?q=` does not exist yet).
- The **Select** (bulk actions) toolbar is not wired.
- Stage drawer does not show per-stage deal counts.
- **Permission gaps (server-side, and not hidden in the UI either):** any pipeline member, staff included, can create, rename, reorder and delete **stages** (`crm.service.ts` `createStage`/`renameStage`/`deleteStage`/`reorderStages` call only `getVisiblePipeline`), and **delete or reassign any deal**, including deals owned by someone else (`crm-deals.service.ts` `removeDeal`/`assignDeal`). See Q4. **Deferred:** these stay as they are until Settings → Permissions; new actions (WI-1–WI-3) are super-roles only. See the single **release gate for staff** in Part 3.
- **Access-list rules are inconsistent:** any CRM user can create a pipeline and grant access to others through `allowedUserIds`, but afterwards only super roles can edit members. Save does not check the target's `menu:crm` grant, so a member may be unable to open CRM and never appears as an eligible owner.
- **Deactivated users keep their deals and membership**; rules skip them, but their existing deals stay with someone who cannot log in (only round-robin / single-user deals can be cleared per user from Deal assign). Decide: show all their deals for cleanup, or unassign on deactivation.
- **Deal visibility:** every pipeline member sees every deal in the pipeline, whoever owns it — but only the owner and assignment managers can open its History or add remarks (D4.9). **Decided 2026-11-17 (Q15):** staff will see only the deals assigned to them — see **WI-1c** (ships with Settings → Permissions, after WI-2/WI-3).
- ~~**Existing deal mutations are not audited.**~~ Fixed by WI-4 (2026-12-12): stage moves, owner changes, pipeline moves, removals and pipeline deletion are all logged. Changes made before that were never recorded.
- `fetchCrmUsers` in `crm/api.js` is unused.
- No notification is sent when a deal is assigned, although the shared notifications module exists (Calendar and Reports use it).

---

# Part 3 — Work items

> **Agreed roadmap (execution order):**
>
> | # | Work item | Status |
> |---|---|---|
> | — | Single-deal assignment from the deal details drawer | ✅ built (stopping point) |
> | WI-1 | **Deal assignment**: rule for new deals (round robin · single user · creator · manual) + bulk tools (share · give · unassign · revert) | 🔶 built — automated checks passed, manual acceptance pending |
> | WI-1b | **Pipeline assignment history** — a log of every Assign users drawer action (rule changes, share/give/unassign/revert runs, access changes) + a **History** tab | 🔶 **built** (2026-11-16) — automated checks passed, manual acceptance pending; sequencing (Q17): before WI-2 |
> | WI-1c | **Deal visibility by drawer access** — super roles and assignment managers see every deal and can always add; everyone else sees only their assigned deals and can add only under the Creator rule (Q15) | ⬜ **TODO** — decided 2026-11-17; built **with Settings → Permissions, after WI-2/WI-3** (until then every CRM user sees every deal — do not roll out to staff before it ships) |
> | WI-2 | **Move deals** to another pipeline, single and bulk (the source loses the deal) + the board's **Select** actions | 🔶 implemented — bulk and single flows, Select mode, and card-menu action; manual acceptance pending · spec: [`crm-deal-transfer.md`](crm-deal-transfer.md) |
> | WI-3 | **Add leads**: add deals to another pipeline, single and bulk (the source keeps the deal) | 🔶 implemented — bulk and single flows, Select mode, and card-menu action; manual acceptance pending · spec: [`crm-deal-transfer.md`](crm-deal-transfer.md) |
> | WI-4 | **Deal history + remarks**: one client log, shown per client and per deal | 🔶 **built** (2026-12-12) — automated checks passed, manual acceptance pending |
> | WI-5 | Payment actions | ⬜ later phase |
>
> WI-2/WI-3 depend on WI-1 (single and bulk transfers use the target pipeline's rule, and every transferred deal records its `assignment_source` when assigned). **Logging is deferred to WI-4**: the full list of events to capture is settled only after assignment, bulk move and bulk add exist. Until then WI-1–WI-3 add **no new log actions and no log tables**; existing writes (`created`, `added_to_pipeline`) keep working unchanged. The sole exception is **WI-1b**'s pipeline-scoped `crm_pipeline_activity`.
>
> **Permissions for every new action (WI-1–WI-3): super roles only** (`isSuperRole`, superadmin/superuser) for now. Per-action permissions for other roles will be granted later from **Settings → Permissions**; do not design role rules beyond that check yet.
>
> **Single release gate for staff (referenced from §1.3, §2.5 and WI-1c — stated once here):** CRM must **not** be enabled for admins/staff until **Settings → Permissions** (per-action grants) **and WI-1c** (deal visibility) have shipped. Until then the permission gaps in §2.5 are open and every new action is super-roles-only.

---

## WI-1 — Deal assignment 🔶 built (2026-11-15) · automated checks passed, manual acceptance pending

Moved to **[`crm-deal-assignments.md`](crm-deal-assignments.md)** — decisions D1.1–D1.13, schema, endpoints, UI, acceptance criteria and definition of done. In short: the pipeline's **rule** decides who gets **new** deals; separate **bulk tools** assign / unassign / revert **existing** deals; every deal records its `assignment_source`; super roles never own deals or sit in access lists.

---

## WI-1b — Pipeline assignment history 🔶 built (2026-11-16) · automated checks passed, manual acceptance pending

**Why.** Nothing done in the Assign users drawer is recorded today. `crm_deals.assignment_source` says how a deal's *current* owner was assigned, but not **who** did it, **when**, or what it replaced. WI-4 plans a client log and a deal log; a **pipeline-level** history of drawer actions is a separate thing — one *Share* run touches hundreds of deals and must read as **one** entry, not hundreds.

**Timing — decided (Q17): built before WI-2** (2026-11-16).

**As built — differences from the spec below**
- `action` filter accepts a comma-separated list (`?action=rule_changed,rule_auto_changed`); unknown values → `400`. The UI's **Rule changes** filter uses both rule actions.
- Each `deals_assigned` / `deals_unassigned` chunk stores `remaining` in `meta`; a run whose last chunk has `remaining > 0` renders "(stopped after N)".
- Response items also carry `chunkCount` and `startedAt` (first chunk). Grouped items sum `count` and merge `perUser`.
- Extra index `crm_pipeline_activity_actor_idx (actor_id)` so `ON DELETE SET NULL` on user delete does not scan the table.
- Settings → delete user now takes the acting admin from the request and records them as the actor.
- History tab filter is a **funnel dropdown** at the right end of the "Assignment history" header (All activity · Rule changes · Assigned · Unassigned · Access changes); per-user split / added-removed lists expand per entry.
- Files: `src/crm/pipeline-activity.ts`, `src/crm/dto/list-pipeline-activity.dto.ts`, `erpfrontend/src/crm/components/pipeline-history-panel.jsx` (new); changes in `crm-assignment.service.ts`, `crm-assignment.controller.ts`, `crm.service.ts`, `settings.controller.ts`, `schema/crm.ts`, both tool DTOs, `api.js`, `deal-assign-panel.jsx`, `assign-users-drawer.jsx`.
- Automated checks: backend type-check, frontend lint + build, migration applied; API probe — empty feed, filter, invalid filter/cursor `400`, invisible pipeline `404`, a 3-chunk run returned as one item (counts summed, per-user merged), page size 1 walks 4 groups without splitting the run (probe rows deleted afterwards). The acceptance list below is still **unchecked** — that is what keeps this item 🔶.

### Schema
```sql
-- migration 0026_crm_pipeline_activity.sql
crm_pipeline_activity
  id          serial PK
  pipeline_id int  FK crm_pipelines ON DELETE CASCADE
  actor_id    uuid FK users ON DELETE SET NULL      -- who did it
  actor_name  text                                  -- snapshot; survives rename/delete
  action      text CHECK (action IN (...the five actions in Events below))
  run_id      uuid NULL                             -- groups the chunks of one bulk run
  meta        jsonb NOT NULL DEFAULT '{}'           -- structured, never free text
  created_at  timestamptz NOT NULL DEFAULT now()
  INDEX crm_pipeline_activity_feed_idx (pipeline_id, created_at DESC, id DESC)
  INDEX crm_pipeline_activity_run_idx  (pipeline_id, run_id) WHERE run_id IS NOT NULL
```
Written in the **same transaction** as the change it records (a failed write rolls the change back). `actor_name` is snapshotted at write time (as in WI-4 D4.3) so deleted or renamed users still render.

### Events
Five actions; the method lives in `meta`, so Share / Give / Revert do not need separate action names.

| `action` | Trigger | `meta` |
|---|---|---|
| `rule_changed` | radio → *Use for new deals* (`PATCH /deal-assignment`) | `{ fromMethod, toMethod, fromUserId?, toUserId?, fromUsername?, toUsername? }` |
| `rule_auto_changed` | the single-user target's account is **deleted** (Settings → Users) | `{ fromMethod: 'single_user', toMethod: 'manual', userId, username, reason: 'user_deleted', dealsUnassigned }` |
| `deals_assigned` | *Share N deals* (round robin) or *Give N deals to X* (`distribute`) | `{ method, count, perUser: [{ userId, username, count }] }` |
| `deals_unassigned` | per-user **Unassign** (`unassign` with `userId`) or **Revert** (`unassign` without) | `{ source, userId?, username?, count, perUser?: [{ userId, username, count }] }` |
| `access_changed` | Access users → **Save** (`PUT /users`) | `{ added: [{ userId, username }], removed: [{ userId, username, dealCount }], dealsUnassigned, ruleChangedTo? }` |

- A no-op rule save writes nothing (`updateRule` returns early).
- One Save writes **one** `access_changed` row; if removing the single-user target flips the rule, `ruleChangedTo: 'manual'` is in that row's `meta` — **not** a `rule_auto_changed` row.
- User delete writes **one row per pipeline where it unassigned deals or reset the rule**, batch-inserted in the delete transaction: `rule_auto_changed` (with `dealsUnassigned`) where the user was the single-user target, otherwise `deals_unassigned` `{ source: null, userId, username, count, reason: 'user_deleted' }` (`source: null` = not one method; `meta` is internal jsonb, so no DTO applies — `reason` carries the meaning). No pipeline loses an unassign silently.

### Chunked runs
The drawer generates one `runId` (`crypto.randomUUID()`) per run and sends it with every ≤100-deal call (`distribute`, `unassign`; validated `@IsUUID()`); each chunk writes **one** row with that `run_id`. Grouping sums the chunks → *"superadmin shared 500 deals · 125 each · 15 Nov 05:40"*. A run that stops early shows its partial total. Group by `(pipeline_id, run_id)`; a null `run_id` is its own entry and is never merged with other single actions.

### Backend changes
| File | Change |
|---|---|
| `src/db/migrations/0026_crm_pipeline_activity.sql` | the table and indexes above |
| `src/crm/pipeline-activity.ts` (new) | `logPipelineActivity(tx, entry)` + `logPipelineActivities(tx, entries[])` (one insert); pure `tx` functions so `settings` can import them |
| `src/crm/dto/distribute-deals.dto.ts`, `unassign-by-source.dto.ts` | optional `runId` (`@IsUUID()`) |
| `src/crm/crm-assignment.service.ts` | write the log inside each existing transaction: `updateRule`, `distributeUnassigned` (aggregate `assignments` → `perUser`), `unassignBySource` (also select `assignedUserId` → `perUser`) |
| `src/crm/crm.service.ts` | `savePipelineUsers` writes `access_changed` (added/removed with usernames + counts, `ruleChangedTo`) |
| `src/crm/crm-assignment.controller.ts` | pass `runId`; add `GET /crm/pipelines/:id/activity` |
| `src/settings/settings.controller.ts` | `deleteUser` writes one row per affected pipeline in the delete transaction: `rule_auto_changed` where it reset the rule, `deals_unassigned` (`reason: 'user_deleted'`) elsewhere |

### Endpoint
`GET /crm/pipelines/:id/activity?cursor=&limit=&action=` (limit 1–50, default 50) → pipeline viewers, newest first, read-only, `404` when the pipeline is invisible.

```
{ items: [{ id, runId, action, meta, actor: { id, username } | null, createdAt }],
  nextCursor, hasMore }
```

Page by **runs**, not rows: select a page of groups (`GROUP BY COALESCE(run_id::text, 'single:' || id::text)` — both casts are required: `COALESCE` has no common type for `uuid` and `text`, and `text || integer` has no operator; `ORDER BY max(created_at) DESC, max(id) DESC`), then fetch those groups' rows and sum in the app — a run is never split across pages. `cursor` is the last group's `(max(created_at), max(id))`, sent as opaque **base64 JSON** `{"t": "<ISO timestamp>", "id": <int>}`; an invalid cursor → `400`. `action` filters before grouping.

### Frontend
- Third tab in the Assign users drawer header: **Access users · Deal assign · History**.
- Newest first; one line per action/run with actor, time and a plain-language summary; filter by action; "Load more".
- After any drawer action, the History tab refreshes.
- **`components/deal-assign-panel.jsx`** — generate one `runId` (`crypto.randomUUID()`) at the start of each run in `handleBulk` (Share / Give) and `confirmUnassign` (per-user Unassign / Revert), and pass the same id to every chunk call of that run.
- **`api.js`** — `distributeCrmUnassignedDeals(token, pipelineId, method, userId, runId)` and `unassignCrmDealsBySource(token, pipelineId, source, userId, runId)` add `runId` to the request body.
- New `api.js` call `fetchCrmPipelineActivity(token, pipelineId, { cursor, action })`.

**Summary strings** (one formatter, shared by the History tab and any later notifications; bold = values from `meta` / actor):

| `action` | Summary |
|---|---|
| `rule_changed` | "**superadmin** changed new deals from **Round robin** to **Single user (staff1)**" |
| `rule_auto_changed` | "Single-user target **staff1** deleted · rule reset to **Manual** · **45 deals** unassigned" |
| `deals_assigned` (round robin) | "**superadmin** shared **500 deals** · 125 each" (per-user split on expand) |
| `deals_assigned` (single user) | "**superadmin** gave **120 deals** to **staff1**" |
| `deals_unassigned` (one user) | "**superadmin** unassigned **167 round-robin deals** from **sales1**" |
| `deals_unassigned` (revert) | "**superadmin** reverted round robin · **500 deals** unassigned" |
| `deals_unassigned` (user deleted) | "User **sales1** deleted · **30 deals** unassigned" |
| `access_changed` | "**superadmin** updated Access users: added **staff2**, removed **sales1** · **120 deals** unassigned" (+ "· rule reset to Manual" when `ruleChangedTo`) |

A partial run appends "(stopped after N)".

### Scope
- Drawer actions only. Auto-assignment on Add deal / bulk add, and deal transfer (WI-2/WI-3), stay in the WI-4 client/deal logs (optionally add pipeline-level `deals_moved_out` / `deals_copied_in` later).
- The deal drawer's single-deal assign (`PATCH /deals/:id/assignment`) writes to the WI-4 deal log only.
- There is **no one-step bulk reassign**: Share / Give only touch unassigned deals, so moving existing deals from one user to another is an Unassign followed by a Share / Give, and the history shows **two** entries (`deals_unassigned`, then `deals_assigned`). A dedicated reassign tool is Q18.

### Acceptance criteria
- [ ] Every event above writes exactly one entry (or one grouped run) with the actor and time.
- [ ] A 500-deal share shows as one entry with the per-user split (5 rows, one group) — requires the panel to send one `runId` per run.
- [ ] Each action renders with its summary string from the table above, including the old method in `rule_changed`.
- [ ] An interrupted chunked run shows its partial total; null-run single actions render separately.
- [ ] Pagination never splits a run.
- [ ] A single_user target change (A → B) logs `fromUserId` / `toUserId`.
- [ ] A failed log write rolls back the change; a failed change writes no entry.
- [ ] User delete writes one entry per pipeline where it unassigned deals or reset the rule, with the unassign count.
- [ ] History is visible to pipeline viewers, read-only; deleting the pipeline deletes its history.
- [ ] A deleted actor still renders (snapshotted `actor_name`).

### Open points
- Retention (keep forever vs prune) — default: keep.

---

## WI-1c — Deal visibility by drawer access (Q15) ⬜ TODO (decided 2026-11-17)

**Timing.** Built together with Settings → Permissions, after WI-2 / WI-3 (move + copy are super roles only, D2.8, so they do not depend on it). Until it ships, admins and staff still see every deal in their pipelines, can add under any rule and can change owners in the deal drawer — keep the CRM to super-role testing until then (the release gate in Part 3).

**Goal.** One capability — **assignment manager** (access to the Assign users drawer) — decides what a user gets on the Kanban board. Pipeline access (Access users) still decides which pipelines a user can open; this decides which **deals** they see inside one and whether they can add.

| Who | Board shows | Add deal (board + Clients → pipeline) | Assign users drawer · change a deal's owner |
|---|---|---|---|
| Superadmin / superuser | every deal, with owners (incl. unassigned) | always, under any rule | ✅ |
| Admin / staff **with** drawer access | every deal, with owners (incl. unassigned) | always, under any rule | ✅ |
| Admin / staff **without** drawer access | only deals **assigned to them** | only when the pipeline rule is **Creator** (the deal is assigned to them) | ❌ (owner read-only) |

### Decisions
- D1c.1 — `canManageAssignment(user)` is the single check for the drawer, owner changes, full board visibility and adding under any rule. **Today** = `isSuperRole(user.role)`. **Later** (Settings → Permissions) = super role **or** an explicit grant (e.g. access code `crm:assignment`), which the business will give to admins only. Every call site uses the helper, so adding the grant changes one function. _Grant scope (global vs per pipeline) is decided with Settings → Permissions; default global._
- D1c.2 — Visibility is enforced **server-side**: for non-managers the deal list is filtered to `assigned_user_id = me`; unassigned deals are hidden from them.
- D1c.3 — Single-deal endpoints (details, stage move, remove, assignment) return **`404`** for a deal a non-manager cannot see — a hidden deal looks the same as a missing one.
- D1c.4 — Changing a deal's owner (`PATCH /deals/:id/assignment`) requires `canManageAssignment` (`403` otherwise); non-managers see the owner read-only. The Assign users drawer uses the same check (replacing `@Roles('superadmin','superuser')` on the tool endpoints).
- D1c.5 — **Adding deals.** Managers: any rule. Non-managers: only when the pipeline's rule is `creator`, so the deal is assigned to them and stays on their board. Enforced on the server for **every** add path (Add deal on the board, bulk add, Clients → pipeline): otherwise `403` "Adding deals is off — this pipeline doesn't assign new deals to their creator." (the rule can change while the board is open). In the UI the **+ / Add deal** button is shown disabled with that text as a tooltip.
- D1c.6 — A non-manager adding a client that already has a deal in the pipeline gets the duplicate error **without** the hidden deal being revealed or opened ("This client is already in this pipeline.").
- D1c.7 — Managers who are admins/staff remain **eligible owners** (only super roles are excluded); seeing every deal does not change that.

### Backend changes
| File | Change |
|---|---|
| `src/crm/crm-access.ts` | `canManageAssignment(user)` (today `isSuperRole`); `dealVisibilityFilter(user)` → `undefined` for managers, `eq(crmDeals.assignedUserId, user.id)` otherwise |
| `src/crm/crm-deals.service.ts` | `listDeals` applies the filter; shared `getVisibleDeal(dealId, user)` (pipeline visible **and** deal visible, else `404`) for move / assign / remove / details; `assignDeal` requires `canManageAssignment`; `createDealWithClient` / `addExistingClients` reject non-managers unless the locked pipeline's rule is `creator`; duplicate message per D1c.6 |
| `src/crm/crm-assignment.controller.ts` | tool endpoints (`PATCH deal-assignment`, `distribute`, `unassign`) check `canManageAssignment` instead of `@Roles` |
| `src/crm/crm.service.ts` | Access users preview/save keep their current super-role check until Settings → Permissions decides whether managers may edit access too |
| any deal search / Clients → pipeline lookup | same filter, so nothing hidden surfaces |
| pipeline list response | add `canManageAssignment` and `canAddDeals` (from the rule) per pipeline so the UI does not re-derive them |

### Frontend
- Board: no filtering logic — the API returns only visible deals; stage counts come from that list. Non-manager empty state: "No deals are assigned to you in this pipeline."
- **+ / Add deal**: enabled when `canAddDeals`; otherwise disabled with the tooltip from D1c.5. Same for the Clients page "add to pipeline" action.
- Assign users drawer entry point shown only when `canManageAssignment`.
- Deal drawer: owner field read-only unless `canManageAssignment`.

### Acceptance criteria
- [ ] Superadmin sees every deal (incl. unassigned) and can add under any rule.
- [ ] admin1 / staff1 (no drawer access) see only deals assigned to them; counts match; unassigned deals hidden.
- [ ] Under Creator, admin1 / staff1 can add; the new deal is theirs and stays on their board. Under any other rule the Add button is disabled with the tooltip, and the API returns `403` for every add path.
- [ ] Opening / moving / assigning / removing someone else's deal by id as a non-manager → `404`; changing an owner → `403`.
- [ ] Adding an existing client as a non-manager → duplicate error without exposing the hidden deal.
- [ ] Search and Clients → pipeline lookups show nothing a non-manager cannot see.
- [ ] Switching `canManageAssignment` to the Settings grant later changes only the helper.

### Definition of done

Backend build passes · frontend build + lint pass · every acceptance item above verified manually with **three real accounts** (super role · admin with the grant · staff without it) · each hidden-deal path returns `404` and each owner change `403` when probed **directly against the API**, not only through the UI · `dealVisibilityFilter` is applied on every deal-reading endpoint (list, by id, search, Clients → pipeline lookup) · flipping the grant still touches only `canManageAssignment`.

---

## WI-2 — Move deals · WI-3 — Add to another pipeline 🔶 implemented · manual acceptance pending

Moved to **[`crm-deal-transfer.md`](crm-deal-transfer.md)** — names (Move / Add to another pipeline), decisions D2.1–D2.13, the bulk and single-deal flows, board Select actions, card menu, bulk deletion, acceptance criteria and definition of done. In short: selection can include **every deal in a stage**, not just loaded cards; single and bulk transfers both use the target pipeline's assignment rule; existing target clients are skipped in bulk and reported.

---

## WI-4 — Deal history + remarks 🔶 built (2026-12-12) · automated checks passed, manual acceptance pending

**Goal.** Every deal carries its own history and remarks, and the client's History shows everything that happened in every pipeline, including deals that were deleted.

**One log, two views.** `client_activity_log` is the source of truth. Each CRM row also has the `deal_id` it belongs to:

| View | Rows |
|---|---|
| Client drawer → **History** | every row of the client, each one naming its deal number and pipeline |
| Deal drawer → **History** (+ remark box) | the rows with that `deal_id` |

### Decisions
- D4.1 — One table, not two. _(Supersedes the draft's separate `crm_deal_activity`.)_ `deal_id` has **no foreign key**, so rows outlive the deal.
- D4.2 — Every change writes its entry **in the same transaction**; bulk work is one `INSERT`.
- D4.3 — Rows are structured: `action` + `meta` with ids **and** names as they were at the time, plus `actor_name`, so renamed or deleted pipelines, stages and users still read correctly.
- D4.4 — **Move** keeps the deal id, so the history travels with it and gains a `pipeline_changed` entry. **Add to another pipeline** creates a new deal whose first entry says which pipeline and deal it came from; the source deal gets no entry.
- D4.5 — **Deleting** a deal (or its pipeline) writes `removed_from_pipeline`. The deal's whole trail stays in the client's History. Deleting the **client** deletes its history.
- D4.6 — Client detail edits belong to the client only; they are not in a deal's History.
- D4.7 — Remarks are permanent: no edit or delete. 1–2000 characters, newest on top. Added by whoever may see the deal's History (D4.9).
- D4.8 — Moving to the same stage, or assigning the same owner, writes nothing.
- D4.9 — **Who sees history (decided 2026-12-12).** Clients access → every client and their full History, even for pipelines the user cannot open. Pipeline access → the History (and remark box) of deals **assigned to them** only, else `403`; assignment managers (`canManageAssignment`, super roles today) see every deal's.
- D4.10 — Existing deals start with one `added_to_pipeline` entry (linked or created by migration `0027`); earlier stage moves and owner changes were never recorded. (Q14)

### Entries
| Action | Written by |
|---|---|
| `added_to_pipeline` | Add deal, add existing clients, Add to another pipeline (`fromPipelineName`, `fromDealId`) |
| `stage_changed` | stage move |
| `assignment_changed` | deal drawer, bulk assign / unassign, access removed (`reason: access_removed`), user deleted (`user_deleted`) |
| `pipeline_changed` | Move to pipeline (single + bulk) |
| `removed_from_pipeline` | delete deal (single + bulk, `deal_deleted`), delete pipeline (`pipeline_deleted`) |
| `remark_added` | remark box (`meta.text`) |

### Code
- Migration `0027_deal_history.sql`; `src/clients/client-activity.ts` (the only writer); `ClientsService.history` / `dealHistory`.
- `GET /crm/deals/:dealId/history?page=` (20 per page, same shape as `GET /clients/:id/history`) and `POST /crm/deals/:dealId/remarks` `{ text }` → refreshed first page. Both `404` when the deal's pipeline is not visible, `403` when the deal is not the caller's (D4.9).
- Frontend: `clients/components/activity-thread.jsx` (shared timeline), `crm/components/deal-history.jsx` (remark box + timeline), Details / History tabs in `deal-details-drawer.jsx`.

### Acceptance criteria
- [ ] A deal's History lists add → stage moves → remarks → owner changes, newest first.
- [ ] A moved deal shows its old entries plus "Moved pipeline"; a deal added to another pipeline starts with one entry naming the source.
- [ ] After deleting a deal, the client's History still shows all its entries and "Deleted deal".
- [ ] Bulk assign, move and delete write one entry per deal.

---

## WI-5 — Payment actions ⬜ (later phase — reference only)

Not in the current sprint. The design below mirrors the reference implementation (see Part 4).

- `payments` table: `id`, `deal_id` (FK `crm_deals`, set null), `client_id` (FK clients, cascade), `amount`, `payment_for` (title), `payment_method` (`UPI|Bank Transfer|Cash|Card|Net Banking|Any`), `invoice` (text number), `remarks`, `recorded_by`, timestamps.
- `payment_schedules` table: one **active recurring rule per pipeline** (partial unique index on `pipeline_id` where `status = 'active'`): `pipeline_id`, optional `client_id`, `amount`, `payment_for`, `payment_method`, `cycle_period_days`, `cycle_count`, `completed_cycles`, `start_date`, `due_date`, `next_due_date`, `status` (`active|paused|completed|cancelled`), `remarks`.
- `clients.status` column (`lead|payment_pending|paid|due|prospect|customer|inactive`) driven by the rule engine; the badge shows on the card and in the client drawer.
- UI: a **Payment actions** card on the Actions tab (rule editor) + a **Payments** tab inside the deal drawer (record a payment, ledger, cycle progress).
- No payment gateway/webhook — payments are recorded manually, exactly like the reference implementation.

---

# Part 4 — Reference implementation notes (external repos)

## Infynix OS CRM port — multi-tenant comparison

Reviewed the [Infynix CRM phase 1](../../../infynix-os/backend/docs/crm-phase1.md), [phase 2 plan](../../../infynix-os/backend/docs/crm-phase2-plan.md), [assignment](../../../infynix-os/backend/docs/user-deals-assignment.md), [transfer](../../../infynix-os/backend/docs/deal-transfer.md), [access model](../../../infynix-os/backend/docs/access-model.md), [clients module](../../../infynix-os/backend/docs/clients-module.md) and [performance rules](../../../infynix-os/backend/docs/performance.md). The phase-1 document describes this CRM as the source product it was ported from; its behavior is useful as a cross-check, but its built status belongs to Infynix OS only.

| Finding | Applicability here |
|---|---|
| Enforce deal visibility on the server across board totals/pages, search, details and mutations; return `404` for hidden deals. | **Matches WI-1c.** Keep it as a release gate; do not rely on hiding cards in the frontend. Cover every deal-reading and deal-mutating route, including transfer and delete. |
| Owner sees all deals; other users see only deals they own, within pipelines they can access. | **Validate against our decided WI-1c policy.** Keep this project's assignment-drawer capability as the manager boundary; do not substitute Infynix's Owner/manager/staff role mapping or its `DealScope` verbatim. |
| Eligible owners must be active, have CRM access and belong to the pipeline; the pipeline creator is included; super roles are not owners or access-list members. | **Consistent with D1.8** in [`crm-deal-assignments.md`](crm-deal-assignments.md). Retain the existing eligibility engine and creator-access behavior. |
| Removing an access-list member who owns deals can offer **Unassign** or **Transfer to an eligible member who stays**; assignment source and pipeline rule are unchanged by a handover. | **Not currently in this project's Access users flow.** Record as Q19 before adding it; current behavior remains confirmed unassignment, not a new completed feature. |
| Use set-based writes and bounded database round trips for board, assignment and bulk operations. | **Portable principle.** Preserve this project's one-engine/set-based approach and current 100-item API chunks. Infynix's 500-item chunk size is not a drop-in change; any limit increase needs request-size, query-count and performance validation here. |
| Tenant-scoped client uniqueness by normalized email/phone, with Add deal reusing a matching client. | **Not portable without a product decision.** This project explicitly has no person-level client deduplication (see [`client-module.md`](client-module.md)); do not add uniqueness or silently merge/reuse clients as part of this CRM update. |
| `tenant_id` on CRM tables, RLS, `TenantDb.run()`, tenant-composite foreign keys and an implicit company Owner role. | **Tenant-specific; do not copy.** Keep this project's single-tenant schema, authorization model and existing pipeline/deal constraints. Continue checking visibility of both source and target pipelines. |
| Fine-grained action grants, activity logs, payment actions and qualification actions appear in Infynix's phase-2 plan. | These are **planned there, not evidence of completed features**. They do not change this project's WI-1c/WI-4/WI-5 status or decisions; in particular, retain this plan's structured logs and manual payment-recording scope. |

### Outcome for this plan

- No existing CRM work item is marked complete based on the other project's status.
- WI-1c remains the server-side visibility and staff-release gate; WI-4 remains the structured activity-log plan.
- Q19 tracks whether Access users should support transfer-on-removal as well as unassignment. Until that is decided and implemented, the current unassign flow remains authoritative.
- Tenant isolation, tenant-specific client deduplication and Infynix's role names are excluded from this single-tenant plan.

Reference: `https://github.com/rishebss/suite-backend` (Django/DRF) and `https://github.com/rishebss/suite-frontend` (React/Vite). Its CRM is the same product shape: `contacts.Contact` ≈ our `clients`, `crm.CRM` ≈ our `crm_deals`, `Pipeline.departments` ≈ our `crm_pipeline_users`.

**Patterns worth copying**
- One assignment engine with a small, explicit strategy set (`round_robin`, `least_loaded`, `single_user`, `manual`) and an eligible pool derived from the pipeline's members.
- A **bulk "distribute unassigned"** action plus a **load/assignment-stats** view — both are in WI-1.
- Separate **copy** (new row, source keeps it) and **move** (same row, source loses it) semantics — WI-3 / WI-2.
- A structured activity log per client/deal with types such as `Pipeline Added`, `Pipeline Changed`, `Stage Changed`, `Assignment Changed`, `Deal Deleted` — WI-4.
- Copy/move modals that pick the target pipeline and let the backend choose the landing stage (we let the user pick it).

**Pitfalls we must not copy**
- The assignment algorithm is duplicated in five places and the bulk paths silently ignore `single_user` → keep one engine (D1.9 in `crm-deal-assignments.md`).
- The round-robin cursor is derived from the newest deal's `created_at` with no locking → keep a persisted cursor under a row lock.
- The "move" endpoint updates by **client id**, so one client with several deals moves all of them → we move by **deal id**.
- The copy endpoint skips the target-access check → we check visibility of both ends (D2.8 in `crm-deal-transfer.md`).
- Activity descriptions are free text ("Assigned to user John") → we use a structured `action` + `meta`.
- The contacts endpoint is unscoped (every role sees every client) → our pipeline scoping stays.

---

# Part 5 — Open questions

| # | Question | Current assumption |
|---|---|---|
| Q1 | Who may edit a pipeline's assignment rule and use the bulk tools? | ✅ **Decided:** super roles only for now; Settings → Permissions later. Super roles themselves never own deals (D1.8) |
| Q2 | May a client have two deals in the same pipeline (needed to copy into a pipeline where it already is)? | ✅ **Decided:** no — checked by `client_id`; single transfer `409`, bulk skips and reports |
| Q3 | May the assignment pool be a strict subset of pipeline users, or is "all members" enough? | ✅ **Decided:** no pool now — all eligible members. A future *"do not assign deals to admins"* filter is undecided (D1.12) |
| Q4 | Which roles may create pipelines, manage stages, create deals and move deals? | deferred to Settings → Permissions; new actions super-roles only until then |
| Q5 | Which deal-specific fields are required (value, priority, expected close date)? | none yet |
| Q6 | What should CRM search match beyond name, email and phone? | server-side endpoint still to be built |
| Q7 | Should `clients.status` be added now (payments) or later? | later, with WI-5 |
| Q8 | Should the *Select* bulk toolbar land before or after WI-2 bulk transfer? | ✅ **Decided:** part of WI-2 — Select provides the frontend for bulk move/copy |
| Q9 | WI-5's `clients.status` conflicts with invariant I9 and the rejected "status on the client" approach. Is payment status a client field, or derived from payments? | undecided; settle before WI-5 |
| Q10 | Should deal assignment send a notification to the new owner? | not planned yet (auditing is now WI-4) |
| Q11 | Do client detail edits belong in a deal's log? | **decided 2026-12-12:** client edits stay in the client History only (D4.6) |
| Q12 | When a deal is **moved**, does its deal log travel with it, or start fresh in the new pipeline? | **decided 2026-12-12:** it travels with the deal (D4.4) |
| Q13 | Does a **single**-deal move also default to rebase, or keep the four owner options? | **Superseded 2026-12-06:** all single and bulk transfers follow the target rule; Creator / Manual leave deals unassigned, Round robin / Single user assign through the shared engine (D2.4–D2.6) |
| Q14 | Should existing deals get a backfilled deal-log entry when WI-4 lands? | **decided 2026-12-12:** one `added_to_pipeline` entry each (D4.10) |
| Q15 | Should staff see only the deals they own, or every deal in their pipelines? | **decided 2026-11-17:** super roles and assignment managers see every deal and can always add; other admins/staff see only their assigned deals and can add only under the Creator rule (WI-1c) |
| Q16 | When a user is deactivated or loses CRM access, what happens to the deals they own? | today: kept; decide (cleanup view vs auto-unassign) |
| Q17 | Build the pipeline assignment history (WI-1b) before WI-2, or with WI-4? | **decided: before WI-2** — built 2026-11-16 |
| Q18 | Add a one-step bulk **Reassign** tool (e.g. move all of A's round-robin deals to B, or re-share them) instead of Unassign + Share / Give? | not planned; today it is two actions (two history entries). If built, it logs one `deals_reassigned` entry |
| Q19 | When removing an Access users member who owns deals, should the UI offer **Transfer to a remaining eligible user** as well as Unassign? | **Open.** Infynix's port supports both; this plan currently specifies unassignment. A transfer must preserve `assignment_source` and leave the pipeline rule unchanged. |

---

# Part 6 — Validation checklist (built features)

**Pipelines** ✅ — blank name / no stages / duplicate stage names / unknown or inactive user → `400`, never `500` · Enter on wizard steps 1–2 only advances · only **Create pipeline** creates · a failed load shows **Retry** · new pipelines appear last in the selector · non-superadmins see only their pipelines · rename/delete permissions per §1.3 (`403` / `404`) · deleting a pipeline removes its deals, stages and access rows and leaves clients intact · the delete alert shows real counts and blocks confirmation if they fail to load.

**Stages** ✅ — rename rejects blank, duplicate (any case) and foreign stages · reorder rejects duplicates and a stale list (`409`) · add appends last · delete rejects the last stage (`400`) and stages with deals (`409`) and renumbers the rest · unknown pipelines → `404`.

**Deals** ✅ — Add deal creates client + deal atomically in the first stage · the client appears in Clients · any pipeline member can add deals **(current state only — WI-1c narrows this to assignment managers + the Creator rule)** · a deal cannot move to a foreign stage (`400`) · invisible pipelines → `404` · drag-and-drop by pointer and keyboard, rejected moves restore the stage and show an error · no saving indicator after a drop · arrows scroll by whole columns · one deal per client per pipeline, many pipelines per client · `created_by` shown as **Added by**; `added_to_pipeline` written to the client History thread · the drawer edits the client everywhere and deletes only this pipeline's deal · the create wizard lists only active users with CRM access · bulk add from Clients batches ≤ 100 and reports duplicates · the assignee list contains only active non-super users with CRM access and pipeline access · the DB rejects an owner who is not a pipeline member · rules behave as described in [`crm-deal-assignments.md`](crm-deal-assignments.md).

**Deal card actions** ✅ — the settings button never starts a drag · outside pointer-down and Escape close the menu · Delete opens the shared `Alert` with client and pipeline names · confirming deletes the deal, the card disappears and an open drawer closes; a failure shows an error and keeps the card.

**Access users** ✅ — only super roles see Edit · changes are staged until **Save** (Cancel discards) · the creator stays · super roles are never listed or addable (`400`) · removing users who own deals opens a popup with per-user counts; confirming unassigns them (`409` without confirmation) · removing the single-user target switches the rule to Manual · changes update the drawer and the selector without a reload · non-super roles get `403`.

**Persistence** ✅ — reload restores the last tab and pipeline per user · a saved pipeline that is no longer visible falls back to the first visible one · corrupt storage values are ignored.

**WI-1 deal assignment** 🔶 built — see the acceptance criteria in [`crm-deal-assignments.md`](crm-deal-assignments.md) (manual check pending).
**WI-1b pipeline history** 🔶 built — see the WI-1b acceptance criteria (manual check pending).
**WI-1c deal visibility** ⬜ — see the WI-1c acceptance criteria + definition of done.
**WI-2 move / WI-3 add** 🔶 implemented (single + bulk, Actions card, Select actions, card menu) — see [`crm-deal-transfer.md`](crm-deal-transfer.md); backend/frontend builds pass, manual UI acceptance pending. Both transfer modes follow the target assignment rule; bulk deletion from Select mode is also implemented and retains clients.
**WI-4 deal history** 🔶 — see the WI-4 acceptance criteria.

**Release gate** — backend build, frontend build + lint, migrations applied, and the checklist above verified before enabling CRM in production.

---

# Part 7 — Implementation history

Why the code looks the way it does, and what has already been tried. Read this before changing an existing behaviour — several entries describe bugs that were fixed and must not be reintroduced.

## 2026-11-07 — pipelines, wizard, client creation

| Area | Change | Why / note |
|---|---|---|
| Pipelines | Rename (inline input, Enter/✓ to save, Escape/✕ to cancel) and delete (trash icon expands a confirmation panel inside the pipeline card — no second modal) | delete first loads the impact and shows real stage/deal counts; **Delete pipeline stays disabled until the counts load**, and a failed preview blocks confirmation |
| Pipelines | Delete runs in one transaction: lock pipeline → delete its deals → delete the pipeline | `ON DELETE RESTRICT` FKs are the safety net so no other path can remove deals implicitly |
| Create wizard | **Next** and **Create pipeline** given distinct React keys | 🐞 **Fixed bug**: without distinct keys React reused the clicked **Next** button as the submit button when the step changed, so the click submitted the form from step 2 and skipped the allowed-users step |
| Clients | `POST /clients` released to any signed-in user | editing and deleting clients stay superadmin/superuser only |
| Migrations | Status check at the time: `0001`–`0008` applied, `0009`/`0010` pending | **Superseded:** `0009`–`0013` were applied on 2026-11-07 via `npm run db:migrate`, and on 2026-11-12 everything through `0020` was confirmed applied (`0021`, Reports, pending) |

## 2026-11-11 — stages, deal owners, migration inventory

| Area | Change | Why / note |
|---|---|---|
| Stages | Add and delete stages; the remaining stages are renumbered `0..n-1` in the same transaction | the UI blocks deleting the last stage; the server rejects a stage with deals (`409`) |
| Deal owners | `crm_deals.assigned_user_id` + composite FK `(pipeline_id, assigned_user_id) → crm_pipeline_users` | the database itself now guarantees an owner is a member of the deal's pipeline |
| Strategies | `round_robin` (persisted per-pipeline cursor), `creator_manual`, `least_loaded` | implemented as one engine; new deals and bulk-added clients both follow the pipeline's method |
| Migration | `0018_crm_deal_assignments.sql` — owners, strategies/cursor, creator-access backfill, the composite owner FK | |
| Docs | Migration table rebuilt (19 files); the duplicate `0010` prefix documented; `0007_create_crm.sql` removed (on 2026-11-06) as a duplicate of `0007_create_crm_tables.sql` (it had already been applied — it only added two redundant indexes that `0010` dropped, and its `app_migrations` row is harmless) | the runner sorts by full filename and records each file, so both `0010` files run — **never reuse a number prefix** |

## 2026-11-12 — pipeline access editing

| Area | Change | Why / note |
|---|---|---|
| Backend | `canManagePipelineUsers` (super roles only) + `GET/POST/DELETE /crm/pipelines/:id/users` | removal locks the pipeline row so it cannot race with deal assignment, which locks the same row before setting an owner |
| Backend | The creator cannot be removed (`400`); a user who owns deals cannot be removed until the deals move (`409`, naming the deal count); super-role members are not removable | |
| Frontend | `assign-users-drawer.jsx` rewritten to load members from `GET /crm/pipelines/:id/users` | 🐞 **Fixed latent bug**: the drawer used to fetch `GET /settings/users`, which is superadmin/superuser only — admins and staff got `403` and saw an empty member list |
| Frontend | New `user-select.jsx` — system dropdown UI with a debounced (300 ms) server-side search | reuses `searchUsers` from `settings/api.js`; inactive users and current members are filtered out |
| Frontend | `onAccessChange` syncs the new `allowedUserIds` back into the page's pipeline list | the drawer does not keep a second copy of the pipeline list |

## 2026-11-12 — deal card actions and persistence

| Area | Change | Why / note |
|---|---|---|
| Card | Settings button (`VscSettings`) in a bordered container with a light neumorphic treatment; opens a dropdown **Delete / Move to pipeline / Copy to pipeline** | the old hover-only grip icon was **removed** — the card's action affordance is the settings button |
| Card | Pointer and key events inside the menu stop propagation | otherwise opening the menu started a drag (dnd-kit listens on the card) |
| Card | **Delete** opens the shared `Alert` modal, then calls `DELETE /crm/deals/:dealId` | mirrors the deal drawer's delete flow and reuses the same endpoint; on success the card leaves the board and an open drawer closes |
| Card | **Move to pipeline** / **Copy to pipeline** are disabled placeholders | they become WI-2 (move) and WI-3 (copy — *Add to another pipeline*) |
| Board | The active tab and the selected pipeline are remembered per user in `localStorage` (`ew:crm:<userId>:tab`, `ew:crm:<userId>:pipeline`) | invalid or stale values fall back to the defaults; storage failures are ignored |

## 2026-11-12 — reference analysis and planning

| Area | Change | Why / note |
|---|---|---|
| Reference | The `rishebss/suite-backend` (Django) and `rishebss/suite-frontend` (React) repos were analysed for assignment, transfer and payment flows | this is where the suite's model comes from; Part 4 lists what to copy and the pitfalls to avoid |
| Decisions | Assignment becomes **pipeline-user based** (the suite uses department "groups"; our `crm_pipeline_users` already plays that role) | no new group entity needed |
| Decisions | The transfer UI is a **3-step modal**; the owner on a move/copy is chosen in the flow (keep / unassign / use the target pipeline's rule / pick a user) | |
| Decisions | **Copy keeps the deal in the source pipeline** and creates a new deal in the target; **move transfers it** | |
| Decisions | The **entry stage is user-selectable** (not forced to the target's first stage) | |
| Docs | This document was restructured into Parts 1–7: product contract, current implementation, self-contained work items, reference notes, open questions, checklist, history | the goal is that a work item can be handed to an implementer on its own |
| Roadmap | Agreed order after single-deal assignment: **bulk assignment (WI-1) → move (WI-2) → add leads / copy (WI-3) → activity logs (WI-4) → payments (WI-5)** | WI-1 scoped to the three existing strategies + distribute; `single_user`, `manual` and the pool are optional |
| Decisions | **Two logs**: the client log covers the client across every pipeline and survives deal deletion; the CRM deal log covers only that deal in its pipeline and is deleted with it | both written in the same transaction as each change. ~~tables created in WI-1 so earlier work items log from day one~~ — **superseded 2026-11-12 (row below): logging deferred to WI-4, tables move to `0027`** |

## 2026-11-12 — decisions round 2 (scope of WI-1–WI-4)

| Area | Change | Why / note |
|---|---|---|
| WI-1 | Scope = **assignment pool first** + `round_robin` / `creator_manual` / `least_loaded` + stats + distribute; `single_user` and `manual` **dropped** | pool rule P1–P8 written into WI-1; migration `0022` now only adds `crm_pipeline_assignment_users` — **superseded** by *WI-1 built* below (pool dropped, `manual` kept) |
| WI-1 | `creator_manual` = the person who adds the deal to the pipeline gets it | on distribute that is `created_by`; on a transfer it is the acting user |
| WI-1 | **No method override** on distribute — always the saved rule | business logic, not a UI choice |
| Permissions | All new actions (rule, pool, distribute, move, copy, bulk) are **super roles only** for now | other roles get per-action grants later in Settings → Permissions; existing permission gaps stay until then |
| WI-2/WI-3 | Bulk move and bulk add; the **Select** toolbar is part of the WI-2/WI-3 frontend | source owners are often not members of the target, so **bulk always rebases** owners via the target's rule |
| WI-2/WI-3 | Duplicates checked by `client_id` in the target: single → `409`, bulk → **skip and report** | one client, many pipelines, different deal ids — but one deal per pipeline |
| WI-4 | Logging **deferred** until after WI-1–WI-3; log tables and the action-constraint change moved out of WI-1 into WI-4 | which events to capture is clearer once assignment, bulk move and bulk add exist |

## 2026-11-12 — WI-1 built: assignment rules + bulk assignment

| Area | Change | Why / note |
|---|---|---|
| Decisions | Pool **dropped** for now (all eligible members); `creator_manual` **split** into `creator` and `manual`; least loaded **recounts per deal** and is offered only while a user has zero deals | agreed with the product owner; the pool's place is a future *"don't assign to admins"* pipeline filter |
| Migration | `0022_crm_assignment_rules.sql` — new rule constraint, `creator_manual` → `creator`, default `creator`, partial index on unassigned deals | applied; 3 pipelines migrated to `creator` |
| Backend | `CrmAssignmentService` + `CrmAssignmentController`; engine moved out of `crm-deals.service.ts`; rule save + distribute super-role only | one engine for create, bulk add and bulk assign |
| Backend | Distribute = ≤ 100 oldest unassigned deals per call, one `UPDATE … FROM (VALUES …)` | the UI loops for progress; each chunk is its own short transaction |
| Frontend | `deal-assign-panel.jsx` replaces the static Deal assign preview | collapsible rule cards, creator/manual sub-options, disabled least loaded with hover text, chunked progress bar |

## 2026-11-12 — least loaded scrapped, single user added

| Area | Change | Why / note |
|---|---|---|
| Decision | **`least_loaded` removed**, replaced by **`single_user`** | least loaded added complexity (availability rules) and, with everyone at zero, behaved exactly like round robin — seen on test3 (167/166/167) |
| Migration | `0023_crm_single_user_rule.sql` — `deal_assignment_user_id`, new rule constraint, `least_loaded` → `round_robin` | applied; no pipeline was on least loaded |
| Backend | `updateRule` takes `userId` for `single_user` (must be eligible, `400`); engine assigns every deal to that user; `removePipelineUser` refuses the target (`409`) | |
| Frontend | Single user card: pick a user → *Assign N deals to X* (chunked with progress) or *Assign new deals to X* | |
| Data | test3's 500 deals were unassigned and its rule reset to `creator` for re-testing | |

## 2026-11-13 — pipeline access edit mode with Save

| Area | Change | Why / note |
|---|---|---|
| Frontend | Pipeline access → **Edit** stages adds/removals (New badge, struck-through *Will be removed* with undo); **Save / Cancel** in the drawer footer. Nothing is sent until Save. | user request |
| Backend | `POST /crm/pipelines/:id/users/preview { userIds }` → `{ added, removed: [{ userId, username, dealCount }], dealsToUnassign, singleUserRemoved }`; `PUT /crm/pipelines/:id/users { userIds, confirmUnassign }` replaces the member list in one transaction (pipeline row locked, creator always kept) | super roles only |
| Behaviour | If removed users own deals, a popup lists each user's deal count; confirming **unassigns** those deals, then removes access. Without `confirmUnassign` the API returns `409`. If the single-user target is removed, the rule falls back to **Manual**. | replaces the old "reassign those deals first" refusal for the drawer; the single `POST`/`DELETE` member endpoints still exist but the UI no longer uses them |

## 2026-11-14 — assignment source + unassign by rule

| Area | Change | Why / note |
|---|---|---|
| Migration | `0024_crm_deal_assignment_source.sql` — `crm_deals.assignment_source` (`round_robin` \| `single_user` \| `creator` \| `manual`, null = unassigned/unknown), partial index `(pipeline_id, assignment_source) WHERE assigned_user_id IS NOT NULL` | without it, deals assigned by a rule are indistinguishable from hand-picked ones; WI-4 logs reuse the same values |
| Writers | Add deal / bulk add → the pipeline's rule (when an owner is picked); bulk distribute → the rule; deal drawer → `manual`; any unassign → null | every assignment path sets it |
| Backend | Overview adds `assignedBySource { round_robin, single_user, creator, manual, unknown }`; `POST /crm/pipelines/:id/assignments/unassign { source }` unassigns ≤ 100 deals of that source per call → `{ source, unassignedCount, remaining }` | super roles only; rule unchanged |
| Frontend | Round robin card: underlined **Unassign** next to the summary (when round-robin deals exist) → default Alert with the count, then chunked progress | other rules can reuse it with their `source` |
| Data | Deals assigned before 0024 have no source (`unknown`) and are not touched by unassign by rule | |
| Rules vs tools (2026-11-15, supersedes the lock below) | **The rule only decides who gets new deals; bulk assignment is a separate tool.** Each card's radio = *Use for new deals* (confirmed in an alert: "Existing deals keep their owners"). Each card's tools work on existing deals at any time: Round robin → *Share N unassigned deals equally*, per-user Unassign, *Revert round robin*; Single user → pick a user → *Give N unassigned deals to X* and/or *Use for new deals*, per-user Unassign. `POST /assignments/distribute` now takes `{ method: 'round_robin' \| 'single_user', userId? }` and never reads or changes the rule. The lock (`409 Revert X first`) is removed. | real businesses distribute an import one way, then route new deals another (e.g. round robin the 500 imported, then single user for incoming) |
| ~~Rule lock~~ (removed 2026-11-14) | **One bulk rule at a time.** While deals given by round robin or single user exist, the other rule cards are locked (disabled radio + *Locked: N deals were assigned by X · Revert X*). `PATCH /deal-assignment` to a different rule returns `409 "Revert X first"`. Round robin and single user each have a *Revert* footer; Creator/Manual never lock. Round robin rows count only round-robin deals. | mixing rules left users with deals from both and counts that did not match Unassign |
| Single user | Card redesigned: **Receives new deals** dropdown + Assign, then **Assigned by this rule** — one row per owner (deal count, *Receiving new deals* / *No access* badges) with its own **Unassign**. Overview adds `singleUserOwners [{ userId, username, dealCount, eligible }]` (includes owners who lost access); `unassign` takes optional `userId` | unassign kept apart from the picker to avoid misclicks |

## 2026-11-14 — review fixes

| Area | Change | Why / note |
|---|---|---|
| Backend | Old single-member `POST` / `DELETE /crm/pipelines/:id/users…` and `add-pipeline-user.dto.ts` removed | they enforced different removal rules than Save; one path only |
| Backend | API errors keep their HTTP status (`err.status` in `crm/api.js`); a `409` on Save re-runs the preview and shows the unassign popup | a deal assigned between the check and the save no longer surfaces as a raw error |
| Frontend | The drawer cannot be closed while saving / assigning / unassigning (✕, Escape, browser back) → toast | closing mid-action left work half done |
| Frontend | Single user: the *give* block hides when the target lost access; error names the user | misleading "no eligible user" message |
| Data | Every deal in every pipeline unassigned (test data reset) | removed deals without a source |

## 2026-11-15 — rule vs tools, super roles excluded, UI tidy

| Area | Change | Why / note |
|---|---|---|
| Decision | Rule for new deals separated from bulk tools; lock removed (see WI-1 D1.1, D1.10) | rules change over time without touching existing owners |
| Backend | `distribute` takes `{ method, userId? }`; engine split into `chooseAssignees` (rule) + `pickOwners` (shared) | |
| Decision | Super roles never own deals or sit in access lists | they configure assignment; Migration `0025_crm_exclude_super_roles.sql` cleaned existing rows |
| Frontend | Four cards (Creator and Manual split); radio = *Use for new deals* with confirmation; *New deals* badge + hover tooltip; *Share N deals* / *Give N deals to X*; *Revert round robin* footer; Single user's revert footer removed (per-user Unassign covers it) | |
| Frontend | Drawer header shows the tabs (**Access users** · **Deal assign**) instead of the title and pipeline tag | saves a row |
| Backend | User delete now also clears `assignment_source` and switches pipelines whose single-user target was that user to `manual` (`settings.controller.ts` `deleteUser`) | closed the two gaps found in review; no existing data was affected |
| Data | Test users `admin1` (admin) and `staff2` (staff) created with CRM, Clients and Calendar access; added to test3 (now admin1, sales1, staff1, staff2) | |

## 2026-11-15 — WI-1b plan revised

| Area | Change | Why / note |
|---|---|---|
| WI-1b | Event matrix cut from 7 to 5 actions (`rule_changed`, `rule_auto_changed`, `deals_assigned`, `deals_unassigned`, `access_changed`); method lives in `meta` | removes the `method_reverted` naming problem and keeps Share / Give / Revert consistent |
| WI-1b | `actor_name` snapshotted; usernames stored in `meta` | deleted/renamed users still render (matches WI-4 D4.3) |
| WI-1b | History pages by **runs**, not rows; null `run_id` is its own entry | a run is never split across pages; single actions are not merged |
| WI-1b | Added backend change list, migration `0026`, response shape, and acceptance criteria | the work item is self-contained, like WI-4 |
| WI-1b | User delete logs one `rule_auto_changed` per affected pipeline with `dealsUnassigned`; one Save writes one `access_changed` (rule flip in `meta`) | the history no longer hides unassigns or doubles rows |
| Scope | Carved WI-1b out of the "no logs until WI-4" rule in §1.5 and the roadmap note | WI-1b adds a log table by design |

## 2026-11-15 — plan consistency pass

| Area | Change | Why / note |
|---|---|---|
| WI-1b | `rule_auto_changed` only for a **deleted** single-user target; removal via Access users stays inside `access_changed` (`ruleChangedTo`) | the event table and the "not a second row" rule contradicted each other |
| WI-1b | User delete logs every pipeline where it unassigned deals, not only where it reset the rule | otherwise most user-delete unassigns were invisible |
| WI-1b | `savePipelineUsers` logging listed under `crm.service.ts` | that method lives in `CrmService` |
| WI-4 | D4.7: bulk tools are user actions (actor = super admin); only the rule engine is a system actor | Share/Give are clicked by a person since the rule/tools split |
| WI-2 | Transfers set `assignment_source`; rebase acceptance no longer mentions the dropped pool; cursor wording matches step 6 | keeps WI-1 D1.6 true after a move/copy |
| Docs | ~~`0026` goes to whichever of WI-1b / WI-4 lands first~~ — **superseded 2026-11-16:** `0026` is WI-1b (built), WI-4 takes `0027`; `crm-assignment.ts` described as constants + types | Q17 was still open at the time; the file exports runtime constants |

## 2026-11-15 — WI-1b completed for implementation

| Area | Change | Why / note |
|---|---|---|
| WI-1b | Paging SQL casts: `COALESCE(run_id::text, 'single:' \|\| id::text)` | the uncast form fails in Postgres (no common type; no `text \|\| integer` operator) |
| WI-1b | Frontend: `deal-assign-panel.jsx` creates one `runId` per run; `api.js` tool calls take `runId`; new `fetchCrmPipelineActivity` | without it every chunk becomes its own entry |
| WI-1b | Cursor = base64 JSON `{ t, id }`; `source: null` + `reason: 'user_deleted'` for user-delete rows; summary-string table (incl. `rule_auto_changed`, and `rule_changed` showing the old method) | removes the last implementer-discretion items |

## 2026-11-16 — WI-1b built

| Area | Change | Why / note |
|---|---|---|
| WI-1b | Built: migration `0026`, `pipeline-activity.ts`, logging in rule / distribute / unassign / access save / user delete, `GET …/activity`, **History** tab (3rd tab) | Q17 decided: before WI-2 |
| WI-1b | `action` filter takes a list; `meta.remaining` marks partial runs; actor index; funnel-dropdown filter | see "As built" in WI-1b |

## 2026-11-17 — Q15 decided → WI-1c

| Area | Change | Why / note |
|---|---|---|
| Q15 | Visibility follows **assignment drawer access**: super roles + managers see every deal and add under any rule; others see only their assigned deals | business decision |
| WI-1c | Non-managers can add deals only under the **Creator** rule (server-enforced on every add path; button disabled with a tooltip otherwise) | a deal they add is always theirs, so it never vanishes from their board — replaces the earlier (a)/(b)/(c) options |
| WI-1c | One helper `canManageAssignment` (today = super roles; later + a Settings → Permissions grant restricted to admins) | the Settings work changes one function |
| WI-1c | Server-side filter, `404` for hidden deals by id, owner change managers only | hiding cards in the UI alone would leak deals through the API |

## 2026-11-17 — sequencing

| Area | Change | Why / note |
|---|---|---|
| Roadmap | Assignment (WI-1, WI-1b) closed for now; next WI-2 / WI-3 (move + copy); WI-1c moves to the Settings → Permissions work | `canManageAssignment` will come from the Settings grant; WI-2/WI-3 are super roles only |

## 2026-11-17 — plan consistency pass (post-analysis)

| Area | Change | Why / note |
|---|---|---|
| Header | Date moved to 2026-11-17; WI-1b, Q15 → WI-1c and the WI-2/WI-3 order added | the header was two decisions behind the body |
| Part 1 | §1.3 *Deals* row split into **today** vs **from WI-1c**, with an amendment note under the table; §6 Deals row marked current-state only | Part 1 is labelled "must not change" but WI-1c already reverses it — an implementer could follow either |
| Part 2 | Backfilled WI-1b: `crm_pipeline_activity` (§2.1), `GET /crm/pipelines/:id/activity` (§2.2), `pipeline-activity.ts` (key files), `pipeline-history-panel.jsx` + the History tab (§2.3), `0026` in the migration list (§2.4) | Part 2 claims to be "what exists today" but was missing the newest shipped feature |
| Part 2 | `manage-pipeline-modal.jsx` noted as an unused deprecated re-export shim | undocumented file on disk; safe to delete |
| Part 2.5 | Deal-visibility known issue marked **decided (Q15)** instead of "decide" | it is settled |
| Legend | ✅ = built **and** acceptance-verified; 🔶 = built, automated checks passed, manual acceptance pending. WI-1 and WI-1b set to 🔶 (their acceptance boxes are unchecked) | three different statuses were in use for the same two work items |
| Part 3 | **Single release gate for staff** stated once (roadmap note) and referenced from §1.3 / §2.5 / WI-1c | the same rule was repeated in four places with slightly different wording |
| WI-2/WI-3 | D2.4's "assumed" resolved by Q13; bulk response is `counts` = `{ movedCount }` **or** `{ copiedCount }`; single-deal response returns `sourceDealId` for copy only; move / Add to another pipeline / Add leads glossary added | closed the last implementer-discretion items before WI-2 starts |
| WI-1c | Definition of done added (three accounts, direct API probes, filter on every read path) | the only work item with acceptance criteria but no DoD |
| History | Superseded rows marked: "log tables in WI-1" and "0026 to whichever lands first" | append-only history, but the stale rows were indistinguishable from live decisions |

## 2026-11-17 — WI-2/WI-3 built (Actions card, bulk only)

| Area | Change | Why / note |
|---|---|---|
| Backend | `POST /crm/deals/transfer` + `TransferCrmDealsDto` + `CrmDealsService.transferDeals` | bulk move/copy in one transaction; 1–100 ids per call, the client chunks |
| Behaviour | Owners are cleared on transfer; only `round_robin` / `single_user` target rules assign them again | supersedes the "creator → acting user" half of D2.6 |
| Behaviour | The landing stage is chosen inside the selected target pipeline (default: its first stage) | requested flow — the stage appears when the pipeline is picked |
| Frontend | `deal-transfer-drawer.jsx` — 3 steps: method → stages with counts (multi-select) → **Add**/**Move** tabs + target pipeline + landing stage; progress bar per 100 | shipped as a right-side drawer, not a modal; select-by-fields stays disabled ("Coming soon") |
| Frontend | Actions-tab **Deal transfer** card opens the modal for super roles; the board and pipeline list reload after a run | card-menu items and the Select toolbar remain TODO |
| Docs | Part 2 inventory, roadmap status (WI-2/WI-3 🔶) and D2.6/D2.9 updated to the as-built flow | the original 3-step plan no longer matched what shipped |

## 2026-11-18 — deal transfer doc, transfer fixes, paged board

| Area | Change | Why / note |
|---|---|---|
| Docs | WI-2/WI-3 spec moved to [`crm-deal-transfer.md`](crm-deal-transfer.md); the plan keeps a pointer, the header names both companion files | same split as WI-1 → `crm-deal-assignments.md` |
| WI-2/WI-3 | Drawer redesigned to the other drawers' pattern (56px header + source tag, labelled steps strip under the header, step headings, hairline footer with the selection count, inline stage list instead of a select, centred result with an orange tick, progress bar scrolls into view); step logic unchanged | it looked unlike every other CRM drawer |
| WI-2/WI-3 | User-facing "copy" wording removed from the drawer ("are also added to", "Added to") | the glossary bans "copy" in UI strings |
| WI-2 | Move writes one `UPDATE` per distinct owner instead of one per deal; visibility checks run in parallel (D2.12) | N+1: a 97-deal move took ~16 s at ~170 ms per Neon round trip; now ~13 round trips per chunk |
| Board | Paged per stage: `GET …/board` (100 per stage + totals), `GET …/stages/:stageId/deals` (next 100, keyset cursor), auto-load on scroll; search moved to the server | travel agency 1 / test3 hold ~500 deals each — the old single request was ~274 KB / ~1.4 s and rendered every card |
| WI-2/WI-3 | Stage counts and deal ids for a transfer come from the server (`board`, `deal-ids`) (D2.11) | with paging, the loaded cards are no longer every deal in a stage |
| Status | Paged board endpoints **not yet verified against the running backend** (it needed a restart to load them) | verify: totals vs DB, cursor walk without duplicates, search, `deal-ids` |

## 2026-12-06 — WI-2/WI-3 single transfer, Select actions and bulk delete

| Area | Change | Why / note |
|---|---|---|
| Backend | Added `POST /crm/deals/:dealId/transfer` using the target pipeline's assignment rule, plus pipeline-scoped `POST /crm/deals/delete` | completes the single-deal flow and provides the Select toolbar's delete action without deleting clients |
| Frontend | Added card-level Move/Add actions and board Select mode with per-deal and whole-stage selection; the Actions menu supports Move, Add and Delete | users can start transfers from either a deal card or multi-selection; stage selection includes unloaded deals |
| Assignment | Single and bulk transfers now share owner behavior: round robin / single user assign through the target rule when an eligible owner exists; creator / manual leave deals unassigned; the final step explains the outcome | source owners and access-list differences no longer override the target's policy |
| Frontend | Bulk deletion chunks requests at 100 ids, confirms before deletion, reports progress, and preserves progress for retry after a failed chunk | stays within DTO limits and avoids a success-shaped partial failure |
| Validation | Backend build and frontend build/lint pass; manual acceptance remains pending | deployment and database mutation were not performed |

## 2026-12-12 — WI-4 built: deal history + remarks

| Area | Change | Why / note |
|---|---|---|
| Log | One log (`client_activity_log` + `deal_id`, `actor_name`) instead of a second deal table; migration `0027` applied | the client's history is the source of truth and must outlive deleted deals |
| Deal drawer | **Details / History** tabs; remark box on History | remarks and transactions read as one timeline |
| Access | A deal's History and remarks: assignment managers, or the deal's owner; everyone else in the pipeline gets `403`. Clients access still shows every client's full History | D4.9 |
| Tabs | `sliding-tabs.jsx` is now the only tab control (Clients page and client drawer too) and is smaller on phones | the drawers and the page had drifted to different sizes |
| Docs | Moved from `explorewings/docs` to `erpnestbackend/docs` | the docs are versioned with the backend repo |
| Fixes | Interrupted bulk Move resumes; board syncs after a partial failure; click-to-select cards; session and server-down screens | see `crm-deal-transfer.md` |

## Rejected approaches — do not reintroduce

- **Client-side status on the contact/deal** — a client's CRM membership is a `crm_deals` row, never a field on the client record.
- **Least loaded** (scrapped 2026-11-12) — use round robin to share evenly, single user to route everything to one person.
- **Locking the other rules while one rule owns deals** (removed 2026-11-14) — the rule only governs new deals; existing owners are changed with the tools.
- **Bulk assignment that silently saves the rule** — tools and the rule are separate actions.
- **Super roles as deal owners or access-list members** — they see everything and configure assignment.
- **Duplicating the assignment algorithm per endpoint** (the reference implementation does this in five places and its bulk paths ignore `single_user`) — keep one engine.
- **Deriving the round-robin cursor from the newest deal's `created_at`** (no locking, races) — keep the persisted cursor under a row lock.
- **Moving deals by client id** (the reference implementation moves every deal of that client) — always move by deal id.
- **Copying without checking access to the target pipeline** — both ends are checked.
- **Free-text activity descriptions** ("Assigned to user John") — structured `action` + `meta` rows.
- **Pipelines renaming/deleting by non-managers** — the manage rule in §1.3 is enforced server-side, and the UI hides the icons.
- **A second copy of the pipeline list inside a drawer** — the page owns one list (`useCrmPipelines`) and drawers receive it.
