# web-api

Club Penguin Island's REST/HTTP backend: Guest Controller (accounts and
login), Mix, inventory, catalog, quests, rewards, igloos, the Disney
Store and everything else the client called outside the realtime
SmartFox connection. It runs on Bun with Express and `bun:sqlite`.

```sh
bun install
bun start
```

The SQLite database (`cpi_data.db`) is created in the working directory
on first run.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP listen address. Use `HOST=127.0.0.1` when a reverse proxy on the same machine is the only way in. |
| `GAME_SERVER_IP` / `GAME_SERVER_PORT` | `127.0.0.1` / `9933` | The game server address handed to clients on room join. Ports (this and `PORT`) must be numbers; anything else stops startup. |
| `ICEBERG_DB_PATH` | `src/cpi_data.db` | SQLite database file. (`DB_PATH` is read into `config.ts` but has never been used, so it has no effect.) |
| `JOIN_SIGNING_KEY` | *(auto)* | Key that signs `joinRoomData` for the SmartFox login. Must match `smartfox-server`. If unset, both servers share a random key in `<repo>/.iceberg-join-key`, created on first start. |
| `INTERNAL_API_SECRET` | *(derived)* | Shared secret for the internal bridge with `smartfox-server`, required on every internal call in both directions. If unset, both servers derive it from `JOIN_SIGNING_KEY`. If set, it must match on both. |
| `SFS_NOTIFY_PORT` | `9339` | The game server's notify port on 127.0.0.1, where player-data changes are pushed. Must match `smartfox-server`. |
| `STAFF_ADMINS` | *(empty)* | Comma-separated usernames (exact case) that are always admins for the game server's staff commands. Name accounts that already exist. |
| `ADMIN_PANEL_SECRET` | *(unset: admin module disabled)* | Shared secret (at least 64 hex chars, `openssl rand -hex 32`) for the admin panel's signed listener. Must be identical in the panel, web-api and game-server env files. See the admin section below. |
| `WEBAPI_ADMIN_PORT` | `8091` | Port of the signed admin listener (127.0.0.1 only), when the admin preload below is enabled. |
| `AUTH_LOGIN_PER_MIN` | `10` | Guest logins allowed per address per minute. `0` turns the limit off. Past it (and past `AUTH_ACCOUNT_FAILS_PER_15MIN`) the client shows its "locked out due to too many login attempts" message. |
| `AUTH_REGISTER_PER_HOUR` | `5` | Registrations allowed per address per hour. `0` turns it off. |
| `GAME_API_PER_ACCOUNT_PER_MIN` | `600` | Game API calls one logged-in account may make per minute; past it the answer is 429. A room load makes a few dozen calls, so this only stops scripts. `0` turns it off. |
| `GAME_API_PER_IP_PER_MIN` | `1500` | Game API calls one address may make per minute, with or without a login (bad tokens count). Set high because players can share an address (a school); behind a proxy, set `TRUST_PROXY` so it counts the real client. `0` turns it off. |
| `AUTH_APIKEY_PER_MIN` | `30` | API keys issued per address per minute. `0` turns it off. |
| `AUTH_ENCRYPTION_KEY_PER_MIN` | `30` | Encryption keys (`POST /encryption-trusted/v1/encryptionKey`) issued per address per minute. `0` turns it off. |
| `MIX_CHAT_MESSAGES_PER_MIN` | `30` | Mix chat messages (text, sticker, gag, game state) one user may send per minute; more get HTTP 429 (the SDK shows THROTTLED). `0` turns it off. |
| `AUTH_ACCOUNT_FAILS_PER_15MIN` | `10` | Failed logins to one account (from any address) before its logins are refused until the 15 minutes are up, except from addresses that have logged into it before. `0` turns it off. |
| `DEFAULT_WORLD` | `Iceberg` | The world new joins land in when the client doesn't name one, listed first: `Alpine`, `Blizzard`, `Glacier`, `Iceberg` or `Summit`. Anything else stops startup. |
| `ROOM_CAP` | `100` | Players one room or igloo takes (per world; every client version shares it). A join past it gets `409 {"code":1000}`; the client retries the room without a world and `GET /game/v1/rooms` sends it to the first world with space (an igloo shows the client's igloo-full prompt). Moderators, admins and an igloo's owner always get in. Population bars scale to it, so FIVE ("full" in the server list) means at the cap. Set the same value for the game server. |
| `TRUST_PROXY` | *(off)* | The number of reverse proxies in front of the web API (e.g. `1` for nginx or Cloudflare alone). The client's address for the limits above is then read that many entries from the right of `X-Forwarded-For`; entries further left come from the client and are ignored. Leave it unset without a proxy. IPv6 addresses are limited per /64. |
| `CORS_ORIGINS` | *(off)* | Pages on other domains that may call this server, comma separated (e.g. `https://play.example.com`). Only needed for a WebGL client whose page isn't on the web API's own address. Exact origins only, no `*`. Set the same value for the CDN server. |
| `LEGACY_PASSWORD_CLAIM` | *(off)* | `1` lets the first login to an account that has no password set one. Only for old databases from before passwords existed: it lets anyone who knows the name take such an account. |
| `ICEBERG_DEBUG_ERRORS` | *(off)* | `1` puts error messages and stack traces in error responses. Local development only: the log always has them. |
| `FISHING_MIN_CATCH_MS` / `FISHING_MIN_CAST_MS` | `3000` / `5000` | A fishing catch sooner than this after its cast pays nothing; casts closer together than this are refused (429). |

## Admin panel listener (optional)

With `BUN_OPTIONS=--preload=<repo>/web-api/src/admin/index.ts` in the
environment, this server also runs the admin panel's signed listener
(127.0.0.1:`WEBAPI_ADMIN_PORT`, default 8091) from `src/admin/`: player
search/profile/history, the player directory and sessions, penguin
pictures, the player editor operations (`routes-players.ts`), the fallback
login password check (`routes-auth.ts`, `POST /login/verify`), moderation,
reports, chat, dailies and parties. (The CDN's routes live in cdn-server;
this server only reads its releases for the party schedule.) Without the preload (or without a
valid `ADMIN_PANEL_SECRET`) the server runs as plain iceberg. The panel
binds and authenticates separately; see
[`../docs/ADMIN_PANEL.md`](../docs/ADMIN_PANEL.md) and
[`../admin-panel/DEPLOY.md`](../admin-panel/DEPLOY.md).

## Talking to the game server

- `smartfox-server` calls `POST /api/internal/grant-reward`,
  `/api/internal/add-coins` and `/api/internal/quest-objective` when its
  own game logic decides something was earned. A call must come from
  localhost, carry the shared secret, and not have been relayed by a
  reverse proxy (any `X-Forwarded-For`, `Forwarded` or `X-Real-IP` header
  is refused, since a proxy on the same machine also connects from
  localhost).
- `src/smartfoxNotifier.ts` pushes player-data changes to the game
  server's notify port (9339).
- Every client version shares the same rooms. The content identifier in
  the signed room name starts with a fixed `1` (the client puts the same
  in its own room identifiers), and the game server keys rooms by that
  name, so the room cap, room lists and populations count all versions
  together. The `X-CP-Client-Version` header is stored with the session
  for the admin panel; a missing or malformed one is stored as
  `content.clientVersion` from `src/config.ts` (1.13.0).

Response signatures (`SignedResponse<T>`) are placeholders. The client
never verifies them. Anti-tamper comes from the server checking requests
against its own state instead of trusting what the client sends. That
work is ongoing: `PUT /reward/v1` (the client's echo of a reward) is a
no-op, and `tools/economy-test.ts` lists what is checked so far.

Prices (consumables, clothing templates, decorations, igloo structures)
come from `data/prices.json`, generated from the client's static game
data.

The endpoint reference is in
[`../docs/API_ENDPOINTS_DOCUMENTATION.md`](../docs/API_ENDPOINTS_DOCUMENTATION.md).
