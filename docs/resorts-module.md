# Resorts Module - ERP Integration

## Overview

The ERP Resorts module manages resort listings in the shared Neon PostgreSQL database. The ERP has its own authenticated list and detail views, while the existing public website and its separate `nestbackend` resorts API remain unchanged.

Backend: `erpnestbackend/src/resorts`
Frontend: `erpfrontend/src/resorts`

Resorts do not have a category field. The editable resort fields are location, description, price, and rating.

## Backend

The module is registered in `erpnestbackend/src/app.module.ts` and uses the existing global JWT authentication, Drizzle database, and Neon Object Storage services.

### API

All routes are under `/rest/v1` and require a valid JWT. Create, update, delete, and image-slot operations are restricted to `superadmin`.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/rest/v1/resorts?search=&page=&limit=` | Search and paginate resort listings |
| `GET` | `/rest/v1/resorts/:id` | Retrieve one resort |
| `POST` | `/rest/v1/resorts` | Create a resort |
| `PATCH` | `/rest/v1/resorts/:id` | Update resort fields |
| `DELETE` | `/rest/v1/resorts/:id` | Delete a resort |
| `POST` | `/rest/v1/resorts/:id/images/:slot` | Upload or replace image slot 1–3 |
| `DELETE` | `/rest/v1/resorts/:id/images/:slot` | Remove image slot 1–3 |

List search matches location and description. Pagination defaults to page 1 and 20 items per page; the maximum page size is 50. The response has `items`, `total`, `page`, `pageSize`, and `totalPages`.

Create accepts required `location` and non-negative numeric `price`, with optional `description` and `ratings` from 0 to 5. Update accepts the same fields optionally. Image uploads use multipart field `file` and are limited to 10 MB.

### Data and storage

The `resorts` table stores location, description, numeric price and rating, and references up to three `images` rows via `image1_id`, `image2_id`, and `image3_id`. Responses contain signed image URLs rather than object keys.

When a resort is deleted, the service preserves images still referenced by another resort or a tour package. Unshared object deletion is parallelized; successfully removed objects have their image metadata deleted. Cleanup failures are returned as `cleanupWarnings`.

## Frontend

The ERP page is `erpfrontend/src/resorts/pages/resorts.jsx`. It follows the Packages page layout: search and create buttons in the shared `PageBar`, a three-column responsive card grid, internal card scrolling, and a persistent server-side pagination footer (20 items per page).

The search button opens the shared `appcomponents/search-modal.jsx`: server-side search over location and description, debounced by 300 ms, 20 results per page. Picking a result opens the detail drawer. The page itself has no search field.

- `components/resort-card.jsx`: cover image, location, description, price, and View action.
- `components/add-resorts.jsx`: right-side create drawer with location, description, price, rating, three optional image selectors, local previews, and retryable image uploads after resort creation.
- `components/resortsdetaildrawer.jsx`: detail and edit drawer with image carousel, image-slot upload/removal, edit fields, confirmed deletion, and price footer.
- Both drawers blur the page behind them without adding a dark overlay.
- `api.js`: authenticated requests to the ERP resorts endpoints.

The ERP route is `/erp/resorts`; the old scaffold page under `erplayout/pages` has been replaced by the Resorts feature page. The shared ERP layout gives Resorts the same constrained viewport and internal scrolling behavior as Packages.
