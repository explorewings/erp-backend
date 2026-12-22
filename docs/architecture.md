# Explore Wings - Architecture

> **Hosting update (22 Dec 2026):** the database and images moved from Neon to **Prisma Postgres**
> (Frankfurt, PostgreSQL 17) and **Prisma Object Store** (S3-compatible, endpoint `https://t3.storage.dev`,
> region `auto`). Neon was suspended after its free plan ran out of compute hours. Resorts (169) and
> packages (8) were re-imported from the original Supabase data, with their 530 images; the other ERP
> data was test data and was not carried over. Both backends use the direct connection string
> (`db.prisma.io`), because the background jobs use session advisory locks that the pooled
> connection does not keep. The sections below describe the original Supabase-to-Neon move and still
> apply to the schema and storage design; read "Neon" in them as the hosting provider at the time.

## Overview

This document describes the new architecture implemented during the Supabase to Neon migration. All resorts (169) and tour packages (8) with their images (531) have been migrated from Supabase to Neon's S3-compatible Object Storage.

---

## Database Schema

### Neon PostgreSQL Database

**Platform**: Neon PostgreSQL (serverless Postgres).

**Connection**: read from the environment. Two connection strings are used — a pooled one for the
application (`DATABASE_URL`) and an unpooled direct one for migrations (`DATABASE_URL_UNPOOLED`).
Set both in the local `.env` / deployment secrets; they are never committed to this document.

### `resorts` Table

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER | Primary key (sequential Neon ID) |
| location | TEXT | Resort name |
| description | TEXT | Detailed description |
| price | BIGINT | Price in Indian Rupees |
| ratings | REAL | Average rating (0-5) |
| image1_id | INTEGER | FK to `images.id` for primary image |
| image2_id | INTEGER | FK to `images.id` for secondary image |
| image3_id | INTEGER | FK to `images.id` for tertiary image |
| created_at | TIMESTAMP | Creation timestamp |

### `tour_packages` Table

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER | Primary key (sequential Neon ID) |
| location | TEXT | Package destination/name |
| description | TEXT | Package description |
| category | TEXT | Package category |
| total_days | INTEGER | Duration in days |
| price | BIGINT | Price in Indian Rupees |
| ratings | REAL | Average rating (0-5) |
| image1_id | INTEGER | FK to `images.id` |
| image2_id | INTEGER | FK to `images.id` |
| image3_id | INTEGER | FK to `images.id` |
| created_at | TIMESTAMP | Creation timestamp |

### `images` Table

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER | Primary key (sequential Neon ID) |
| key | TEXT | S3 object key (e.g., `resorts/{uuid}/1.jpg`) |
| mime | TEXT | MIME type (e.g., `image/jpeg`) |
| size | BIGINT | File size in bytes |
| created_at | TIMESTAMP | Upload timestamp |

---

## S3-Compatible Object Storage (Neon)

**Platform**: Neon S3-compatible Object Storage.

**Endpoint**: `AWS_ENDPOINT_URL_S3` — the bucket's storage endpoint, supplied by Neon per project.

**Region**: `AWS_REGION` — the bucket's region, supplied by Neon per project.

**Credentials**: generated in the Neon dashboard. The access key ID and secret access key are issued
per project; store them in the backend's environment/secret manager and never in source control.

| Variable | Value |
|----------|-------|
| `AWS_ACCESS_KEY_ID` | *(set via environment — not committed)* |
| `AWS_SECRET_ACCESS_KEY` | *(set via environment — not committed)* |

**Bucket Name**: set by `S3_BUCKET` (was `assets` on Neon; the Prisma bucket has a generated name). Each `images` row stores the bucket it lives in.

---

## Backend Architecture

### Environment Variables (`nestbackend/.env`)

The catalogue API connects to **Neon PostgreSQL** for data and **Neon S3-compatible Object Storage**
for images. All connection details and credentials come from the environment; the checklist below
lists the keys, not their values.

```env
DATABASE_URL=<Prisma Postgres direct connection string>
DATABASE_URL_UNPOOLED=<same direct connection string>
PORT=3000

AWS_ENDPOINT_URL_S3=https://t3.storage.dev
AWS_ACCESS_KEY_ID=<Prisma bucket access key>
AWS_SECRET_ACCESS_KEY=<Prisma bucket secret key>
AWS_REGION=auto
S3_BUCKET=<Prisma bucket name>
```

Store these in `.env` locally and in the deployment platform's secret manager — never in the repo.
Rotating them requires no code change, only an environment update and a restart.

### Service Layer

#### `StorageService` (`src/storage/storage.service.ts`)

- **`upload()`**: Stores files in Neon S3 bucket with proper Content-Type
- **`signGetUrl()`**: Generates presigned URLs with 7-day expiry for image retrieval
- Uses `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`

#### `ResortsService` (`src/resorts/resorts.service.ts`)

- Fetches resorts with `image*_id` FKs
- Queries `images` table for S3 keys
- Returns presigned URLs via `StorageService.signGetUrl()`

#### `PackagesService` (`src/packages/packages.service.ts`)

- Same pattern as `ResortsService` for tour packages

---

## API Endpoints

All routes prefix: `/rest/v1`

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | Health check |
| `/resorts` | GET | List all resorts with signed image URLs |
| `/resorts/:id` | GET | Get resort by ID with signed images |
| `/tour_packages` | GET | List all packages with signed image URLs |
| `/tour_packages/:id` | GET | Get package by ID with signed images |

**Example Response** (`GET /rest/v1/resorts/24`):
```json
{
  "id": 24,
  "location": "Munnar - Star Emirates Luxury Resort And Spa",
  "description": "...",
  "price": 3000,
  "ratings": 4.5,
  "image1": "https://.../assets/resorts/87cd74a7-4566-4cae-9f80-76b8d11c89c3/1.avif?X-Amz-...",
  "image2": "https://.../assets/resorts/87cd74a7-4566-4cae-9f80-76b8d11c89c3/2.avif?X-Amz-...",
  "image3": "https://.../assets/resorts/87cd74a7-4566-4cae-9f80-76b8d11c89c3/3.avif?X-Amz-...",
  "created_at": "2025-08-01T07:46:43.081Z"
}
```

