# Packages Module - ERP Integration

## Overview

The ERP Packages module connects the Explore Wings ERP console (`erpfrontend` + `erpnestbackend`) to the travel catalogue stored in the shared Neon PostgreSQL database. It provides package browsing, debounced search, category filtering, pagination, package creation and editing, image management, and package deletion.

Backend module: `erpnestbackend/src/packages`
Frontend feature: `erpfrontend/src/packages`

---

## Backend (`erpnestbackend`)

### Module wiring

Registered in `src/app.module.ts`:

- `PackagesModule` imports `JwtModule` and is guarded by `JwtGuard`.

### Schema

File: `src/schema/packages.ts`

Drizzle table: `tour_packages`

Important fields:
- `id` (integer, primary key)
- `location`
- `description`
- `category`
- `total_days`
- `price`
- `ratings`
- `image1_id`, `image2_id`, `image3_id` (image-row IDs from `images`)
- `created_at`

### Service

File: `src/packages/packages.service.ts`

Methods:
- `categories()`: returns distinct categories from `tour_packages`.
- `list(params)`:
  - Query params: `search`, `category`, `page`, `pageSize`.
  - Search searches `location` and `description` (case-insensitive).
  - Category filter is applied server-side (`category !== 'all'`).
  - Sorts by `created_at desc, id desc`.
  - Paginates with `limit/offset`.
  - Returns:
    - `items`
    - `total`
    - `page`
    - `pageSize`
    - `totalPages`
  - The list endpoint returns package data, including the signed first image URL as `image1`.
- `findOne(id)`: returns package details with signed `image1`, `image2`, and `image3` URLs.
- `create(dto)`: creates the package fields and returns the mapped package.
- `update(id, dto)`: updates editable text/numeric fields and returns refreshed package details.
- `assignImage(id, slot, file)`: uploads the file to Neon Object Storage, adds an `images` row, assigns its ID to the selected slot, and returns refreshed details.
- `clearImage(id, slot)`: clears one image slot and returns refreshed package details.
- `remove(id)`: deletes the package, checks whether its image rows are still used by other packages, then removes unshared objects from storage in parallel and deletes their image records. It returns cleanup warnings if an object or record could not be removed.

### Controller

File: `src/packages/packages.controller.ts`

Endpoints:
- `POST /rest/v1/packages` (`@Roles('superadmin')`)
- `GET /rest/v1/packages/categories`
- `GET /rest/v1/packages/:id`
- `GET /rest/v1/packages?search=...&category=...&page=...&limit=...`
- `PATCH /rest/v1/packages/:id` (`@Roles('superadmin')`)
- `DELETE /rest/v1/packages/:id` (`@Roles('superadmin')`)
- `POST /rest/v1/packages/:id/images/:slot` (`@Roles('superadmin')`, multipart `file`, maximum size 10 MB)
- `DELETE /rest/v1/packages/:id/images/:slot` (`@Roles('superadmin')`)

All endpoints are JWT-guarded. Creating, editing, deleting packages, and uploading/removing package images are superadmin-only.

---

## Frontend (`erpfrontend`)

### Folder structure

- `src/packages/pages/packages.jsx`
- `src/packages/components/package-card.jsx`
- `src/packages/components/packages-drawer.jsx`
- `src/packages/components/add-package-drawer.jsx`
- `src/packages/components/package-category-tabs.jsx`
- `src/packages/components/footer.jsx`
- `src/packages/category-options.js`
- `src/packages/api.js`

Supporting appcomponents:
- `src/appcomponents/loader.jsx`
- `src/appcomponents/select.jsx`
- `src/appcomponents/page-bar.jsx`
- `src/appcomponents/search-modal.jsx`

### API helpers

File: `src/packages/api.js`

- `fetchPackages(token, params)` -> list endpoint
- `fetchPackageCategories(token)` -> categories endpoint
- `fetchPackage(token, id)` -> detail endpoint
- `createPackage(token, payload)` -> POST /packages
- `updatePackage(token, id, payload)` -> PATCH /packages/:id
- `deletePackage(token, id)` -> DELETE /packages/:id
- `uploadPackageImage(token, id, slot, file)` -> POST multipart upload
- `deletePackageImage(token, id, slot)` -> DELETE image slot
- JSON requests use shared response/error handling; image uploads use `FormData` without setting a JSON content type.

### Packages page

File: `src/packages/pages/packages.jsx`

