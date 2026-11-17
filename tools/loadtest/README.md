# loadtest — load & abuse harness

Generates **hostile traffic** to find where the server breaks *before* real
players (or attackers) do. Run it **only against infrastructure you own and
intend to stress.** It speaks the real protocol: it reuses
`smartfox-server/src/sfs-wire.ts` for exact SFS2X framing and the real WebAPI
auth + room-join flow.

```sh
bun tools/loadtest/main.ts <scenario> --webapi <url> --game <host:port> [flags]
bun tools/loadtest/main.ts help
```

Every scenario is a **ramp**: it steps the load up, holds each level, and
measures a **victim probe** — a legitimate, cheap request fired *during* the
load. The breaking point is the level where the victim's experience degrades
(error rate past `--error-rate`, default 10%, or p95 past `--p95`, default
2000 ms), not where the attacker's own sockets fail. It stops at the first
breach and prints the last healthy level. `Ctrl-C` stops cleanly.

A non-localhost `--webapi` requires `--yes` to confirm you own the target.

## Scenarios

| Scenario | Ramps | Finds |
|---|---|---|
| `capacity` | concurrent logged-in players | max concurrent players; join latency under load |
| `conn-flood` | simultaneous game connections | `MAX_CONNECTIONS`, per-IP cap, connect-rate cap, accept backlog |
| `slowloris` | held half-open logins | `MAX_PENDING_LOGINS`, whether `LOGIN_TIMEOUT_MS` keeps real logins flowing |
| `packet-flood` | packets/sec | `MAX_PACKETS_PER_SEC` enforcement, per-packet CPU cost |
| `oversized` | frame size (KB) | `MAX_MESSAGE_SIZE` handling (healthy = no breaking point) |
| `webapi` | concurrent HTTP workers | auth rate limits, **210k-round password-hash CPU DoS**, per-account/IP 429s |
| `xff-probe` | — (security test) | whether per-IP limits can be bypassed by spoofing `X-Forwarded-For` |
| `provision` | — | registers a reusable pool of accounts for `capacity` |

## Before a run

- `--game` defaults to the `--webapi` host on port `9933`. Add `--ws` to test
  the WebSocket transport (8080/8088) instead of raw TCP.
- `--json <file>` writes the full per-step results.

## capacity needs accounts

`capacity` logs in **real** accounts, so provision a pool first. Provisioning
writes real rows to the live DB (prefixed `loadtest_` so you can purge them):

```sh
# Registration is limited to 5/hour/address by default. For a big pool either
# raise AUTH_REGISTER_PER_HOUR on the server for the run, or pace it.
bun tools/loadtest/main.ts provision --webapi https://box:3000 --yes \
    --count 500 --pool tools/loadtest/accounts.json --pace 200

bun tools/loadtest/main.ts capacity --webapi https://box:3000 --game box:9933 --yes \
    --pool tools/loadtest/accounts.json --world Iceberg --room Town \
    --start 50 --step 50 --max 1000 --json cap.result.json
```

`accounts.json` holds real credentials and is gitignored.

## realistic — simulated real players (the launch number)

`capacity` proves joins scale; `realistic` asks how many *real-acting* players
the box serves. Each bot makes the real client's login burst (~21 calls incl.
the password hash), joins a room weighted to Town/Beach/MtBlizzard/Boardwalk/
Diving (igloos 5%), logs in over WebSocket, runs the two notification pollers
(2→5→10 s back-off), and then walks (one `l.a` every 200 ms, 30% of the time),
chats (~1 per 2 min, through verify + signed `chat.msg`), emotes, changes
outfit, claims rewards, changes room (~every 4 min) and churns (2%/min). One
observer per busy room measures **move lag** (send → other players receive).

Each level (default 50, 100, …, held 3 min) is graded green / amber / breach
on join p95, move lag p95, web API p95 per group and error rate, and the run
stops at the first breach:

```sh
# on the box, from /home/ubuntu/lt, through nginx (real TLS path), sampling the box
bun tools/loadtest/main.ts realistic --webapi https://127.0.0.1 --game 127.0.0.1:8443 --wss \
    --servername <public host> --spread --pool tools/loadtest/accounts.json \
    --sample --db /var/lib/iceberg/cpi_data.db --json real.result.json
```

It prints **comfortable / degraded / breaks** and what gave first, with CPU per
process (web, game, nginx, harness). The harness shares the box, so the result
is a **lower bound**. Mix AES is not simulated (plain JSON). Every rate, room
weight and threshold band is a flag (`help`). Provision at least max + 5
observers + ~20% spare for churn.

## Cleanup — so you never touch the DB by hand

Sockets and timers are always closed when a run ends (and on `Ctrl-C`). The
**database** is not auto-cleaned: `provision` and `webapi --mode register` both
create real accounts (all prefixed `loadtest_`), plus the guest tokens and API
keys that come with them. Remove all of it in one go, **on the box** (it opens
the DB file directly):

```sh
bun tools/loadtest/main.ts cleanup --db web-api/src/cpi_data.db --dry-run   # preview
bun tools/loadtest/main.ts cleanup --db web-api/src/cpi_data.db             # apply
bun tools/loadtest/main.ts cleanup --db web-api/src/cpi_data.db --purge-expired  # also drop expired tokens/keys
```

It is scoped strictly to accounts whose username starts with the prefix
(`--prefix`, default `loadtest_`) and every row keyed to them across the schema;
it never touches a real player. `--dry-run` shows what would go first. Verified
by `tools/loadtest-cleanup-test.ts`. After cleanup, delete `accounts.json`.

## xff-probe — the one to run first

Because the box sits behind a proxy with `TRUST_PROXY` set, the server trusts
the right-most `X-Forwarded-For` entry. **Through the proxy** that's the real
client address (safe). **Directly against the origin port** the client's own
spoofed header is trusted, defeating every per-IP limit. Run it against *both*
and compare:

```sh
bun tools/loadtest/main.ts xff-probe --webapi https://box          --yes  # via proxy: expect OK
bun tools/loadtest/main.ts xff-probe --webapi http://ORIGIN-IP:3000 --yes  # direct: expect FINDING if reachable
```

A `FINDING (HIGH)` against the origin means the origin ports are reachable past
the proxy. **Fix:** firewall `3000 / 9933 / 8080 / 8088` so only the proxy can
reach them.

## Suggested pre-launch sequence

1. `xff-probe` against the origin — confirm it's firewalled to the proxy.
2. `conn-flood`, `slowloris`, `packet-flood`, `oversized` — DoS resistance.
3. `webapi --mode login --username <a real account>` — the hash-CPU vector.
4. `provision` then `capacity` — the number you actually care about: how many
   concurrent players the box serves before join latency degrades.
5. `cleanup` — remove the accounts the run created.

## Running against an OVH box

OVH has automatic edge DDoS mitigation (VAC). A flood sent across the internet
from one host can trip it, which either null-routes the box for a while or
silently scrubs your traffic — both make the results meaningless and can briefly
cut you off. For trustworthy numbers, run the harness **on the box itself**
(against `127.0.0.1`, which skips the edge) or from another host inside the same
network, and ramp up gradually. Keep an eye on the server logs and the box's CPU
while it runs; `Ctrl-C` stops cleanly at any point.

## Tests

- `bun tools/loadtest-metrics-test.ts` — pure logic (percentiles, breaking-point
  detection, ramp sequencing).
- `bun tools/loadtest-smoke-test.ts` — spins up a throwaway server and drives
  every scenario end to end (no real data touched).
