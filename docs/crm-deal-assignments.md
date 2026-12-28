# CRM — Deal Assignments

_Split out of [`crm-plan.md`](crm-plan.md) on 2026-11-15. This file is the single source of truth for **who owns a deal**: the pipeline's rule for new deals, the bulk tools for existing deals, eligibility, assignment source and the Access users list. The product contract (invariants, access rules) and the other work items stay in `crm-plan.md`; the dated change history stays in its Part 7. How owners are set when deals are moved or added to another pipeline is in [`crm-deal-transfer.md`](crm-deal-transfer.md) (D2.6)._

**Where it lives in the app:** CRM → **Actions** → **Assign users** drawer → tabs **Access users** · **Deal assign**.

**At a glance**

| Concept | What it is | Where |
|---|---|---|
| Access users | Who can see and own deals in a pipeline (`crm_pipeline_users`); never super roles | Access users tab → Edit → Save |
| Eligible owner | Access user (or pipeline creator), active, with `menu:crm`, not a super role | `eligibleAssignees` |
| Rule for new deals | `round_robin` · `single_user` · `creator` · `manual` — applies only to deals added from now on | radio on each Deal assign card |
| Bulk tools | Share (round robin), Give (single user), per-user Unassign, Revert round robin — act on existing deals any time | inside the Round robin / Single user cards |
| Assignment source | `crm_deals.assignment_source` — how the current owner was assigned | set by every assignment write |

## Engine behaviour (`crm-assignment.service.ts`)

- **Eligible owners** = `crm_pipeline_users` ∪ pipeline creator, **active**, with `menu:crm`, never super roles (if no `menu:crm` item exists, nobody is eligible).
- The **rule** (`chooseAssignees`) runs only when deals are added; the **tools** (`distributeUnassigned`, `unassignBySource`) run on demand with their own method. Both use `pickOwners`.
- `round_robin` — stable user-id order, cursor persisted on `crm_pipelines.round_robin_cursor`, updated under the pipeline row lock.
- `creator` — the adding user if eligible, else unassigned. `manual` — unassigned.
- `single_user` — the chosen user if eligible, else unassigned.
- Every write sets `assignment_source` (D1.6). No eligible owner → the deal stays unassigned.

---

## Specification — WI-1 · rule for new deals + bulk tools ✅ built (2026-11-15) · manual verification pending

**Goal.** Actions → Assign users → **Deal assign** lets a super admin (1) choose the pipeline's **rule for new deals** and (2) assign, unassign and revert **existing** deals in bulk with per-method tools — independently of each other.