Features:
- The search, create and category-filter buttons are grouped on the right, in that order, in the shared `PageBar` (a fixed white strip under the header on phones).
- The search button opens the shared `SearchModal`: server-side search over location and description, debounced by `300ms`, 20 results per page. Picking a result opens the package drawer. There is no search field on the page, and searching never changes the list behind it.
- Search covers **every category**, even when the list is filtered. Deleting a package found that way only lowers the result count when it belongs to the filtered category.
- Server-side category filtering and pagination with `20` items per page. The filter includes existing database categories and always offers Kerala.
- Package cards scroll within the page while the pagination footer remains visible; the footer is an extracted `PackageFooter` component, shared with Resorts and Clients and more compact below `md`.
- Loading, empty, and error states. The loading indicator does not render inside a white card.
- Creating and editing updates the current list; deleting removes the package and adjusts the result count/page.
- Opens the package drawer from "View".

### Package card

File: `src/packages/components/package-card.jsx`

Features:
- Shows only the first signed image as cover.
- Shows location, category, price, and a "View" button.
- Compact vertical spacing and success-green price text.

### Add Package drawer

File: `src/packages/components/add-package-drawer.jsx`

Features:
- Opens as a right-side drawer below the ERP top bar and is rendered through a portal.
- Blurs the page behind the drawer without adding a dark overlay.
- Captures location, description, category, duration, price, rating, and up to three optional image files.
- Category is selected from shared tab-style options: International, NorthEast, and Kerala. International is selected by default for each new package.
- Displays selected images as full-width previews in vertically stacked slots, with Change and Remove controls. Local preview object URLs are revoked when no longer used.
- Creates the package first, then uploads selected files to image slots 1–3.
- If an image upload fails after creation, retains the created package ID and lets the user retry uploads without creating a duplicate package.
- Remove clears the selected file and preview; if the slot has already been uploaded, it also removes that image from the package.
- Keeps the form scrollable with the action buttons fixed at the bottom.
- Closes with Escape, browser back, or the close/cancel controls.

### Package details drawer

File: `src/packages/components/packages-drawer.jsx`

Features:
- Slides from the right below the top bar and is rendered through a portal.
- Blurs the page behind the drawer without adding a dark overlay.
- Fetches full details from `GET /packages/:id`.
- Loading state using the shared `Loader` while details load.
- Uses the fixed “Package details” header; package location appears in the content beneath the image carousel.
- Shows an image carousel with left/right navigation buttons and `1 / N` counter.
- Shows category, duration, rating, and description, with the package price in the footer.
- In view mode, the footer shows the price aligned to the right in green (`PRICE : INR <amount>`); it does not show a Close button.
- Supports inline edit:
  - location, description, category, days, price, rating
  - category uses the same tab-style options as the Add Package drawer
  - image slot upload/replace and removal
  - empty image slots use a standardized fixed-height placeholder
  - successful PATCH response updates both drawer and list state, with toast feedback
- In edit mode, the price remains among the editable fields and the footer contains only Cancel (grey) and Save changes.
- The red trash button with a white icon appears immediately left of Edit. Delete requires confirmation; on success the details drawer closes and the list/pagination update.
- Closes with Escape, browser back, and close button.

### Package image storage and deletion

- `tour_packages.image1_id`, `image2_id`, and `image3_id` store references to rows in `images`; image objects are stored in Neon S3-compatible Object Storage and exposed as presigned URLs.
- Package deletion removes the package, checks whether its image IDs are still referenced by other packages, and preserves shared assets.
- Unshared object deletions run in parallel. Successfully removed objects have their image metadata deleted; storage or metadata cleanup failures are returned as warnings for the UI to report.
- Creating, editing, deleting packages, and managing image slots are superadmin-only operations.

### Custom appcomponents

- `src/appcomponents/select.jsx`: reusable styled dropdown
- `src/appcomponents/loader.jsx`: reusable dot-spinner loader
- `src/appcomponents/toast.jsx`: bottom-center toast
- `src/appcomponents/alert.jsx`: reusable confirmation dialog
- `src/appcomponents/tooltip.jsx`: cursor-following tooltip
- `src/appcomponents/search-modal.jsx`: server-side search window shared with Clients and Resorts
- `src/appcomponents/page-bar.jsx`: top row of controls shared by the list pages

---

## Styling notes

- Brand orange: `#cc785c`
- Accent: `#c2410c`
- Ink: `#1b1a18`
- Ground: `#f4f3f1`
- Surface: `#ffffff`
- Muted text: `#5f5b55`
- IBM Plex Sans font
- Sharp/refined `rounded-xs` for many action controls
- Neutral `border` utilities with `--ew-line` for most surfaces

---

## Notes

- Legacy Supabase image URL columns were removed from `tour_packages`; image URLs are now presigned Neon S3 URLs returned from `image1_id/image2_id/image3_id`.
- Images can now be replaced/removed directly through `POST/DELETE /rest/v1/packages/:id/images/:slot`.
- `menu:packages` is part of the access system and can be restricted per user.
- Package creation uses a dedicated drawer; the drawers and list use shared app components such as Loader, Toast, Alert, Select, and Tooltip.
