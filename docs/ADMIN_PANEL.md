# Admin panel: auth, player directory, sessions and editor

How the panel (in `admin-panel/`) authenticates staff, and how the player
directory, sessions list and player editor are wired through the web API and
game server admin listeners. For step-by-step deployment see
[`admin-panel/DEPLOY.md`](../admin-panel/DEPLOY.md); for the panel's own
overview see [`admin-panel/README.md`](../admin-panel/README.md).

## Architecture

Three processes, no shared code except `admin-panel/shared/`
(`signing.ts`, `listener.ts`, `permissions.ts`, `rank.ts`):

```
browser ──► panel  (:8090, ADMIN_PANEL_HOST bind, default 0.0.0.0)
              │  signed HTTP (HMAC, ADMIN_PANEL_SECRET, per-route action)
              ├──► web-api admin listener   127.0.0.1:8091 (preload: web-api/src/admin/)
              ├──► game-server admin listener 127.0.0.1:8092 (preload: smartfox-server/src/admin/)
              └──► cdn-server admin listener 127.0.0.1:8093 (preload: cdn-server/src/admin/)
```

- **Panel** (`admin-panel/src/`): server-rendered UI plus its own SQLite DB
  (`admin.db`: staff list, audit log, notes, templates). It imports **no**
  web-api or smartfox code and never opens the game database.
- **Web API admin module** (`web-api/src/admin/`): loaded by Bun preload
  (`BUN_OPTIONS=--preload=.../web-api/src/admin/index.ts`). Serves the signed
  listener and reaches the server's own modules through injected deps
  (`main.ts`): `database.ts` helpers, `services/moderation|chatLog|playerData|lastLogin|avatarImages`,
  `utils/passwords`, and the player operations in `src/admin/player-admin.ts`
  (which need no dashboard module - the former Glacier dashboard's
  `routes/dashboard.ts` is gone and nothing in the admin module imports it).
- **Game server admin module** (`smartfox-server/src/admin/`): signed listener
  for live-session actions only (`/online`, `/kick`, `/mute/apply|clear`, …).
- **CDN server admin module** (`cdn-server/src/admin/`): signed listener for
  the CDN pages — `/cdn/*` (CPI config, releases, upload tokens) and
  `/cdnserver/*` (Mix content status/rescan).

