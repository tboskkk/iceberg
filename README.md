# Glacier

A from-scratch server recreation for **Club Penguin Island** (Disney, shut
down in 2018), for preservation. The goal is full online play: multiplayer with a server that is authoritative over the game state.

This is a fan project, and it is not affiliated with or endorsed by Disney.

## What's here

| Directory | What it is |
|---|---|
| [`smartfox-server/`](smartfox-server/) | The realtime multiplayer server. A from-scratch reimplementation of the SmartFoxServer wire protocol in TypeScript, speaking both SmartFoxServer 2X (SFS2X) and SmartFoxServer 3 clients. It needs no SmartFoxServer install, no Java and no license. |
| [`web-api/`](web-api/) | The REST/HTTP backend: accounts and login (Guest Controller), Mix, inventory, catalog, quests, rewards, igloos and the rest of what the client calls outside the realtime connection. |
| [`cdn-server/`](cdn-server/) | The mocked Google Storage CDN for CPI and Disney Mix: client bundles, manifests and boot files, served separately from the web API. |
| [`admin-panel/`](admin-panel/) | The staff-only admin panel: moderation, the player directory and editor, reports, a hash-chained audit log, and CDN boot/content management, talking to signed admin listeners in the other servers. |
| [`tools/`](tools/) | Developer and test tooling: end-to-end test scripts for the web API and game server (each runs against a throwaway database), plus helpers for checking names, building Mix boot config/content, and seeding/importing CDN releases. |
| [`docs/`](docs/) | Protocol reference: every SFS2X extension command (`SMARTFOX_PACKETS_DOCUMENTATION.md`) and every WebAPI endpoint (`API_ENDPOINTS_DOCUMENTATION.md`). |

All of the servers run on [Bun](https://bun.sh) (1.3 or newer) and need no
build step. The admin panel is optional staff tooling; see its
[`DEPLOY.md`](admin-panel/DEPLOY.md) before running it.

## Running it

```sh
# Terminal 1 - WebAPI (http://localhost:3000)
cd web-api && bun install && bun start

# Terminal 2 - game server (tcp 9933, plus 8080 and 8088 for OpenCPI clients)
cd smartfox-server && bun start

# Terminal 3 - CDN server (http://localhost:3050) for client bundles and boot files
cd cdn-server && bun install && bun start
```

Then point the retail 1.13.0 client at your machine. Set the network
hosts (`GameServerHost`, `CPAPIServicehost`, `GuestControllerHostUrl`,
`MixAPIHostUrl`) in the client's built-in Tweaker console. The game
server also accepts the OpenCPI client's WebSocket transport on the
same ports, from both its older SFS2X builds and its newer SFS3 builds.

The game server and WebAPI talk to each other over localhost: the game server
grants rewards server-to-server, and the WebAPI pushes player-data
changes back. The admin panel, when enabled, reaches the other servers'
signed admin listeners on loopback. See each directory's README for ports and
environment variables.

## Status

**Working, verified against real clients (retail 1.13.0 and OpenCPI):**
- Full SFS2X wire protocol: handshake, login, room join, ping, user
  variables, raw TCP and WebSocket transports, and the MMO items used for
  scheduled world objects (the Boardwalk geysers).
- Multiple players in one room can see each other and each other's
  movement, with join and leave handled correctly.
- Chat, including the encrypted chat key exchange.
- Quests: setting quest state, completing objectives and granting rewards.
- Gear, pickups, consumable inventory, membership refresh, player location
  and state validation.
- SmartFoxServer 3 clients (the newer OpenCPI builds, which are what live
  players use), alongside SFS2X ones in the same room.
- Using consumables where other players can see it (`con.use` /
  `con.reuse`): one-shot props, party blasters and pinatas as MMO items
  with a countdown and coin rewards for nearby players, and trays that
  other players can take from.
- The whole WebAPI.
- Party games, tested live with the OpenCPI client: Find Four, Scavenger
  Hunt, Dance Battle and the tube races. The server owns the rules, timers,
  placements and rewards.

**Implemented, not yet checked with the real client:**
- Crate Co's snowball targets at Mt Blizzard (Island Targets) and the
  scheduled world objects, both from Disney's own server data. Games start
  on the clock tower's 5-minute schedule (staff can start one with
  `:crateco`), the server decides hits from each throw, and the final win
  pays everyone in the reward zone who hit and keeps the room's win streak.
  The hit check is deliberately lenient and logs every throw (`[TARGETS]`)
  until a live test tunes it.
- Party rotation: the web API keeps a yearly party calendar and an admin
  override (`:admin-party`), publishes it at `/cdn/party-schedule.json`, and
  the game server gates world data on it. Clients need a patch to follow it.
- Fish Bucket ("Ink or Swim"), the last party game: 2 to 4 players, a
  server-owned deck and turns. How the retail client's Fish and Start
  buttons reach a server is unconfirmed, so idle turns are dealt a card and
  the invitation starts by itself; the first live round settles it.
- Daily challenges counted by the server (`task.c`), including shared
  community challenges, with rewards paid once and only when complete.
  The server evaluates the scene switches most challenges depend on
  (trigger volumes, sitting, held items, outfits, interactions, "N players
  here at once") against each player's position and state.
- Igloo update broadcasts (`room.igloo_updated`) and room transient data
  (`zone.transfer`), which carries a held consumable into the next room.

**Not done yet:**
- A few daily challenges whose scene objects aren't in the game data
  (some event and zone-less ones), and the ones based on catalog
  submissions, consumable purchases and custom clothing.

## License

Based on Iceberg by [tboskkk](https://github.com/tboskkk), licensed under [AGPL-3.0](LICENSE). If you run a modified version as a public server,
you have to share your changes.

## Credits
Special thanks to the following people who have made Glacier possible:

> [broimluna](https://github.com/broimluna)

> [wednesday2024](https://github.com/wednesday2024)

> [shinonasada9](https://github.com/shinonasada9)

## Disclaimer

Iceberg is an unofficial fan project made for preservation. It is not
affiliated with, endorsed by or sponsored by Disney.

Club Penguin, Club Penguin Island, and their characters, names, art, music
and original game files belong to Disney and their other rights holders. The
license in this repository covers this project's own code. It gives no rights
to any of that material, including original game data or files found here or
in the repository's history.

If you are a rights holder with a concern, please open an issue.
