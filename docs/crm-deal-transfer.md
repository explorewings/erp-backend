# CRM — Deal Transfer (WI-2 Move · WI-3 Add to another pipeline)

_Split out of [`crm-plan.md`](crm-plan.md) on 2026-11-18. This file is the single source of truth for **moving deals and adding them to another pipeline**: decisions, backend and UI behavior, acceptance criteria and definition of done. Owners on arrival follow the target pipeline's rule, which is specified in [`crm-deal-assignments.md`](crm-deal-assignments.md) (references **D1.x**). The product contract (invariants, access rules) stays in `crm-plan.md`; the dated change history stays in its Part 7._

**Where it lives in the app:** CRM → **Actions** → **Deal transfer** card for bulk operations, or a deal-card / board Select action for Move/Add; both open the right-side drawer (pipeline managers only).

**Status:** 🔶 bulk and single-deal transfer, board **Select** actions, card-menu actions and bulk deletion are implemented. Frontend and backend builds pass; **manual acceptance is pending**.

**At a glance**

| Concept | What it is | Where |
|---|---|---|
| Move | The same deal row is re-pointed to the target; the source pipeline loses it | `mode: 'move'` · **Move** tab |
| Add to another pipeline | The source deal stays; a **new** deal for the same client appears in the target | `mode: 'copy'` · **Add** tab |
| Selection | Individual cards or whole stages (every deal in them, not just the cards loaded on the board) | board Select mode |
| Landing stage | Picked inside the chosen target pipeline; default = its first stage | drawer step 3 |
| Owners on arrival | Both single and bulk transfers always use the target pipeline's rule | D2.4 / D2.6 |
| Duplicates | A client already in the target is skipped and reported; the rest proceed | D2.7 |
| Chunks | ≤ 100 deal ids per request, with progress | transfer and bulk-delete endpoints |

---

## Names — use exactly these

