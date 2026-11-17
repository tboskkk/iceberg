#!/usr/bin/env bun
// CPI load / abuse harness — one CLI over every scenario.
//
//   bun tools/loadtest/main.ts <scenario> --webapi URL --game host:port [flags]
//
// Scenarios: capacity | conn-flood | slowloris | packet-flood | oversized |
//            webapi | xff-probe | provision
//
// Run `bun tools/loadtest/main.ts help` for the full flag list.
// Generates hostile traffic: only against infrastructure you own.
import { banner, hostPort, isRemote, type Target, type Transport } from "./lib/target.ts";
import { DEFAULT_THRESHOLDS, type Thresholds } from "./lib/ramp.ts";
import { verdict, writeJson } from "./lib/report.ts";
import type { RampCtx, RampResult } from "./lib/runner.ts";
import { provision } from "./lib/accounts.ts";
import { cleanup } from "./lib/cleanup.ts";

type Args = Record<string, string | boolean>;
function parseArgs(argv: string[]): { cmd: string; args: Args } {
  const cmd = argv[0] ?? "help";
  const args: Args = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) args[key] = true;
      else { args[key] = next; i++; }
    }
  }
  return { cmd, args };
}
const num = (v: string | boolean | undefined, d: number) => (v === undefined || v === true ? d : Number(v));
const str = (v: string | boolean | undefined, d: string) => (v === undefined || v === true ? d : String(v));

const HELP = `CPI load / abuse harness

  bun tools/loadtest/main.ts <scenario> --webapi <url> --game <host:port> [flags]

Scenarios
  capacity       Ramp real logged-in players; find max concurrent. Needs --pool.
  conn-flood     Open many game connections; find the connection/ rate caps.
  slowloris      Hold half-open logins; test the pending-login pool.
  packet-flood   Rising packets/sec; test the packet-rate cap and CPU cost.
  oversized      Frames up to/over 1 MB; test MAX_MESSAGE_SIZE handling.
  webapi         HTTP flood (default: login hash-CPU DoS). --mode login|register|get.
  xff-probe      SECURITY: can per-IP limits be bypassed via X-Forwarded-For?
  realistic      Ramp simulated REAL players (walk, chat, rooms, pollers); grade by join
                 time, move lag, web API latency, errors. Needs --pool. See README.
  provision      Register a reusable pool of accounts for capacity / realistic.
  cleanup        Remove every account the harness made (and their rows). On the box.

Target
  --webapi <url>        WebAPI base, e.g. https://box:3000  (required)
  --game <host:port>    Game server, e.g. box:9933          (default: webapi host:9933)
  --ws | --wss | --tcp  Game transport (default: tcp). --wss goes through a TLS proxy.
  --servername HOST     Public host name for TLS SNI + Host when targeting 127.0.0.1 via nginx.
  --yes                 Required to run against a non-localhost target.

Ramp (scenario-dependent defaults)
  --start N  --step N  --max N  --mult   Level sequence (--mult multiplies by step).
  --hold MS             How long to hold each level (default 4000).
  --spread              Vary source IP (127/8) and X-Forwarded-For per connection so
                        ONE host exercises the global limits, not the per-IP cap.
                        Use when running on the box against 127.0.0.1 (TRUST_PROXY on).
  --error-rate F        Victim error-rate that counts as broken (default 0.1).
  --p95 MS              Victim p95 latency that counts as broken (default 2000).
  --json FILE           Write full results as JSON.

provision
  --count N  --pool FILE  [--prefix P] [--pace MS] [--xff-base 203.0.113]

cleanup (run on the box; no --webapi needed)
  --db <path>   DB file (default web-api/src/cpi_data.db)
  [--prefix P]  account prefix to remove (default loadtest_)
  [--dry-run]   show what would be removed without deleting
  [--purge-expired]  also delete expired guest tokens / API keys left by floods
  [--purge-unbound-keys]  also delete anonymous (never-logged-in) API keys the floods mint in bulk

capacity
  --pool FILE  [--world Iceberg] [--room Town] [--lang en] [--move-ms 2000] [--client-version V]

realistic (run ON the box through nginx for the real TLS path)
  --pool FILE  [--lang en_US] [--start 50 --step 50 --max 1000] [--hold 180000] [--seed N]
  [--sample [--db /var/lib/iceberg/cpi_data.db] [--sample-out realistic.samples.jsonl]]
  rates: --walk-duty 0.3 --move-interval-ms 200 --chat-per-min 0.5 --emote-per-min 0.333
         --outfit-per-min 0.2 --reward-per-min 0.2 --room-change-mean-ms 240000 --churn-per-min 0.02
         --room-weights "Town=30,Beach=20,MtBlizzard=15,Boardwalk=15,Diving=10,igloo=5,..."
  bands "green,breach": --join-ms 1000,2000 --move-lag-ms 250,1000 --api-ms 500,1000 --errors 0.005,0.02

webapi
  --mode login|register|get  [--username <real account for the hash test>] [--route /path]

packet-flood / conn-flood / slowloris
  --conns N (flood sockets, packet-flood)   --trickle (slowloris keep-alive bytes)`;