Calls are signed with `ADMIN_PANEL_SECRET` (HMAC over method, path, body,
actor, role, action, timestamp, nonce; loopback only, replays and proxied
requests refused). Each listener re-checks the action against
`shared/permissions.ts`. A missing/mismatched secret shows up as
`[ADMIN] disabled: ADMIN_PANEL_SECRET missing or short` (module didn't start)
or `refused …: bad signature` (started with a different secret).

## Where auth lives

| Concern | File |
|---|---|
| Login mode switch (Cloudflare vs fallback) | `admin-panel/src/config.ts` (`CF_ACCESS_TEAM`/`CF_ACCESS_AUD`) |
| Fallback login endpoints (`GET`/`POST /login`, `POST /logout`) | `admin-panel/src/pages/login.ts` (`makeFallbackLogin`, wired in `src/server.ts`) |
| Session cookie (sign/verify, 7-day TTL) | `admin-panel/src/session.ts` |
| Per-request gate (JWT **or** cookie → staff → CSRF → permission) | `admin-panel/src/pipeline.ts` |
| Cloudflare Access JWT verification | `admin-panel/src/access-jwt.ts` |
| Staff rows, `PANEL_OWNERS` seeding, `linked_swid` | `admin-panel/src/store.ts` |
| Permission table (`players.view`, `players.edit`, …) | `admin-panel/shared/permissions.ts` |
| CSRF tokens | `admin-panel/src/web.ts` (`csrfTokenValid`, `checkCsrf`) |
| Signed panel→server calls | `admin-panel/shared/signing.ts`, `admin-panel/shared/listener.ts`, `admin-panel/src/clients.ts` |
| Game-password verification | `web-api/src/admin/routes-auth.ts` (`POST /login/verify`) + `web-api/src/utils/passwords.ts` |

## Login modes

`CF_ACCESS_TEAM` and `CF_ACCESS_AUD` must be **both set or both unset**
(setting one is a startup error):

### Cloudflare Access mode (default deployment)

Both set. Every request carries a Cloudflare Access JWT, verified by
`access-jwt.ts` (signature, issuer, audience, expiry). Identity is the
Access email; it must match an enabled staff row. CSRF checks the token
**and** `Origin: https://PANEL_HOST`.

### Fallback mode (username/password)

Both unset. `pages/login.ts` handles `GET`/`POST /login` before the
pipeline, then the pipeline accepts the session cookie instead of a JWT
(unauthenticated GET → `302 /login?next=…`, POST → 401):

1. `POST /login` is rate limited to 5 attempts/minute/username (429 after
   that) and every outcome is audited (`panel.login`).
2. The panel signs a `dashboard.view` call to the web API's
   `POST /login/verify` (`routes-auth.ts`), which checks the game password
   (`player_identity.password_hash` via `verifyPassword`) and requires the
   game role to be admin or moderator (`effectiveRole`). All failures return
   the same generic 401.
3. The panel then requires a **pre-existing staff row** for
   `username.toLowerCase()` - seeded from `PANEL_OWNERS` (in this mode,
   list game usernames) or created by an owner on the Staff page. Disabled
   rows are refused; there is no auto-provisioning. The panel role comes
   from the staff row, not the game account.
4. On first login the account's `swid` is written to the staff row's
   `linked_swid` (refused if already linked to a different account), which
   is what the editor's self-guards and moderation actions use.
5. A cookie is issued: HMAC-signed with a key **derived** from
   `PANEL_CSRF_KEY` (`sessionSecretFor`), `HttpOnly; SameSite=Lax`,
   `Max-Age` 7 days, `Secure` when served over https.

Differences from Cloudflare mode: CSRF still requires the token, but the
Origin check is against the request `Host` header (the panel may be served
over http on any host). `POST /logout` is a normal pipeline route (CSRF
included) that clears the cookie; sign-out forms appear in the sidebar and
on Me only in this mode. Static files (`/static/*`, including fonts and
`avatar-bg.png`) are served pre-auth so the login page renders.

## Player directory

On `/players` below the Online-now list (`src/pages/playerDirectory.ts`,
via `POST /players/directory` in `web-api/src/admin/routes-players.ts` -
same semantics as the dashboard's `GET /api/dashboard/players`):

- Filters in the query string, independent of the page's `?q=` search:
  `dq` (username/display name/email), `status` (`online|muted|banned`),
  `sort`/`dir`, `ps` (page size 10/25/50/100), `page`.
- Columns: avatar + username (link), display name, email/parent email,
  coins, play time, role, status pills, joined, last login, Edit link.
- Avatars: `GET /players/avatar?swid=&thumb=&v=` on the panel calls
  `POST /player/avatar` on the web API, which returns the stored PNG as
  base64 (thumb under 1024 bytes counts as a placeholder - the full picture
  is preferred/falls back, as on the dashboard) and the panel serves it as
  `image/png` with version-based caching. The same avatar appears at 72px
  in the player page header (`/player/profile` carries the versions) and in
  the Online-now rows, joined by swid from `POST /players/avatars`
  (batched by the panel; a player with no picture gets no `<img>`). The
  Online-now World/Room cells show the server and room name parsed out of
  the raw room string - the game server's zone name (`ClubPenguin`) is not
  a world.

## Sessions

`GET /sessions` (under More; `players.view`): Island game sessions plus
Disney Mix sessions, with platform/expired/player filters and sortable
columns. Data comes from `POST /players/sessions`, which runs
`listCpiSessions`/`listMixSessions` (`player-admin.ts`): `player_sessions` (confirmed = Active, unconfirmed
= Opened) and the `*mix*session*` table found by shape, reading only an
allowlist of columns so session keys never leave the database.

A Mix **session id is stripped server-side for moderator actors** in
`routes-players.ts` (the panel also only renders it for admin/owner) -
hiding it in the UI alone wouldn't be enough since the route itself is
callable with a moderator-signed request.

## Home room cards

Home's live view (`src/live.ts` poller over SSE) makes **one card per
room**: room name + headcount as the title, then `Server:`/`Locale:` lines
parsed from the room name (`Server:Locale:Room::instance;…` - instances of
the same room merge into one card), plus one `Version:` line per distinct
client version among the occupants. Versions come from
`POST /players/versions` (web-api `player_sessions.client_version`, joined
by swid against the game server's `/online` list; rooms are split by client
version in game, so a merged room can carry several). Rooms whose names
don't parse keep the raw name and fall back to a `World:` line.

## Player editor (Edit tab)

The player page opens on **Edit** (first tab; tabs: Edit, History, Reports,
Notes, Chat). `src/pages/playerEdit.ts` renders it from
`POST /player/admin-payload` and posts to sub-paths under
`/players/<swid>/…`; each change is audited as `players.edit` with an `op`
(`edit`, `role`, `quest.complete`, `quest.remove`, `import`, `delete`,
`password`, `export`).

| Panel action | Web-api route | Who |
|---|---|---|
| Save profile/mascots (`POST …/edit`) | `POST /player/edit` → `applyProfileEdits` | `players.edit`; moderators basic fields only (server enforces: no renames, mascot XP or quest completion) |
| Change role (`POST …/role`) | `POST /player/role` → `changePlayerRole` | admin/owner; self-change, `STAFF_ADMINS` and panel-locked roles refused |
| Complete/remove quest (`POST …/quest`) | `POST /player/quest` | admin/owner |
| Export data (`GET …/export`) | `POST /player/export` | admin/owner; audit row written first - no audit row, no export |
| Import data (`POST …/import`) | `POST /player/import` | admin/owner; type-the-username confirmation, 16 MB cap, player must be offline. The route raises the listener body cap to 18 MB via per-route `maxBody` (`shared/listener.ts`); everything else stays at 64 KB |
| Set password (`POST …/password`) | `POST /player/password` | admin/owner; 6–128 chars, hash + game/Mix session deletion in one transaction |
| Delete account (`POST …/delete`) | `POST /player/delete` | admin/owner; confirmation, offline only, never own linked account; moderation records kept |

Visibility/editability on the tab itself: moderators see basic fields with
username/role locked and no account cards; nobody can edit a player whose
game role they don't outrank (own linked account excepted). The rules live
in `web-api/src/admin/player-admin.ts` (`buildDashboardUserPayload`,
`applyProfileEdits`, `changePlayerRole`, `importIntoPlayer`, `deletePlayer`,
`removePlayerQuest`, `listCpiSessions`, `listMixSessions`) - formerly the
Glacier dashboard's `routes/dashboard.ts`, moved here when that dashboard
was removed, so these routes are its only consumer now.

`players.edit` (moderator minimum) is defined in `shared/permissions.ts`;
both the pipeline and the signed listener check it.

## Binding

`src/server.ts` binds `ADMIN_PANEL_HOST` (**default `0.0.0.0`**), which is
*not* `PANEL_HOST` (the public hostname used for the Cloudflare CSRF origin
pin). Behind a tunnel that should be `ADMIN_PANEL_HOST=127.0.0.1`. On
`0.0.0.0` the panel - and its login page - is reachable from anywhere that
can route to the port; firewall it (e.g. ufw allow-list by source IP) if it
isn't behind Cloudflare/a proxy.

## Environment reference

| Variable | Where | Notes |
|---|---|---|
| `ADMIN_PANEL_SECRET` (≥64 hex) | panel, web-api, game server | **Identical everywhere.** Missing/short → admin module disabled or `bad signature` refusals. |
| `PANEL_CSRF_KEY` (≥32 chars) | panel | CSRF tokens + session-cookie key derivation. Never auto-generated. |
| `PANEL_OWNERS` | panel | Comma-separated, lowercased. Access emails in Cloudflare mode; game usernames in fallback mode. |
| `CF_ACCESS_TEAM`, `CF_ACCESS_AUD` | panel | Both set (Cloudflare mode) or both unset (fallback). |
| `PANEL_HOST` | panel | Public hostname. Default `localhost`. Used for the CSRF origin pin in Cloudflare mode. |
| `ADMIN_PANEL_HOST` | panel | Bind address. Default `0.0.0.0`. |
| `ADMIN_PANEL_PORT` / `WEBAPI_ADMIN_PORT` / `SFS_ADMIN_PORT` | panel / web-api / game | Defaults 8090 / 8091 / 8092. Panel URLs derive from the two admin ports. |
| `BUN_OPTIONS=--preload=…/src/admin/index.ts` | web-api, game env | Loads each server's admin module. Without it the server runs as plain iceberg. |

Running everything from a checkout (no `/etc/iceberg` files): Bun
auto-loads `.env` from the service's working directory, so put the variables
above in `admin-panel/.env`, `web-api/.env` and `smartfox-server/.env`
(same `ADMIN_PANEL_SECRET` in all three), and start the servers with their
preloads, e.g. `BUN_OPTIONS=--preload=$PWD/src/admin/index.ts bun run src/server.ts`
in `web-api/`.

## Deploying updates

`bash admin-panel/deploy-admin.sh` copies `admin-panel/`,
`web-api/src/admin/` and `smartfox-server/src/admin/` to
`/opt/iceberg-admin/`. The player operations above (`player-admin.ts`) are
part of that copy - no web-api core file is needed by the admin module
anymore. Core changes still go through the normal iceberg deploy.

Restart order: back up, restart `iceberg-web-api`, then `iceberg-admin`.
The game server does not need a restart for panel/web-api-only changes
(shared-file updates there are backward compatible and take effect at its
next restart - which drops everyone online). No manual DB migrations:
`avatar_images`, `player_identity.last_login_at` and panel staff linking
are created/written automatically. See `DEPLOY.md` → Updating.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Panel won't start, lists `ADMIN_PANEL_SECRET`/`PANEL_CSRF_KEY`/`PANEL_OWNERS` missing | Those three are always required; export them or use an env file / systemd `EnvironmentFile`. |
| `[ADMIN] disabled: ADMIN_PANEL_SECRET missing or short` | The web-api (or game server) process has no secret, or < 64 hex chars, in *its* environment. |
| `refused GET /online: bad signature` | Panel and that server disagree on `ADMIN_PANEL_SECRET` - or one of them is an older process started before an env change. Align all three files and restart both processes. Compare fingerprints: `grep '^ADMIN_PANEL_SECRET=' <envfile> \| md5sum`. |
| `GET /` bounces to `/login` | Fallback mode is on (no `CF_ACCESS_TEAM`/`CF_ACCESS_AUD`) and there's no session cookie. |
| Login always says "Invalid username, password, or not an admin." | Deliberately generic: wrong password, unknown user, non-staff game role, no/disabled staff row, or linked to a different account all look the same. Check the `panel.login` audit rows and the web-api log. |
| Directory shows "The web API isn't answering" | Web-api admin module down/disabled (see above) or wrong `WEBAPI_ADMIN_PORT`. The online list (game server) still works. |
| Avatar images 404 | No picture stored for that player yet, or the stored thumb/full blob doesn't match the current profile colour. |


