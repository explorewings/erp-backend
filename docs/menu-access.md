# Menu access

Menu permissions use explicit grants. A non-elevated user can open a menu only when an active menu item has an `access` row for that user with `allowed = true`. A missing row is denied. Superadmins and superusers bypass menu grants; Settings remains role-restricted.

The same rule applies in the frontend sidebar and route guards and in backend API guards. Client imports use the Clients grant, and notifications use the Calendar grant. A failed access refresh fails closed until the server can be reached again.

User creation starts with no menus selected. Superadmins can grant access in the creation form or later through **Settings → Permissions**. Per-user and per-menu updates store only positive grants; unchecking a menu removes its grant.

Run `npm run db:migrate` from `erpnestbackend` to apply migration `0017_explicit_menu_grants.sql`. It removes legacy deny rows. Existing users without positive grant rows will have no menu access until an administrator explicitly grants it. Existing positive grants are preserved.