### Decisions (locked)
- D1.1 — **Rule ≠ tools.** The pipeline's **rule** only decides who owns deals added from now on (Add deal, bulk add from Clients). Changing it never moves or clears existing owners. **Bulk tools** act on existing deals whenever used, whatever the rule. _(Real businesses distribute an import one way, then route incoming deals another — e.g. round robin the 500 imported, then single user for new ones.)_
- D1.2 — Four rules: **`round_robin`**, **`single_user`**, **`creator`**, **`manual`**; default `creator`. History: `creator_manual` split (migration `0022`); `least_loaded` scrapped for `single_user` (`0023`).
- D1.3 — **Round robin** gives each deal to the next eligible user in stable user-id order; cursor persisted on `crm_pipelines.round_robin_cursor` (shared by the rule and the *Share* tool) and reset to 0 when the rule switches to round robin.
- D1.4 — **Single user** rule sends every new deal to `crm_pipelines.deal_assignment_user_id`; it must be eligible when saved (`400`). If that user later becomes ineligible, new deals stay unassigned and the card warns. Removing them from the access list (Save) switches the rule to `manual`. Choosing another rule clears the target. Deleting the target user (Settings → Users) also switches the rule to `manual`.
- D1.5 — **Creator** = the person who adds the deal owns it (if eligible, else unassigned). **Manual** = new deals stay unassigned; owners are picked by hand in the deal drawer.
- D1.6 — **Assignment source.** Every deal records how its current owner was assigned: `crm_deals.assignment_source` = `round_robin` | `single_user` | `creator` (rule or tool that assigned it) or `manual` (picked in the deal drawer); `NULL` when unassigned. Per-user **Unassign** in both cards offers two scopes (2026-11-16): **this card's method** (e.g. "Round-robin deals (125)") or **All deals** (every deal the user owns in the pipeline, whatever its source). The menu always shows both options; an option is disabled when it removes nothing or the same deals as the other. **Revert round robin** only touches round-robin deals. WI-4 logs reuse these values.
- D1.7 — **Bulk tools** (existing deals):
  - Round robin → **Share N deals** (unassigned deals shared equally), per-user **Unassign**, **Revert round robin** (all round-robin deals).
  - Single user → pick a user → **Give N deals to X**; per-user **Unassign** (single-user deals or all deals).
  - All run in chunks of 100 with progress (assign: in the card; per-user unassign: under that user's row; revert: in the alert).
- D1.8 — **Eligible owners** = pipeline members ∪ pipeline creator, active, with `menu:crm`, **excluding super roles**. Superadmin/superuser see every pipeline and configure assignment but never own deals and never sit in an access list (migration `0025`). Every rule, tool and the deal drawer picks only from eligible owners.
- D1.9 — **One engine** (`CrmAssignmentService.pickOwners`): the rule path (`chooseAssignees` → pipeline's method) and the tools (explicit method/user) share it.
- D1.10 — **No locks.** The rule can change at any time; several sources may coexist in one pipeline (each card shows only its own). _(A "one bulk rule at a time" lock was built and removed on 2026-11-14 — see history.)_
- D1.11 — Saving the rule and every tool and the overview are for **pipeline managers only** — super roles and admins on the pipeline (`403`; `404` when the pipeline is hidden).
- D1.12 — **Future (not built):** a pipeline filter such as *"Do not assign deals to admins"*. Undecided.
- D1.14 — (2026-12-29) **Bookings follow the deal's owner.** Every tool here (Share, Give, Unassign, Revert), the deal drawer's owner change, removing a member in Access users, Transfer › Move and deactivating/deleting a user move that deal's bookings to the new owner (or leave them unassigned) in the same transaction, with an `assigned` entry in the booking's History and its calendar event following. Code: `followDealOwners` in `src/bookings/booking-deal-owner.ts`.
- D1.15 — (2026-12-29) The Access users tab is a checklist: members checked, then everyone with CRM access, searched and paged on the server (50, **Load more**), via `GET /crm/pipelines/:id/users/options`. Save enables only after a change. Admins see only their own deals on the board (crm-plan.md D1c.8); these tools still act on the whole pipeline.
- D1.13 — WI-1 itself writes no logs. A history of every drawer action is **WI-1b** (pipeline assignment history, `crm-plan.md`); client/deal logs are WI-4.

**Open questions that affect assignment** (tracked in `crm-plan.md` Part 5): **Q15** and **Q16** were decided on 2026-12-12; only losing CRM menu access is still open.

### Schema
- `0022_crm_assignment_rules.sql` — `creator_manual` → `creator`, default `creator`; partial index on unassigned deals.
- `0023_crm_single_user_rule.sql` — `crm_pipelines.deal_assignment_user_id` (FK users, set null); rule constraint `IN ('round_robin','single_user','creator','manual')`.
- `0024_crm_deal_assignment_source.sql` — `crm_deals.assignment_source` (check: null or one of the four), partial index `(pipeline_id, assignment_source) WHERE assigned_user_id IS NOT NULL`.
- `0025_crm_exclude_super_roles.sql` — unassigned deals owned by super roles, reset super-role single-user targets to `manual`, removed super roles from every access list.
- `crm/crm-assignment.ts` (dependency-free constants + types — it must never import services, because `schema/crm.ts` imports it): `CRM_DEAL_ASSIGNMENT_METHODS`, `CRM_DISTRIBUTABLE_METHODS = ['round_robin','single_user']`, `CRM_DISTRIBUTE_CHUNK_SIZE = 100`.

### Backend (built)

**`crm/crm-assignment.service.ts`**

```ts
eligibleAssignees(tx, pipelineId, creatorId)               // D1.8, ordered by user id
chooseAssignees(tx, pipeline, adderId, count)              // rule path → pickOwners(pipeline.method, pipeline target)
pickOwners(tx, pipeline, method, singleUserId, adderId, n) // the engine (private); caller holds the pipeline row lock
lockPipeline(tx, pipelineId)                               // SELECT … FOR UPDATE
getOverview(pipelineId, user)
updateRule(pipelineId, method, userId, user)               // single_user validation, RR cursor reset
distributeUnassigned(pipelineId, method, userId, user)     // tool: ≤ 100 oldest unassigned deals, by `method`
unassignBySource(pipelineId, source, ownerId, user)        // tool: ≤ 100 deals of `source` (optionally one owner)
```

**`crm/crm-assignment.controller.ts`** (all under `menu:crm`)

| Method | Path | Who | Body → Response |
|---|---|---|---|
| GET | `/crm/pipelines/:id/assignment` | pipeline viewers | → `{ pipelineId, method, total, assigned, unassigned, assignedBySource: { round_robin, single_user, creator, manual, unknown }, users: [{ userId, username, role, dealCount }], singleUserId, singleUsername, singleUserEligible, singleUserOwners, roundRobinOwners, chunkSize }` — `*Owners` = `[{ userId, username, dealCount, eligible }]`, including owners who lost access |
| PATCH | `/crm/pipelines/:id/deal-assignment` | managers | `{ method, userId? }` (`userId` for `single_user`) → overview. Rule only. |
| POST | `/crm/pipelines/:id/assignments/distribute` | managers | `{ method: 'round_robin' \| 'single_user', userId? }` → `{ method, assignedCount, remaining, assignments }`. Never reads or changes the rule. |
| POST | `/crm/pipelines/:id/assignments/unassign` | managers | `{ source?, userId?, runId? }` — `source` required unless `userId` is given; `userId` without `source` = all of that user's deals → `{ source, userId, unassignedCount, remaining }` |

- Each tool call is one short transaction: lock the pipeline row, lock the chunk (`FOR UPDATE`, oldest first), write. The client loops until `remaining = 0`; `assignedCount = 0` with `remaining > 0` = nobody can receive them (readable error).
- Writers of `assignment_source`: Add deal / bulk add → the rule (when an owner is picked); distribute → its `method`; deal drawer → `manual`; every unassign (drawer, tools, access-list removal, user delete) → `NULL`.

### Frontend (built)

**`components/assign-users-drawer.jsx`** — header holds the tabs **Access users** · **Deal assign** and the close button (no title). Closing is blocked with a toast *"Please wait until the action completes"* while anything is saving, assigning or unassigning (✕, Escape, browser back).

**`components/deal-assign-panel.jsx`** — tiles Total / Assigned / Unassigned, then four cards: **Round robin · Single user · Creator · Manual**.
- Each card's **radio = Use for new deals** → confirmation alert (*"… Existing deals keep their owners."*). The rule's card is outlined and badged **New deals** (single user adds the name); hovering its header shows *"New incoming deals are assigned by this rule"* / *"… go to X"*. Single user's radio opens the card so a user can be picked first.
- **Round robin** card (expandable): each user's round-robin deal count + bar + **Unassign** (progress under the row); **Share N deals**; footer with the summary and **Revert round robin**.
- **Single user** card (expandable): collapsible user list (total deals per user, *(Gets new deals)* on the target, *No access* badge, **Unassign** per row with progress under it). Picking a user offers **Give N deals to X** and **Use for new deals**.
- **Creator** / **Manual** cards: description only (no tools, not expandable).
- Only pipeline managers can open the drawer.

`api.js`: `fetchCrmAssignmentOverview`, `saveCrmAssignmentRule(token, id, method, userId?)`, `distributeCrmUnassignedDeals(token, id, method, userId?)`, `unassignCrmDealsBySource(token, id, source, userId?)`.

### Acceptance criteria (verify manually)
- [ ] Choosing each rule asks for confirmation, persists after reload and changes only who gets **new** deals; existing owners are untouched.
- [ ] *Share 500 deals* on test3 (4 users) runs in 5 chunks with progress and ends 125 each; the rule does not change.
- [ ] Round robin the 500, then set Single user → staff1 for new deals: the 500 stay shared, the next new deal goes to staff1, both cards show their own counts.
- [ ] Per-user Unassign: the method option clears only that method's deals, "All deals" clears every deal the user owns here; counts in the menu match what is removed; progress shows under the row in the card it was started from; Revert round robin clears only round-robin deals.
- [ ] *Give N deals to X* assigns every unassigned deal to X without changing the rule.
- [ ] Creator: a new deal added by an admin/staff member is theirs; one added by a super admin stays unassigned. Manual: new deals stay unassigned.
- [ ] No super role appears as an owner option anywhere (rules, tools, deal drawer, Add user, create-pipeline list); adding one via the API → `400`.
- [ ] Removing a user in Access users with deals shows the unassign popup; removing the single-user target switches the rule to Manual.
- [ ] The drawer cannot be closed while a tool is running (toast shown).
- [ ] Non-managers have no Assign users card and get `403` from every endpoint.

### Definition of done
✅ backend type-check / build · ✅ migrations `0022`–`0025` applied · ✅ frontend build + `npx oxlint` (no errors) · ⬜ checklist above verified manually.