---

## Image URL Generation Flow

1. Backend receives request for resorts/packages
2. Extracts `image1_id`, `image2_id`, `image3_id` from each row
3. Queries `images` table with `id IN (...)` to fetch S3 keys
4. For each unique S3 key, calls `StorageService.signGetUrl(key)`:
   - Creates `GetObjectCommand({ Bucket: 'assets', Key: key })`
   - Presigned URL with 604800 seconds (7 days) expiry
   - Caches signed URL in memory until expiry
5. Returns resort/package objects with `image1`, `image2`, `image3` URLs

---

## Frontend Compatibility

**Zero frontend changes required!**

- `Resorts.jsx`, `Packages.jsx` continue to use `resort.image1`, `resort.image2`, `resort.image3`
- Services return the same structure as before — URL strings
- Images render correctly in `<img src={image1} />` tags

---

## Data Migration Details

### From Supabase to Neon

| Entity | Count | Status |
|--------|-------|--------|
| Resorts | 169 | ✓ Migrated |
| Tour Packages | 8 | ✓ Migrated |
| Images | 531 | ✓ Uploaded to S3 |
| Malformed URLs | 1 | Skipped (invalid Supabase URL) |

### UUID Structure

Images are stored with UUID-based keys:
```
resorts/{UUID}/1.jpg
resorts/{UUID}/2.jpg
resorts/{UUID}/3.jpg
packages/{UUID}/1.jpg
packages/{UUID}/2.jpg
packages/{UUID}/3.jpg
```

Example:
```
resorts/87cd74a7-4566-4cae-9f80-76b8d11c89c3/1.avif
```

### Presigned URLs

- **Expiry**: 7 days (604800 seconds)
- **Method**: GET only
- **Signature**: AWS4-HMAC-SHA256
- **Host**: the Neon S3 endpoint host (from `AWS_ENDPOINT_URL_S3`)

---

## Security Considerations

1. **S3 Access**: the bucket is **not public-read**. All images require presigned URLs.
2. **URL Exposure**: Presigned URLs contain signed credentials and should not be logged.
3. **Backend Trust**: Image URLs are minted server-side only; never expose S3 credentials to frontend.
4. **Rate Limiting**: Consider implementing rate limiting for presigned URL generation.

---

## Monitoring & Logs

### Backend Logs

```
[explore-wings-api] listening on :3000
[explore-wings-api] Supabase-compatible base path: /rest/v1
[explore-wings-api] Supabase URL configured: true
[explore-wings-api] Supabase key header accepted: apikey
```

### Database Queries

Enable query logging in `prisma/schema.prisma` or via Neon dashboard.

---

## Troubleshooting

### 1. "Presigned URL expired"

**Error**: 403 Forbidden on image request

**Solution**: URL expires after 7 days. Frontend will re-request on next page load (cache will refresh).

### 2. "404 Not Found" on image