| Term | Meaning | Code / API | UI label |
|---|---|---|---|
| **Move** | the same deal row is re-pointed; the source pipeline loses it | `mode: 'move'` | **Move** (drawer tab) · **Move to pipeline** (card menu / Select actions) |
| **Add to another pipeline** (the roadmap's *Add leads*) | the source deal stays; a **new** deal appears in the target | `mode: 'copy'` | **Add** (drawer tab) · **Add to another pipeline** (card menu / Select actions) |

Never write "copy" in user-facing strings, and never write "add leads" in code.

---

## Decisions

- D2.1 — **Move** = the same deal row is re-pointed to the target pipeline + landing stage; the source pipeline no longer contains it. Always by **deal id**.
- D2.2 — **Add to another pipeline** = a **new** deal row for the same client in the target; the source row is untouched.
- D2.3 — The **landing stage** is user-selectable; default = the target pipeline's first stage.
- D2.4 — **All transfers** use the target pipeline's assignment rule; the source owner and source access list do not carry across.
- D2.5 — A `creator` or `manual` target always leaves transferred deals **unassigned**. The target's Creator rule is not applied to transfers, and there is no "keep current owner" override.
- D2.6 — **Round robin / single user transfers.** Both single and bulk transfers assign through `chooseAssignees` when the target uses `round_robin` or `single_user`; if no eligible owner exists, the deal remains unassigned. `creator` and `manual` targets always leave transferred deals unassigned. `assignment_source` is the target's method when an owner is set, otherwise `NULL` (D1.6). _(Changed 2026-12-06; earlier single transfers allowed owner overrides.)_
- D2.7 — **Duplicates** by `client_id` in the target (invariant I1 — one deal per client per pipeline). Bulk → **skip and report**, the rest of the chunk proceeds. Single → `409`.
- D2.8 — Managers of **both** pipelines only (`403` otherwise); the drawer lists only targets the user manages. Source and target must be visible (`404`). Mixed source pipelines in one call → `400`. Same pipeline as target → `400` for both modes (Move: "already in"; Add: "already in this pipeline").
- D2.9 — The UI is a **3-step right-side drawer**: (1) selection method — *by stage* (enabled) / *by fields* (disabled, "Coming soon"), (2) stages with their deal counts (multi-select), (3) **Add** / **Move** tabs + target pipeline, which expands to list its stages for the landing stage. Every step gates **Next** and guides the user; do not merge or remove steps.
- D2.10 — `created_by` (provenance, I8) is unchanged on a Move; Add to another pipeline sets `created_by` = actor.
- D2.11 — **Selection covers every deal in the chosen stages**, not only the cards loaded on the board. The board is paged (100 per stage), so the drawer takes per-stage **counts** from `GET /crm/pipelines/:id/board` and the **deal ids** from `GET /crm/pipelines/:id/deal-ids?stageIds=` at submit time. _(2026-11-18.)_
- D2.12 — **Round trips are bounded.** Move writes **one `UPDATE` per distinct owner** (1 for manual/creator targets, one per user for round robin), never one per deal; Add to another pipeline is one multi-row `INSERT`. _(2026-11-18 — a per-deal loop made a 97-deal move take ~16 s at Neon's ~170 ms round trip.)_
- D2.13 — Logging: no new log actions (WI-4). Add to another pipeline keeps writing the client log's `added_to_pipeline`, in one insert, like bulk add.

---

## As built — transfer, selection and deletion

### Backend
| File | What |
|---|---|
| `src/crm/dto/transfer-deals.dto.ts` | `{ mode: 'move' \| 'copy', dealIds: 1–100 unique positive ints, targetPipelineId, targetStageId? }` |
| `src/crm/dto/transfer-deal.dto.ts` | Single-deal DTO with `mode` and target pipeline/stage; ownership always follows the target rule |
| `src/crm/dto/delete-deals.dto.ts` | `{ pipelineId, dealIds }`, 1–100 unique positive deal ids |
| `src/crm/crm-deals.controller.ts` | Bulk and single transfer routes are super-role only; `POST /crm/deals/delete` is scoped to a visible pipeline; `GET /crm/pipelines/:id/deal-ids?stageIds=` is available to pipeline viewers |
| `src/crm/crm-deals.service.ts` | Bulk/single transfer, `removeDeals`, and `listDealIdsByStages` |

`transferDeals`, per chunk:
1. Load the deals with their clients; all must share one source pipeline (`400`); ids not found → `missingCount`.
2. Check visibility of target **and** source in parallel (`404`); Move into the same pipeline → `400`.
3. One transaction: lock pipeline rows **ascending** → deal rows **ascending** → the target's stage rows (`FOR UPDATE`; deadlock-free against `deleteStage`).
4. Landing stage: `targetStageId` must belong to the target (`400`), else the first stage; no stages → `400`.
5. Skip clients already in the target (`skippedDuplicates: [{ dealId, clientName }]`).
6. Owners (D2.6): `chooseAssignees` once for the chunk when the target rule is `round_robin` / `single_user`, else all `null`.
7. Move → one `UPDATE … WHERE id IN (…) RETURNING` per distinct owner (D2.12). Add → one multi-row `INSERT … ON CONFLICT DO NOTHING RETURNING` + one `added_to_pipeline` client-log insert.
8. Unique violation that slips past step 5 → `409` "A client in this batch is already in the target pipeline. Try again."

Response: `{ mode, counts: { movedCount } | { copiedCount }, skippedDuplicates, missingCount, unassignedCount, deals }` — `counts` holds exactly one field, chosen by `mode`.

Single transfer: `POST /crm/deals/:dealId/transfer` accepts `{ mode, targetPipelineId, targetStageId? }` and returns `{ deal, sourceDealId? }`; `sourceDealId` is returned for Add, not Move. A duplicate target client returns `409`. The owner is always determined by the target rule: Round robin / Single user assign through the shared engine; Creator / Manual leave it unassigned.

Bulk delete: `POST /crm/deals/delete` with `{ pipelineId, dealIds }` → `{ deletedCount, missingCount }`. Deals outside that pipeline are not deleted; client records are untouched. The UI sends chunks of at most 100 ids and resumes from the failed chunk.

`GET /crm/pipelines/:id/deal-ids?stageIds=1,2` → `{ ids }` (ascending), 1–100 stage ids, invisible pipeline → `404`, bad input → `400`.

### Frontend
| File | What |
|---|---|
| `src/crm/components/deal-transfer-drawer.jsx` | the drawer (below) |
| `src/crm/api.js` | `transferCrmDeal`, `transferCrmDeals`, `deleteCrmDeals`, `fetchCrmDealIds`, `fetchCrmBoard` |
| `src/crm/pages/crm.jsx` | Actions → **Deal transfer** card; Select mode, stage selection, actions menu and chunked deletion; opens transfer drawer for single or selected deals |
| `src/crm/components/kanban-board.jsx` / `crm-card.jsx` | Stage selection, click-to-select cards, and card-menu Move/Add actions |

Drawer layout (matches the other CRM drawers, 2026-11-18):
- **Header** — 56px, `LuArrowRightLeft` + "Deal transfer" + the source pipeline's tag + close (disabled while running).
- **Steps strip** under the header — labelled **Select · Stages · Destination**; done steps show a check, the current one is filled orange.
- **Step 1** "How to select deals" — radio cards; *Select by fields* disabled with a "Coming soon" badge.
- **Step 2** "Choose stages" — checkbox rows with each stage's deal count (from the server), **Select all** / **Clear**; empty stages disabled; a count-load error shows inline.
- **Step 3** "Destination" — **Add** / **Move** tabs with a one-line explanation, then target pipelines as radio rows; the chosen one expands to its stages as a radio list (**Land in stage**, first stage preselected). Transferred deals start unassigned unless the target uses Round robin or Single user (the note sits under the destination heading since the 2026-12 copy rework).
- **Footer** — "N deals selected" (step 1: "N stages in …") on the left; Cancel/Back (always Cancel when the deals were chosen on the board) and Next / **Add N deals** / **Move N deals** on the right.
- **Running** — ids fetched for the chosen stages, then chunks of 100; the progress bar scrolls into view ("Transferring X of Y deals…"); Escape and close are blocked; a failure shows "Stopped after N deals" + the error. The destination then locks and the button becomes **Move remaining N deals**, which continues from the chunk that failed (if the reply was lost, a Move first checks which deals already left). Closing instead reloads the board and drops the moved deals from the selection. _(2026-12-12.)_
- **Result** — centred: an orange tick, "Moved N deals" / "Added N deals", "Now in" / "Added to" + the target's tag, then a bordered list of notes (left unassigned, skipped duplicates with names, deals that no longer existed); **Done** closes.

---

## UI behavior

### Single-deal transfer
**DTO** `dto/transfer-deal.dto.ts`:
```ts
{ mode: 'move' | 'copy',
  targetPipelineId: number,
  targetStageId?: number }                      // default = target's first stage
```
**Endpoint** `POST /crm/deals/:dealId/transfer` → `{ deal, sourceDealId? }` — `deal` is the deal in its new home; `sourceDealId` only for Add (a Move keeps the id).

Same service and assignment behavior as bulk with a one-item list, except: deal not found → `404`; duplicate → `409` "This client is already in the target pipeline."

### Board Select actions (WI-2 / WI-3)
In Select mode, clicking a card toggles it: a selected card gets an orange outline and tint, with no checkbox, and **View** still opens the details (cards don't drag while selecting), **Select all** per stage (all deals in the stage, via `deal-ids`, not only loaded cards), and a dropdown trigger labelled **(N) Select** with **Move to pipeline**, **Add to another pipeline**, **Delete**, and **Cancel selection** in its footer. Pipeline switches and leaving Select mode clear the selection. In-flight stage selections are ignored if the pipeline or selection mode changes, and bulk actions wait until pending stage selections finish. Transfers reuse the bulk endpoint (chunks of 100); deletion uses `POST /crm/deals/delete` in chunks of 100 with confirmation, progress, and retry from the failed chunk.

### Card menu
`crm-card.jsx` **Move to pipeline** / **Add to another pipeline** call `onRequestTransferDeal(deal, 'move' | 'copy')`, threaded through `kanban-board.jsx` to `crm.jsx`. Actions are shown to the pipeline's managers. Single and bulk flows use the target's rule; the final Destination step displays an alert explaining whether deals will be unassigned (Creator / Manual) or reassigned by Round robin / Single user.

---

## Acceptance criteria
- [ ] (WI-2) Moving deals removes them from the source board and shows them on the target board at the chosen landing stage.
- [ ] (WI-3) Add to another pipeline leaves the source cards untouched and creates new deals in the target at the chosen stage; `created_by` = actor; the client History shows `added_to_pipeline`.
- [ ] (both) Selecting a stage transfers **every** deal in it, including deals beyond the first 100 loaded on the board (D2.11).
- [ ] (both) A client already in the target is skipped and named in the result; the rest of the chunk proceeds.
- [ ] (both) Owners: a `round_robin` / `single_user` target assigns them and sets `assignment_source`; `creator` / `manual` targets leave them unassigned, and the result says how many.
- [ ] (both) A stage from another pipeline → `400`; Move into the same pipeline → `400`; mixed source pipelines → `400`; non-managers → `403`; invisible pipelines → `404`.
- [ ] (both) A 100-deal Move takes a bounded number of statements (one per owner), not one per deal (D2.12).
- [ ] (both) While running, the drawer cannot be closed; the progress bar is in view; a failure shows how many were transferred before it stopped.
- [ ] (single + bulk) Target Creator / Manual always leaves deals unassigned regardless of source owner or access; Round robin / Single user assigns using the target rule.
- [ ] (final step) The assignment alert matches the selected target pipeline's rule for both single and bulk operations.
- [ ] (Select toolbar) "Select all in stage" includes unloaded deals; selection clears on pipeline switch and after a transfer.
- [ ] (bulk delete) only deals in the specified visible pipeline are removed; clients remain; failure reports progress and can resume from the failed chunk.

## Definition of done
Backend build and frontend build/lint pass. Manual verification of the acceptance criteria above is still pending.