function buildTarget(args: Args): Target {
  const webapi = str(args.webapi, "");
  if (!webapi) { console.error("error: --webapi <url> is required.\n"); console.error(HELP); process.exit(2); }
  const webHost = webapi.replace(/^\w+:\/\//, "").split(/[:/]/)[0] ?? "localhost";
  const game = args.game ? hostPort(String(args.game), 9933) : { host: webHost, port: 9933 };
  const transport: Transport = args.wss ? "wss" : args.ws ? "ws" : "tcp";
  return { webapi: webapi.replace(/\/$/, ""), gameHost: game.host, gamePort: game.port, transport, servername: args.servername ? String(args.servername) : undefined };
}

function thresholds(args: Args): Thresholds {
  return {
    maxErrorRate: num(args["error-rate"], DEFAULT_THRESHOLDS.maxErrorRate),
    maxP95Ms: num(args.p95, DEFAULT_THRESHOLDS.maxP95Ms),
    stopOnZeroOk: DEFAULT_THRESHOLDS.stopOnZeroOk,
  };
}

async function main() {
  const { cmd, args } = parseArgs(Bun.argv.slice(2));
  if (cmd === "help" || cmd === "--help" || cmd === "-h") { console.log(HELP); return; }

  // cleanup runs ON the box against the DB file; it needs no network target.
  if (cmd === "cleanup") {
    const dbPath = str(args.db, "web-api/src/cpi_data.db");
    if (!(await Bun.file(dbPath).exists())) { console.error(`error: database not found: ${dbPath}\nPass --db <path> (run this on the box where the DB lives).`); process.exit(2); }
    const prefix = str(args.prefix, "loadtest_");
    const dryRun = !!args["dry-run"];
    const r = cleanup(dbPath, prefix, { dryRun, purgeExpired: !!args["purge-expired"], purgeUnboundKeys: !!args["purge-unbound-keys"] });
    console.log(`cleanup ${dryRun ? "(dry run) " : ""}on ${dbPath}, prefix "${prefix}"`);
    console.log(`  ${r.accounts.length} matching account(s)`);
    const total = Object.values(r.deletedByTable).reduce((a, b) => a + b, 0);
    for (const [t, n] of Object.entries(r.deletedByTable)) console.log(`    ${t}: ${n}`);
    console.log(`  ${total} row(s) ${dryRun ? "would be removed" : "removed"} across ${Object.keys(r.deletedByTable).length} table(s)`);
    if (args["purge-expired"]) console.log(`  expired: ${r.expiredTokens} token(s), ${r.expiredApiKeys} api key(s) ${dryRun ? "would be removed" : "removed"}`);
    if (args["purge-unbound-keys"]) console.log(`  unbound api keys: ${r.unboundApiKeys} ${dryRun ? "would be removed" : "removed"}`);
    if (dryRun) console.log("  (dry run — nothing was deleted; re-run without --dry-run to apply)");
    return;
  }

  const target = buildTarget(args);
  if (isRemote(target) && !args.yes) {
    console.error(banner(target, cmd, {}));
    console.error("\nThis target is not localhost. Re-run with --yes to confirm you own it and mean to stress it.");
    process.exit(2);
  }

  const abort = { stop: false };
  const log = (s: string) => console.log(s);
  process.on("SIGINT", () => { if (abort.stop) process.exit(130); abort.stop = true; log("\n^C — stopping after this step; press again to force-quit."); });

  const ctx: RampCtx = { target, thresholds: thresholds(args), holdMs: num(args.hold, 4000), abort, log };
  const mult = !!args.mult;
  const spread = !!args.spread; // vary source IP (127/8) / X-Forwarded-For so one host exercises global, not per-IP, limits

  if (cmd === "provision") {
    const file = str(args.pool, "tools/loadtest/accounts.json");
    const count = num(args.count, 100);
    log(banner(target, "provision", { count, pool: file, prefix: str(args.prefix, "loadtest_") }));
    const pool = await provision({
      webapi: target.webapi, count, file, prefix: str(args.prefix, "loadtest_"),
      paceMs: num(args.pace, 0), spread, xffBase: args["xff-base"] ? String(args["xff-base"]) : undefined,
      onProgress: (done, total, err) => { if (err) log(`  ${done}/${total} FAILED: ${err}`); else if (done % 25 === 0 || done === total) log(`  provisioned ${done}/${total}`); },
    });
    log(`\nPool now holds ${pool.accounts.length} accounts -> ${file}`);
    log("Purge later by removing accounts whose username starts with the prefix.");
    return;
  }

  let result: RampResult | null = null;
  switch (cmd) {
    case "capacity": {
      const { run } = await import("./scenarios/capacity.ts");
      log(banner(target, cmd, { pool: str(args.pool, "tools/loadtest/accounts.json"), world: str(args.world, "Iceberg"), room: str(args.room, "Town") }));
      result = await run(ctx, {
        start: num(args.start, 25), step: num(args.step, 25), max: num(args.max, 500), mult,
        poolFile: str(args.pool, "tools/loadtest/accounts.json"),
        world: str(args.world, "Iceberg"), lang: str(args.lang, "en"), room: str(args.room, "Town"),
        clientVersion: args["client-version"] ? String(args["client-version"]) : undefined,
        moveIntervalMs: num(args["move-ms"], 2000), spread,
      });
      break;
    }
    case "realistic": {
      const { run, report } = await import("./scenarios/realistic.ts");
      const { behaviourFromArgs, thresholdsFromArgs } = await import("./lib/cli-options.ts");
      const behaviour = behaviourFromArgs(args), rt = thresholdsFromArgs(args);
      const pool = str(args.pool, "tools/loadtest/accounts.json");
      log(banner(target, cmd, { pool, ramp: `${num(args.start, 50)}..${num(args.max, 1000)} step ${num(args.step, 50)}`, hold: `${num(args.hold, 180_000)} ms` }));
      const r = await run(ctx, {
        start: num(args.start, 50), step: num(args.step, 50), max: num(args.max, 1000), mult,
        holdMs: num(args.hold, 180_000), poolFile: pool, lang: str(args.lang, "en_US"), behaviour, thresholds: rt, spread,
        seed: args.seed !== undefined ? num(args.seed, 1) : undefined,
        sample: args.sample ? { out: str(args["sample-out"], "realistic.samples.jsonl"), dbPath: args.db ? String(args.db) : undefined } : undefined,
      });
      log(report(r));
      if (args.json) { writeJson(String(args.json), r); log(`\nFull results -> ${args.json}`); }
      return;
    }
    case "conn-flood": {
      const { run } = await import("./scenarios/conn-flood.ts");
      log(banner(target, cmd, { ramp: `${num(args.start, 50)}..${num(args.max, 3000)}` }));
      result = await run(ctx, { start: num(args.start, 50), step: num(args.step, 50), max: num(args.max, 3000), mult, spread });
      break;
    }
    case "slowloris": {
      const { run } = await import("./scenarios/slowloris.ts");
      log(banner(target, cmd, { ramp: `${num(args.start, 25)}..${num(args.max, 500)}` }));
      result = await run(ctx, { start: num(args.start, 25), step: num(args.step, 25), max: num(args.max, 500), mult, trickle: !!args.trickle, spread });
      break;
    }
    case "packet-flood": {
      const { run } = await import("./scenarios/packet-flood.ts");
      log(banner(target, cmd, { conns: num(args.conns, 8), ramp: `${num(args.start, 200)}..${num(args.max, 20000)} pkts/s` }));
      result = await run(ctx, { start: num(args.start, 200), step: num(args.step, 200), max: num(args.max, 20000), mult, conns: num(args.conns, 8), spread });
      break;
    }
    case "oversized": {
      const { run } = await import("./scenarios/oversized.ts");
      log(banner(target, cmd, { ramp: `${num(args.start, 64)}..${num(args.max, 2048)} KB` }));
      result = await run(ctx, { start: num(args.start, 64), step: num(args.step, 256), max: num(args.max, 2048) });
      break;
    }
    case "webapi": {
      const { run } = await import("./scenarios/webapi.ts");
      const mode = str(args.mode, "login") as "login" | "register" | "get";
      log(banner(target, cmd, { mode, ramp: `${num(args.start, 5)}..${num(args.max, 200)} workers` }));
      result = await run(ctx, {
        start: num(args.start, 5), step: num(args.step, 5), max: num(args.max, 200), mult, mode,
        username: args.username ? String(args.username) : undefined, route: args.route ? String(args.route) : undefined, spread,
      });
      break;
    }
    case "xff-probe": {
      const { run } = await import("./scenarios/xff-probe.ts");
      log(banner(target, cmd, {}));
      await run(ctx);
      return;
    }
    default:
      console.error(`unknown scenario: ${cmd}\n`); console.error(HELP); process.exit(2);
  }

  if (result) {
    log(verdict(result.scenario, result.conclusion));
    if (args.json) { writeJson(String(args.json), result); log(`\nFull results -> ${args.json}`); }
  }
}

main().catch((e) => { console.error("\nharness error:", e); process.exit(1); });