**Root causes**:
- S3 key mismatch (DB key doesn't exist in bucket)
- Bucket name incorrect in config

**Debug**:
```sql
SELECT id, key FROM images WHERE id = <image_id>;
```

### 3. Same image for all 3 slots

**Cause**: `image*_id` columns in `resorts` table point to same `images.id` value.

**Fix**: Check migration data or DB upgrade scripts.

---

## Deployment Checklist

- [ ] Set `DATABASE_URL` and `DATABASE_URL_UNPOOLED`
- [ ] Set `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`
- [ ] Run DB migrations (idempotent DDL in `seed.ts`)
- [ ] Verify `images` table has entries and S3 objects exist
- [ ] Test `/rest/v1/resorts` endpoint
- [ ] Confirm frontend loads images

---

## Rollback Plan

1. Stop backend service
2. Restore Neon database backup (if needed)
3. Revert S3 objects (if needed) via backup
4. Restart backend

---

## ERP Application (separate frontend + backend)

### Why the ERP is its own pair of apps

The customer site (`frontend/`) and the catalogue API (`nestbackend/`) serve visitors and stay
untouched. The ERP is a different concern — an **internal admin panel for staff operations** — so
it runs as its own frontend and its own backend. They share the same Neon database, but own their
auth, port, and release cadence.

**What the ERP is for.** It is the staff console: sign in with a managed account, then run the
internal workflow — managing the catalogue (resorts, packages), the customers (clients, CRM),
bookings (calendar), the team (users), and workspace settings. Everything behind `/erp` requires a
login; the public site stays read-only and unauthenticated.

**ERP module scope.** The console ships these sections, each a route under `/erp`:

| Module | Purpose | Status |
|--------|---------|--------|
| Calendar | Bookings and schedules | Built · `menu:calendar` |
| Resorts | Resort listings, pricing, imagery | Built · `menu:resorts` |
| Packages | Itineraries, durations, pricing | Built · `menu:packages` |
| Reports | Daily reports and reminders | Built · `menu:reports` |
| Clients | Customer records and details | Built · `menu:clients` |
| CRM | Pipeline, leads, follow-ups | Built · `menu:crm` |
| Settings | Users and permissions | Built · `menu:settings` (superadmin/superuser) |

Resorts and Packages ultimately read from the same catalogue data the public site uses — the ERP
just layers staff editing/administration on top. Clients, CRM, Calendar, and Reports are ERP-owned
domains with no public counterpart.

| Concern | Customer site | ERP |
|---------|---------------|-----|
| Frontend | `frontend/` (React + Vite, marketing) | `erpfrontend/` (React + Vite + router, console) |
| Backend | `nestbackend/` (catalogue + S3 images) | `erpnestbackend/` (auth + ERP domain) |
| API port | `3000` | `3001` |
| Base path | `/rest/v1` | `/rest/v1` (same convention) |
| Auth | none (public read) | email + password → JWT |
| Database | Neon Postgres | **same** Neon Postgres (+ one additive `users` table) |

---

### Repository layout

```
explorewings/
├─ frontend/          # customer marketing site (unchanged)
├─ nestbackend/       # catalogue API, port 3000, S3 images (unchanged)
├─ erpfrontend/       # NEW — ERP console (React + Vite + react-router)
└─ erpnestbackend/    # NEW — ERP API (NestJS + Drizzle), port 3001
   └─ docs/         # all ERP documentation, including this file
```

---

### `erpnestbackend` (ERP API)

**Stack:** NestJS 10 · Drizzle ORM 0.45 over `pg` (Neon) · `@nestjs/config` · `@nestjs/jwt` ·
`bcryptjs` · `class-validator` / `class-transformer`.

#### Environment (`erpnestbackend/.env`)

```env
# Shares the ExploreWings Neon database with ../nestbackend
DATABASE_URL=<Neon pooled connection string>

PORT=3001

JWT_SECRET=<long random value — set per environment>
JWT_EXPIRES_IN=7d
```

#### Scripts

| Script | Command | Purpose |
|--------|---------|---------|
| `npm run build` | `nest build` | Compile to `dist/` |
| `npm start` | `nest start` | Run once |
| `npm run dev` | `nest start --watch` | Watch mode (alias added for convenience) |
| `npm run start:dev` | `nest start --watch` | Watch mode (mirrors `nestbackend`) |
| `npm run seed` | `tsc -p tsconfig.seed.json && node dist/scripts/seed.js` | Create tables + superadmin |

#### File structure

```
erpnestbackend/
├─ scripts/
│  ├─ seed.ts                 # idempotent DDL + superadmin upsert
│  └─ migrate.cjs             # `npm run db:migrate` — ordered SQL files in src/db/migrations
├─ src/
│  ├─ auth/
│  │  ├─ guards/              # JwtGuard + RolesGuard (wired on every controller)
│  │  ├─ dto/login.dto.ts     # validates + normalises email
│  │  ├─ auth.controller.ts   # POST /rest/v1/auth/login, GET /rest/v1/auth/me
│  │  ├─ auth.service.ts      # bcrypt compare + JWT sign + grantedMenus
│  │  └─ auth.module.ts       # JwtModule.registerAsync
│  ├─ access/
│  │  ├─ access.controller.ts # /rest/v1/settings/access/*
│  │  ├─ access.service.ts    # grants, role lookup, hasMenuAccess
│  │  ├─ menu-access.guard.ts # @MenuAccess('<code>') enforcement
│  │  └─ access.module.ts     # @Global — exports AccessService + MenuAccessGuard
│  ├─ settings/               # /rest/v1/settings/users + user access grants
│  ├─ users/
│  │  ├─ users.service.ts     # findByEmail / findByUsername / create
│  │  └─ users.module.ts
│  ├─ schema/                 # users, access, access_items, and domain tables
│  ├─ db/migrations/          # 0001…0028 ordered SQL migrations
│  ├─ app.controller.ts       # GET /rest/v1/health
│  ├─ app.module.ts
│  ├─ database.module.ts      # global Pool + Drizzle provider (token: DRIZZLE)
│  └─ main.ts                 # prefix rest/v1, CORS, ValidationPipe, port 3001
├─ .env / .env.example
├─ nest-cli.json
├─ tsconfig.json / tsconfig.seed.json
└─ package.json
```

#### `users` table (Drizzle: `src/schema/users.ts`)

| Column | Type | Description |
|--------|------|-------------|
| id | UUID | Primary key (auto-generated via `gen_random_uuid()`) |
| username | TEXT | Unique, not null |
| email | TEXT | Unique, not null, stored lowercased |
| password_hash | TEXT | bcrypt hash — never plain text |
| role | TEXT | Default `user` (seeded superadmin is `superadmin`) |
| created_at | TIMESTAMPTZ | Default `now()` |

DDL, created idempotently by the seed (safe to re-run):

```sql
    CREATE TABLE IF NOT EXISTS users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      username text NOT NULL,
  email text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'user',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique_idx ON users (email);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique_idx ON users (username);
```

#### Modules

- **`DatabaseModule`** (global) — one `pg` `Pool` (SSL, `rejectUnauthorized: false`) and a Drizzle
  provider exported under the token `DRIZZLE`, so any provider can `@Inject(DRIZZLE)`.
- **`UsersService`** — `findByEmail`, `findByUsername`, `create`; every email is trimmed and
  lowercased before it is compared or stored.
- **`AuthService`** — verifies the password with `bcrypt.compare`, then signs a JWT containing the
  public user shape.
- **`AuthController`** — `POST /rest/v1/auth/login`, `200`.
- **`AppController`** — `GET /rest/v1/health`.

#### Seeded account

| Username | Email | Password | Role |
|----------|-------|----------|------|
| `superadmin` | `infoexplorewings@gmail.com` | `Admin@12345` | `superadmin` |

The seed is idempotent (`ON CONFLICT (email) DO UPDATE`), so re-running `npm run seed` resets that
account's password rather than duplicating it.

#### API

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/rest/v1/health` | GET | — | Health check |
| `/rest/v1/auth/login` | POST | — | Email + password → `{ token, user, grantedMenus }` |
| `/rest/v1/auth/me` | GET | JWT | Signed-in user's public profile |
| `/rest/v1/settings/users` | POST | JWT + superadmin/superuser | Create a user account |

All other ERP endpoints, including the `settings/*` and access-management routes, are listed under
**"ERP Backend API"** below.

**Request** (`POST /rest/v1/auth/login`):

```json
{ "email": "<redacted>", "password": "<redacted>" }
```

**Success (`200`)**:

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9....",
  "user": { "id": "7f29adf1-c4c3-4f9f-a2cb-e10f7e505d40", "username": "superadmin", "email": "infoexplorewings@gmail.com", "role": "superadmin" }
}
```

**Failure (`401`)** — generic message, no user enumeration:

```json
{ "message": "Incorrect email or password", "error": "Unauthorized", "statusCode": 401 }
```

JWT payload: `{ id, username, email, role, iat, exp }` — HS256, `7d` default expiry.

**`GET /rest/v1/auth/me`** — returns the authenticated user's public profile, extracted from the
JWT. Requires a valid `Authorization: Bearer <token>` header.

**Success (`200`)**:
```json
{
  "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "username": "superadmin",
  "email": "infoexplorewings@gmail.com",
  "role": "superadmin"
}
```

**Failure (`401`)** — missing or invalid token:
```json
{ "message": "Unauthorized", "error": "Unauthorized", "statusCode": 401 }
```

#### Authentication flow

1. Frontend `POST`s `{ email, password }` to `/rest/v1/auth/login`.
2. `LoginDto` trims + lowercases the email and validates both fields.
3. `UsersService.findByEmail` loads the row.
4. `bcrypt.compare(password, password_hash)` runs; a missing user and a bad password return the
   same `401`, so the endpoint does not reveal which accounts exist.
5. On success a JWT is signed and returned with the public user object.
6. The frontend stores `{ token, user }` in `localStorage` under the key `ew.erp.session`.

**Guards.** `JwtGuard`, `RolesGuard`, and `MenuAccessGuard` live in `src/auth/guards/` and
`src/access/menu-access.guard.ts`. They are applied at the controller level:

- `@UseGuards(JwtGuard, MenuAccessGuard, RolesGuard)` + `@MenuAccess('<menu code>')` on every
  domain controller (calendar, clients, client-imports, crm, packages, resorts, reports).
- `@UseGuards(JwtGuard, RolesGuard)` on `settings` and `settings/access`; admin-only routes add
  `@Roles('superadmin', 'superuser')`.
- `@UseGuards(JwtGuard)` only on `notifications` — the bell is a cross-cutting surface, not a menu
  (see "Access Policy").

`JwtGuard` verifies the bearer token and attaches the payload to `request.user`. `RolesGuard`
re-reads the user's current role from the database (so a role change takes effect without a new
token) and enforces `@Roles(...)`. `MenuAccessGuard` enforces `@MenuAccess(code)`; a missing or
inactive menu item and a missing grant both return `403` naming the section. The frontend route
guard remains a UX hint — the API guards are the security boundary.

---

### `erpfrontend` (ERP console)

**Stack:** React 19 · Vite · Tailwind CSS v3 · `react-router-dom` ^7.6.2 (added for the ERP).

#### Environment (`erpfrontend/.env`)

```env
VITE_API_BASE_URL=http://localhost:3001/rest/v1
```

#### File structure

```
erpfrontend/
├─ public/
│  └─ images/ewlogo.png            # brand logo (shared with the marketing site)
├─ src/
│  ├─ authetication/
│  │  ├─ api.js                    # loginRequest → POST /auth/login
│  │  ├─ auth-context.js           # AuthContext + useAuth
│  │  ├─ auth-provider.jsx         # session state + localStorage
│  │  ├─ use-sign-out.js           # shared sign-out hook (sidebar + topbar)
│  │  ├─ components/login form.jsx # form (validation + states preserved)
│  │  └─ pages/login.jsx           # sign-in surface
│  ├─ components/
│  │  └─ icons.jsx                 # single icon module (react-icons: Lucide, Tabler, FA, Codicons, Ionicons)
│  ├─ erplayout/
│  │  ├─ components/
│  │  │  ├─ erp-layout.jsx         # shell: sidebar + topbar + <Outlet/>
│  │  │  ├─ erp-sidebar.jsx        # brand lockup + navigation + boxed menu + footer
│  │  │  ├─ erp-topbar.jsx         # current module + notification bell + user menu
│  │  │  ├─ user-menu.jsx          # account dropdown (Sign out)
│  │  │  ├─ page-header.jsx
│  │  │  ├─ empty-state.jsx
│  │  │  └─ section-pending.jsx    # scaffold component, no longer used by shipped pages
│  │  └─ nav.js                    # NAV_ITEMS + MENU_KEYS + HOME_PATH + page-bar helpers
│  ├─ calendar/                    # built module (pages, components, hooks, events, api)
│  ├─ resorts/                     # built module (pages, components, api)
│  ├─ packages/                    # built module (pages, components, category options, api)
│  ├─ reports/                     # built module (pages, components, lib, api)
│  ├─ clients/                     # built module (pages, components, client form, api)
│  ├─ crm/                         # built module (pages, components, hooks, utils, api)
│  ├─ settings/                    # Settings → Users & Permissions (pages, components, api)
│  ├─ notifications/               # notification bell surface
│  ├─ appcomponents/               # alert, drawer-backdrop, loader, page-bar, search-modal,
│  │                               #   select, toast, tooltip
│  ├─ App.jsx                      # router + auth guards
│  ├─ index.css                    # design tokens + @font-face + browser surfaces
│  └─ main.jsx
├─ .env / .env.example
├─ PRODUCT.md                      # product record (impeccable)
├─ DESIGN.md                       # design system (impeccable)
├─ .impeccable/design.json         # token sidecar
├─ .impeccable/surface-briefs/login.md
├─ .impeccable/assets.md
├─ tailwind.config.js              # design tokens
└─ package.json
```

#### Routing (`src/App.jsx`)

| Path | Guard | Renders |
|------|-------|---------|
| `/login` | redirects to `/erp` when already signed in | `Login` |
| `/erp` | `RequireAuth` → else `/login` | `ErpLayout`; index route `HomeRoute` |
| `/erp/no-access` | `RequireAuth` | `NoMenuAccess` ("No menu access assigned") |
| `/erp/calendar` | `RequireMenuAccess menu:calendar` | Calendar (landing) |
| `/erp/resorts` | `RequireMenuAccess menu:resorts` | Resorts |
| `/erp/packages` | `RequireMenuAccess menu:packages` | Packages |
| `/erp/reports` | `RequireMenuAccess menu:reports` | Reports |
| `/erp/clients` | `RequireMenuAccess menu:clients` | Clients |
| `/erp/crm` | `RequireMenuAccess menu:crm` | CRM |
| `/erp/settings` | `RequireSuperadmin` + `RequireMenuAccess menu:settings` | Settings |
| `/` and `*` | — | redirect to `/erp` |

`HomeRoute` sends a signed-in user to the calendar when granted, otherwise to the first granted
menu in nav order, otherwise to `/erp/no-access`.

`RequireAuth` sends an unauthenticated visitor to `/login`; `RequireMenuAccess` redirects to the
first granted menu when the requested one is not granted. These guards are UX hints, not the
security boundary — the API's `JwtGuard`, `RolesGuard`, and `MenuAccessGuard` enforce access.

#### Session (`src/authetication/`)

- **`api.js`** — `loginRequest({ email, password })` and `checkHealth()`; maps the Nest error payload to a readable message and reports an unreachable API distinctly. Uses `fetch` (no shared Axios client).
- **`auth-context.js`** — `AuthContext` + `useAuth`. Kept in a `.js` file (no component exports) so the react-refresh lint rule stays green.
- **`auth-provider.jsx`** — `AuthProvider` exposing `{ user, token, isAuthenticated, canAccess, grantedMenus, login, logout }`, persisting the session to `localStorage` so a refresh keeps you signed in. It re-checks access every 60 s while the API answers and every 10 s after a network failure; a successful check (or **Try again**) clears the "backend unreachable" screen. Grants are re-read from `GET /settings/access/me`; only the first load blocks the UI, later refreshes keep the last known grants.
- **Expired session** — any `401` handled by `getApiErrorMessage` shows "Your session has expired. Please sign in again." and fires the `ew:unauthorized` event (`UNAUTHORIZED_EVENT`), which makes the provider re-check the session at once instead of waiting for the next minute.
- **`use-sign-out.js`** — shared `useSignOut()` hook used by both the sidebar footer and the topbar user menu.

#### Login surface (impeccable redesign)

The sign-in page was rebuilt with the `impeccable` design workflow (Operate mode, "quiet
professional" register confirmed with the user). Behaviour is unchanged — same fields, validation
rules, props, and `onSubmit({ email, password })` contract — only the visual layer was replaced.

| Token | Value | Role |
|-------|-------|------|
| ink | `#1b1a18` | Text + primary button |
| ink-deep | `#26241f` | Primary button hover |
| muted | `#5f5b55` | Secondary / placeholder text (6.8:1 on white) |
| ground | `#f4f3f1` | Warm stone page field |
| surface | `#ffffff` | Panel |
| line | `#e7e5e1` | Hairlines |
| field-line | `#9d978e` | Input borders |
| accent (orange) | `#c2410c` | Brand mark, focus, links, active nav, icon hover, role chip |
| danger (red) | `#dc2626` | Sign out fill + errors only |
| success | `#15803d` | Resolved state only |

**Typeface:** IBM Plex Sans (self-hosted, variable — two woff2 files covering weights 100–700).
**Type scale (8 steps):** micro 11 · label 12 · meta 13 · body-sm 14 · body 16 · title 18 · heading 24 · display 28 px.
**Radius scale (5 steps):** xs 6 · control 10 · tile 12 · panel 16 · pill 999 px.

Accent rule (One Accent Rule): orange is the accent.
navigation state. Design artifacts: `PRODUCT.md`, `DESIGN.md`, `.impeccable/design.json`,
`.impeccable/surface-briefs/login.md`, `.impeccable/assets.md`.

#### ERP shell (`src/erplayout/`)

- **`erp-layout.jsx`** — full-height flex shell: a `256px` sidebar beside a column of topbar +
  content (`<Outlet/>`); the sidebar becomes an off-canvas drawer below `lg`. Page content replays
  one authored entrance (`ew-rise`, 0.62s ease-out) keyed to the route; reduced-motion respected.
- **`erp-sidebar.jsx`** — brand lockup plus a single "Menus" label over a boxed list
  (`divide-y divide-line`, `rounded-xs`, `overflow-hidden`) of 7 destinations, filtered to the menus
  the signed-in user can access. Active item takes
  Paper Ground fill, ink text, an orange icon, and a small orange dot. Collapses to a `72px` icon
  rail on `lg` (preference persists in `localStorage`); footer has a red Sign out button on the
  left rail and an icon-only collapse toggle at the right edge (stacked in the rail).
- **`erp-topbar.jsx`** — current module name (derived from the route), plus the notification bell and the user menu.
- **Header height** — one CSS variable, `--ew-header-h` in `src/index.css`: `52px` below `md` (768px), `64px` from `md` up. The topbar, the sidebar's brand row and every drawer/backdrop that starts under the header read it (`top-[var(--ew-header-h)]`). Never hard-code `top-16`, or the drawer leaves a gap on phones.
- **Page bar** (`src/appcomponents/page-bar.jsx`) — the row of controls at the top of Clients, Packages, Resorts and Reports. Below `md` it is a full-width white strip directly under the header (divided by the header's bottom line) that stays in place while the list scrolls; from `md` up it is a plain row. A page that uses it must be listed in `hasPageBar` in `nav.js`, which makes `erp-layout.jsx` drop `<main>`'s top padding there — a sticky element stops *below* that padding, which is what used to leave a gap. Reports passes `pinned` and is listed in `hasPinnedPageBar`, so its bar stays in place on every screen size.
- **Shared list-page pieces** — `src/appcomponents/search-modal.jsx` (server-side search window, see below), `src/crm/components/sliding-tabs.jsx` (the one segmented tab control, used by the Clients page, CRM and the drawers; `32px` tall below `sm`, `42px` from `sm`), `src/packages/components/footer.jsx` (pagination footer; `49px` tall below `md`).
- **`search-modal.jsx`** — used by Clients, Packages and Resorts. Debounced by 300 ms, 20 results per page, one request per search, nothing requested until something is typed. It is rendered in a portal and centred on the page area (it measures `<main>`, so the sidebar stays uncovered), because a list page on a phone is far taller than the screen. Callers pass a stable `fetchItems(token, { search, page, limit })`.
- **`user-menu.jsx`** — initials avatar, name/email, orange role chip, Sign out (via `useSignOut`).
- **`page-header.jsx` / `empty-state.jsx` / `section-pending.jsx`** — shared building blocks every
  module page uses for its header, empty state, and scaffolded-placeholder state.

#### Icons (`src/components/icons.jsx`)

Single module wrapping `react-icons`: Lucide, Tabler (`TbBeach`), Font Awesome (`FaHotel`,
`FaChartBar`), Codicons (`VscSettingsCompact`), Ionicons (`IoCalendarSharp`). Two treatments —
`outline` (18px, 1.75 stroke, empty fill) for stroke-based sets; `solid` (15–16px, fill) for
solid sets. No inline SVGs remain in `src`.

---

### Running the ERP locally

```bash
# terminal 1 — API
cd erpnestbackend
npm install
npm run seed        # first time only: creates users table + superadmin
npm run dev         # http://localhost:3001/rest/v1

# terminal 2 — console
cd erpfrontend
npm install
npm run dev         # http://localhost:5173
```

Sign in with **`superadmin` / `Admin@12345`** and you land on `/erp`.

### In-progress work (this session)

None. All listed work is complete; see "Caveats & next steps" for what remains.

### Verification performed (27 October 2026)

- **erpnestbackend** — `nest build` clean; `npm run seed` created the `users` table and the
  superadmin in Neon; `GET /rest/v1/health` → `200`; `POST /rest/v1/auth/login` → `200` with a JWT;
  a wrong password → `401`.
- **erpfrontend** — `vite build` clean; `oxlint src` clean; SPA routes `/`, `/login`,
  `/erp/calendar`, `/erp/resorts`, `/erp/packages`, `/erp/clients`, `/erp/crm`, `/erp/settings`
  all `200`; the API base is present in the bundle; CORS preflight from a web origin → `204`.
- **Design detector** — `impeccable detect src` → `[]` (zero anti-patterns); rendered scan on
  `/login` at 1280×800 and 390×844 → `[]`. All six console modules are behind the auth guard and
  covered by the source scan only.
- **Impeccable engine** — v0.1.18 installed at `C:\Users\MY PC\.impeccable\bin\0.1.18\`;
  `engine-probe` and `context` both run. `CONTEXT_STALE: design-sidecar-stale` (mention severity)
  remains open.

### Caveats & next steps

- **`menu:settings` double guard.** `App.jsx` wraps the Settings route in both `RequireSuperadmin`
  and `RequireMenuAccess menuKey="menu:settings"`, but the backend never issues a `menu:settings`
  grant (`getAllowedCodes` / `replaceForUser` filter it out). The second guard is redundant and a
  candidate for removal; enforcement itself is role-based on the backend.
- **Shared API client.** Module pages currently use `fetch` via `api.js`. A shared Axios client
  with a JWT interceptor and 401→logout would be needed once real data endpoints exist.
- **Type system defects (deliberate, not fixed).** (1) `label` (12px) and `meta` (13px) are swapped
  between `tailwind.config.js` and `DESIGN.md`. (2) The type ramp uses plain string sizes, so
  Tailwind emits `font-size` only — the documented line-heights are not applied.
- **Console modules.** Users, Resorts, Packages, Reports, Clients, CRM, and Calendar are built and
  guarded; Settings holds the Users and Permissions tabs. Older `SectionPending` placeholders have
  been replaced.
- **`JWT_SECRET`** in `.env` is a development placeholder; **CORS is `origin: true`** — both must
  be tightened for production.
- The ERP API and `nestbackend` share one Neon database; the ERP seed only adds the `users` table.
- `<title>erpfrontend</title>` in `index.html` is still the Vite placeholder.
- Empty-state icon tiles still use `rounded-tile` (12px); the rest of the system standardised on
  `rounded-xs` (6px).

### Module roadmap

| Module | Backend | Frontend | Notes |
|--------|---------|----------|-------|
| Users | `settings/users` (GET/POST/PATCH/DELETE) | Settings → Users | superadmin/superuser; `RolesGuard` wired |
| Resorts | `resorts` API | built | ERP layers admin on public catalogue |
| Packages | `packages` API | built | ERP layers admin on public catalogue |
| Clients | `clients` + `client-imports` | built | ERP-owned; CSV import |
| CRM | `crm` (+ deals, assignments) | built | ERP-owned |
| Calendar | `calendar` | built | ERP-owned (landing page) |
| Reports | `reports` | built | daily reports + reminder scheduler |
| Settings | `settings/access/*` | built | Users + Permissions tabs |
---

### Troubleshooting: `EADDRINUSE :::3001`

Another process already holds the port. Free it from PowerShell, then re-run:

```powershell
Get-NetTCPConnection -LocalPort 3001 | Select-Object -ExpandProperty OwningProcess -Unique |
  ForEach-Object { Stop-Process -Id $_ -Force }
```

Alternatively change `PORT` in `erpnestbackend/.env` and `VITE_API_BASE_URL` in
`erpfrontend/.env` to a matching free port.

---

## Contact

For questions or issues, refer to:
- `nestbackend/README.md`
- `BACKEND.md` (if exists)
- Team documentation repo

---

**Last Updated**: 27 October 2026
**Migrated By**: Explore Wings Dev Team
---

## ERP Architecture (erpnestbackend + erpfrontend)

### Overview

The ERP is a separate application surface from the public marketing site:

- Frontend: `erpfrontend` (React 19 + Vite + Tailwind v3)
- Backend: `erpnestbackend` (NestJS + Drizzle ORM over the same Neon PostgreSQL)
- API port: `3001`
- Global API prefix: `/rest/v1`
- Authentication: email + password with bcrypt + JWT (`{ id, username, email, role }`)
- Token storage: `localStorage` under key `ew.erp.session`

### ERP Backend Modules

Registration order is significant: `AccessModule` is `@Global`, so `AccessService` and
`MenuAccessGuard` are injectable everywhere (including `AuthModule`, which needs `AccessService` to
resolve `grantedMenus` at login).

Registered in `src/app.module.ts`:

1. `ConfigModule` (global)
2. `DatabaseModule`
3. `UsersModule`
4. `SettingsModule`
5. `PackagesModule`
6. `AccessModule`
7. `AuthModule`
8. `ResortsModule`, `ClientsModule`, `ClientImportsModule`, `CrmModule`, `CalendarModule`,
   `NotificationsModule`, `ReportsModule`

### ERP Database Tables

#### `users`

Defined in `src/schema/users.ts`.

| Column | Type | Description |
|--------|------|-------------|
| id | uuid | Primary key (default random) |
| username | text | Required, unique |
| email | text | Required, unique, stored lowercased |
| password_hash | text | bcrypt hash |
| role | text | `superadmin`, `admin`, or `staff` (`user` default for seeded DDL) |
| status | text | `active` or `inactive` |
| created_at | timestamptz | Default now |

#### `access_items`

Defined in `src/schema/access-items.ts`.

| Column | Type | Description |
|--------|------|-------------|
| code | text | Primary key, e.g. `menu:calendar` |
| type | text | `menu` or future `button`/`action` |
| name | text | Display name |
| description | text | Optional description |
| display_order | integer | Display order |
| is_active | boolean | Whether item is available |
| created_at | timestamptz | Default now |

Seeded menu codes (migrations `0003_add_access_items.sql` and `0016_create_reports.sql`):
- `menu:calendar`
- `menu:clients`
- `menu:crm`
- `menu:resorts`
- `menu:packages`
- `menu:settings`
- `menu:reports`

#### `access`

Defined in `src/schema/access.ts`.

| Column | Type | Description |
|--------|------|-------------|
| id | uuid | Primary key |
| user_id | uuid | FK to `users.id`, `ON DELETE CASCADE` (migration `0002`) |
| code | text | Access item code, e.g. `menu:calendar` — not a DB-level FK |
| type | text | `menu`, etc. |
| allowed | boolean | Only `true` rows are ever stored (see Access Policy) |
| created_at | timestamptz | Default now |

Unique constraint: `(user_id, code)`; indexed on `user_id`.

### Access Policy

The rule is **explicit grants, default deny** (see `docs/menu-access.md`):

- **Superadmin / superuser**: every active menu, bypassing `access` rows.
- **No grant row for a user**: the menu is denied. A missing row is not an allow.
- **Grant rows**: only rows with `allowed = true` count, and only for codes that still exist as
  active `menu` items. Only positive grants are stored — unchecking a menu deletes its row, so
  legacy `allowed = false` rows are unnecessary and were removed by migration
  `0017_explicit_menu_grants.sql`.
- **`menu:settings`**: hard-restricted to superadmin/superuser on both frontend and backend, and
  never issued as a grant by `getAllowedCodes` / `replaceForUser` / `setMenuAccess`.
- **Notifications**: intentionally not menu-gated; every signed-in user keeps their bell.

Enforced in three places with the same rule: the frontend sidebar and `RequireMenuAccess` route
guard, the backend `MenuAccessGuard`, and `ReportsService` / the report reminder scheduler
(`menu:reports`).

### ERP Backend API

Base path under global prefix: `/rest/v1`.

Auth:
- `POST /rest/v1/auth/login`
  - Body: email, password
  - Response: `{ token, user, grantedMenus }` (`grantedMenus` is every active menu for a
    superadmin/superuser)
- `GET /rest/v1/auth/me`
- `GET /rest/v1/health`

Settings — `@UseGuards(JwtGuard, RolesGuard)`:
- `GET /rest/v1/settings/users`
- `POST /rest/v1/settings/users` (superadmin/superuser)
- `POST /rest/v1/settings/users/check-availability` (superadmin/superuser)
- `GET /rest/v1/settings/users/:id/deal-count` (superadmin/superuser)
- `PATCH /rest/v1/settings/users/:id` (superadmin/superuser)
- `DELETE /rest/v1/settings/users/:id` (superadmin/superuser)

Access — `@UseGuards(JwtGuard, RolesGuard)`:
- `GET /rest/v1/settings/access/me` — the caller's granted menu codes + role
- `GET /rest/v1/settings/access/items?type=menu` — active access items, ordered by `display_order`
- `GET /rest/v1/settings/access/menu/:code` (superadmin/superuser)
- `PUT /rest/v1/settings/access/menu/:code` (superadmin/superuser) — replace the grant set for one menu
- `GET /rest/v1/settings/access/:userId` (superadmin/superuser) — a user's grant rows
- `PUT /rest/v1/settings/access/:userId` (superadmin/superuser) — replace a user's grant set

### ERP Frontend

#### Routing

`src/App.jsx`:
- `/login`
- `/erp` protected shell
- child routes: calendar, resorts, packages, reports, clients, crm, settings — each wrapped in
  `RequireMenuAccess menuKey="menu:<section>"`
- `/erp/settings` is additionally wrapped in a `RequireSuperadmin` guard (inherited from the earlier
  admin-only design; the backend enforces the same rule via `@Roles`)
- `/erp/no-access` is the fallback when no menu is granted

#### Navigation

`src/erplayout/nav.js`:
- `NAV_ITEMS` (labels, routes, icons, descriptions, and stable `key` values)
- `MENU_KEYS` — every menu key in nav order
- `HOME_PATH` (falls back to the first granted menu)
- `getSectionLabel(pathname)`
- `hasPageBar(pathname)` / `hasPinnedPageBar(pathname)` — which pages use the shared page bar (see **ERP shell**)

Sidebar filters `NAV_ITEMS` by `useAuth().canAccess(item.key)`.

#### Authentication

`src/authetication/`:
- `AuthProvider` stores session in `localStorage` (`ew.erp.session`)
- Exposes `user`, `token`, `canAccess`, `login`, `logout`, plus access-refresh state
  (`menuAccessLoading`, `accessRefreshError`, `sessionExpired`, `backendUnreachable`)
- Re-fetches `/settings/access/me` every 60 s (10 s while the API is unreachable) and on window
  focus; a failed refresh keeps the last known grants and fails closed on first load

#### Settings Module (`src/settings/`)

Pages:
- `src/settings/pages/settings.jsx`

Components:
- `src/settings/components/users-table.jsx`
- `src/settings/components/users-table` mobile card layout
- `src/settings/components/create-user-modal.jsx`
- `src/settings/components/user-drawer.jsx`
- `src/settings/components/permission-drawer.jsx`

Shared appcomponents:
- `src/appcomponents/loader.jsx`
- `src/appcomponents/toast.jsx`
- `src/appcomponents/alert.jsx`
- `src/appcomponents/tooltip.jsx`
- `src/appcomponents/page-bar.jsx`
- `src/appcomponents/search-modal.jsx`

Settings page features:
- Tabs: Users and Permissions (sliding active indicator)
- Users tab:
  - table on desktop (70vh scroll container)
  - cards on mobile (stacked)
  - status badges
  - row/card click opens user detail drawer
- Permission drawer:
  - lists users with checkboxes for a selected menu
  - superadmin users are checked and disabled
  - superadmin checkbox tooltip: "Full access granted"
- Create user modal:
  - username, email, role (Admin/Staff tabs), password with show/hide
- User drawer:
  - view details
  - inline edit mode
  - footer actions: Activate/Deactivate and Delete
  - Delete guarded by Alert dialog
  - back button / ESC close support
- Toast:
  - lightweight toast component, bottom-center, animated, auto-dismiss

### Styling

Design tokens defined in `src/index.css` and `tailwind.config.js`:
- Ink: `#1b1a18` for text (CSS variable `--ew-ink`)
- `bg-ink` utility globally overridden to Claude orange `#cc785c`
- Accent: `#c2410c`
- Danger: `#dc2626`
- Success: `#15803d`
- Ground: `#f4f3f1`
- Surface: `#ffffff`
- IBM Plex Sans font family

Full design system documentation is in:
- `erpfrontend/DESIGN.md`
- `erpfrontend/PRODUCT.md`

---

## ERP Packages Module Implementation (current)

### Backend (`erpnestbackend/src/packages`)

- `packages.module.ts`, `packages.controller.ts`, `packages.service.ts`
- API endpoints:
  - `GET /rest/v1/packages/categories`
  - `GET /rest/v1/packages?search=...&category=...&page=...&limit=...`
  - `GET /rest/v1/packages/:id`
  - `PATCH /rest/v1/packages/:id` (`@Roles('superadmin')`)
- `PackagesService.list()`:
  - server-side search over `location` and `description`
  - server-side category filter
  - newest-first ordering
  - `limit/offset` pagination (default 20)
  - returns `items`, `total`, `page`, `pageSize`, `totalPages`
- Image handling:
  - Uses `image1_id/image2_id/image3_id` → `images` table → presigned Neon S3 URLs
  - Legacy Supabase URL columns (`image1/2/3`) were removed from `tour_packages`
  - Detail fetch re-signs images on update

### Frontend (`erpfrontend/src/packages`)

- `pages/packages.jsx`: search button (opens the shared server-side search window), category filter, pagination, list rendering
- `components/package-card.jsx`: card with image, title, category, price, View button
- `components/packages-drawer.jsx`:
  - view details
  - lazy fetched details
  - image carousel with arrow controls
  - inline edit form
  - back/ESC close
  - footer actions
- `components/footer.jsx`: pagination footer used in drawer/page variants as needed
- `../api.js`: `fetchPackages`, `fetchPackageCategories`, `fetchPackage`, `updatePackage`

### Integration

- `NAV_ITEMS` includes `menu:packages`
- `settings` access manager controls `menu:packages`
- Settings group and route belong under `src/settings`;
  the route is guarded by `RequireMenuAccess menuKey="menu:packages"` in `App.jsx`.

---

## Permissions Module (reference)

### Where the rule lives

| Layer | File | Enforces |
|-------|------|----------|
| Store | `src/schema/access.ts`, `src/schema/access-items.ts` | `access` grants, `access_items` menu catalogue |
| Policy | `src/access/access.service.ts` | `getAllowedCodes`, `replaceForUser`, `setMenuAccess`, `hasMenuAccess`, `isSuperuser` |
| Route guard | `src/access/menu-access.guard.ts` | `@MenuAccess('<code>')` → `403` naming the section |
| Role guard | `src/auth/guards/roles.guard.ts` | `@Roles(...)` against the freshest DB role |
| Admin API | `src/access/access.controller.ts` | `/settings/access/*` |
| Login | `src/auth/auth.service.ts` | returns `grantedMenus` for the session |
| Scheduler | `src/reports/reports.reminder.ts` | same rule in SQL for report reminders |
| Frontend | `erpfrontend/src/authetication/auth-provider.jsx`, `App.jsx`, `erplayout/nav.js` | sidebar filter + route guards |

### Invariants worth preserving

1. **Default deny.** A missing grant row denies the menu; nothing but an active `allowed = true`
   row for an active menu item opens it. Superadmins/superusers bypass.
2. **Positive rows only.** `replaceForUser` and `setMenuAccess` delete then insert the selected set;
   unchecking a menu removes the row. Legacy deny rows were purged by `0017`.
3. **`menu:settings` is never granted.** It is excluded in `getAllowedCodes`, `replaceForUser`,
   `setMenuAccess`, the Settings user-create path, and the create-user modal. It is role-gated.
4. **Fail closed.** A failed `/settings/access/me` refresh keeps the last grants, but never renders a
   menu that was never granted; the first load blocks on the check.
5. **Notifications are not menu-gated** by design.

### Changing the policy

Edit `AccessService` (single source for backend checks) and mirror it in
`erpfrontend/src/authetication/auth-provider.jsx` if the frontend rule differs. Any raw SQL copy —
currently `reports.reminder.ts` — must be updated too. `docs/menu-access.md` is the human-facing
statement of the rule; keep it in step.

**Last doc sync:** 13 December 2026 (code-verified against `src/access`, `src/settings`,
`src/auth/guards`, `erpfrontend/src/App.jsx`).
