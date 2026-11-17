// End-to-end smoke test for the load harness: spins up a throwaway web-api +
// game server (via lib/harness.ts, so no real data is touched) and drives every
// scenario at tiny scale against them, asserting each runs and reports sanely.
// This verifies the harness itself; the real breaking-point numbers come from
// running it against the box.
import crypto from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { startGameServer } from "./lib/sfs-client.ts";
import { provision } from "./loadtest/lib/accounts.ts";
import type { RampCtx } from "./loadtest/lib/runner.ts";
import type { Target } from "./loadtest/lib/target.ts";
import { DEFAULT_THRESHOLDS } from "./loadtest/lib/ramp.ts";
import { LoadClient, joinRoom, sleep } from "./loadtest/lib/loadclient.ts";
import { MoveLag } from "./loadtest/lib/movelag.ts";
import { SimPlayer, makePlayerMetrics, CHAT_LINES } from "./loadtest/lib/player.ts";
import { DEFAULT_BEHAVIOUR, mulberry32 } from "./loadtest/lib/behaviour.ts";

const { check, finish } = makeChecker();
const quiet = () => {};
const key = crypto.randomBytes(32).toString("hex");

const api = await startWebApi({ env: { JOIN_SIGNING_KEY: key, ROOM_CAP: "3" } }) // tiny cap so capacity overflows a world;
const gs = await startGameServer(api, key);
const target: Target = { webapi: api.base, gameHost: "127.0.0.1", gamePort: gs.port, transport: "tcp" };
const mkCtx = (log: (s: string) => void = quiet): RampCtx => ({
  target, thresholds: { ...DEFAULT_THRESHOLDS, maxErrorRate: 0.5, maxP95Ms: 60_000 }, holdMs: 300, abort: { stop: false }, log,
});

try {
  // provision + capacity
  const poolFile = join(mkdtempSync(join(tmpdir(), "loadtest-")), "accounts.json");
  const pool = await provision({ webapi: api.base, count: 6, file: poolFile, prefix: "smoke_" });
  check(pool.accounts.length === 6 && pool.accounts.every((a) => a.accessToken && a.swid), `provisioned 6 real accounts (${pool.accounts.length})`);

  {
    const { run } = await import("./loadtest/scenarios/capacity.ts");
    const r = await run(mkCtx(), { start: 2, step: 2, max: 4, mult: false, poolFile, world: "Iceberg", lang: "en", room: "Town", moveIntervalMs: 500 });
    const firstOk = r.steps[0]?.summary.ok ?? 0;
    check(r.steps.length >= 1 && firstOk >= 1, `capacity brought real players online (level 1: ${firstOk} joined)`);
    check(Number.isFinite(r.steps[0]!.summary.p50), "capacity recorded join latency");
    const last = r.steps[r.steps.length - 1]!;
    check(last.summary.ok === 2 && /Iceberg 3/.test(last.note ?? "") && /Alpine 1/.test(last.note ?? ""),
      `capacity follows room-full overflow into the next world (${last.note})`);
  }

  // game actions + observer (two players in the same room)
  {
    const [a, b] = [pool.accounts[4]!, pool.accounts[5]!];
    const ja = await joinRoom(api.base, a.accessToken, "Iceberg", "en_US", "Beach");
    const jb = await joinRoom(api.base, b.accessToken, ja.world, "en_US", "Beach");
    const A = new LoadClient("127.0.0.1", gs.port, "tcp", a.username, ja.joinRoomData);
    const B = new LoadClient("127.0.0.1", gs.port, "tcp", b.username, jb.joinRoomData);
    await A.open(); await B.open();
    const okA = await A.login(), okB = await B.login();
    check(okA && okB, "two players logged in to the same room");
    const lags: number[] = [];
    B.onMove = (_sender, y) => { const l = MoveLag.lagMs(y); if (l !== undefined) lags.push(l); };
    for (let i = 0; i < 20; i++) { A.move(i, i); await sleep(50); }
    await sleep(500);
    check(lags.length >= 15 && lags.every((l) => l >= 0 && l < 1000), `observer saw A's moves with a lag (${lags.length}, max ${Math.round(Math.max(...lags))} ms)`);
    A.stop(20, 20); A.emote(); A.setOutfitVar(); A.chatActivity();
    await sleep(300);
    check(!A.closed, "stop/emote/outfit/chat.activity keep A connected");
    const rtt = await A.timeGet();
    check(rtt >= 0 && rtt < 1000, `time.get round trip (${Math.round(rtt)} ms)`);
    A.logout();
    const t0 = Date.now();
    while (!A.closed && Date.now() - t0 < 2000) await sleep(20);
    check(A.closed, "logout closes A within 2 s");
    B.close();
  }

  // simulated players: 3 players + 1 observer, sped-up behaviour
  {
    const simPoolFile = join(mkdtempSync(join(tmpdir(), "loadtest-")), "accounts.json");
    const simPool = await provision({ webapi: api.base, count: 4, file: simPoolFile, prefix: "sim_", spread: true });
    const metrics = makePlayerMetrics();
    const fast = { ...DEFAULT_BEHAVIOUR, walkDuty: 0.9, chatPerMin: 30, roomChangeMeanMs: 3000, churnPerMin: 0, roomWeights: { Diving: 1 } };
    let chatsSeen = 0;
    const observer = new SimPlayer({ acct: simPool.accounts[0]!, target, behaviour: fast, lang: "en_US", rng: mulberry32(11), metrics, observer: true, room: "Diving", chatLines: CHAT_LINES });
    await observer.start();
    observer.onChat = () => { chatsSeen++; };
    const players = simPool.accounts.slice(1).map((acct, i) => new SimPlayer({ acct, target, behaviour: fast, lang: "en_US", rng: mulberry32(20 + i), metrics, chatLines: CHAT_LINES }));
    await Promise.all(players.map((p) => p.start()));
    await sleep(8000);
    const all = [observer, ...players];
    await Promise.all(all.map((p) => p.stop()));
    check(metrics.moveLag.count() > 0, `observer measured move lag (${metrics.moveLag.count()} samples)`);
    check(metrics.api.chat.summary().ok > 0 && chatsSeen >= 1, `chat reached the room (api ok ${metrics.api.chat.summary().ok}, observer saw ${chatsSeen})`);
    check(metrics.api.login.summary().ok >= 4 * 20 && metrics.api.login.summary().failed === 0, `login bursts all accepted (${metrics.api.login.summary().ok} ok, ${metrics.api.login.summary().failed} failed)`);
    check(metrics.api.poll.summary().ok > 0, `pollers ran (${metrics.api.poll.summary().ok})`);
    check(metrics.join.count() > 4, `room changes happened (${metrics.join.count()} joins)`);
    check(metrics.errors.summary().failed === 0, `no errors or disconnects (${metrics.errors.summary().failed}: ${JSON.stringify(metrics.errors.summary().errors)})`);
    check(all.every((p) => !p.up && p.liveTimers() === 0), `stop() leaves no player up and no timers (${all.map((p) => p.liveTimers()).join(",")})`);
    const es = metrics.errors.summary();
    check(es.total >= metrics.api.poll.summary().ok + metrics.api.login.summary().ok, `error rate counts every call and action (${es.total} counted vs ${metrics.api.poll.summary().ok + metrics.api.login.summary().ok} polls+login calls)`);
    check(players.every((p) => p.firstJoinMs >= p.loginBurstMs && p.loginBurstMs > 0), `first join time includes the login burst (${players.map((p) => `${Math.round(p.firstJoinMs)}>=${Math.round(p.loginBurstMs)}`).join(" ")})`);
  }

  // churn logout leaves nothing running; a dropped connection is noticed and the player stops
  {
    const cPoolFile = join(mkdtempSync(join(tmpdir(), "loadtest-")), "accounts.json");
    const cPool = await provision({ webapi: api.base, count: 2, file: cPoolFile, prefix: "churn_", spread: true });
    const m = makePlayerMetrics();
    let loggedOut = false, died = false;
    const churner = new SimPlayer({ acct: cPool.accounts[0]!, target, behaviour: { ...DEFAULT_BEHAVIOUR, churnPerMin: 120, roomWeights: { Town: 1 } }, lang: "en_US", rng: mulberry32(5), metrics: m, chatLines: CHAT_LINES, onLogout: () => { loggedOut = true; } });
    await churner.start();
    const t0 = Date.now(); while (!loggedOut && Date.now() - t0 < 10_000) await sleep(50);
    let maxTimers = 0; const t1 = Date.now();
    while (Date.now() - t1 < 3000) { maxTimers = Math.max(maxTimers, churner.liveTimers()); await sleep(100); }
    check(loggedOut && maxTimers === 0, `after a churn logout no timers come back (logged out ${loggedOut}, max timers ${maxTimers})`);
    const victim = new SimPlayer({ acct: cPool.accounts[1]!, target, behaviour: { ...DEFAULT_BEHAVIOUR, churnPerMin: 0, roomWeights: { Town: 1 } }, lang: "en_US", rng: mulberry32(6), metrics: m, observer: true, room: "Town", chatLines: CHAT_LINES, onDead: () => { died = true; } });
    await victim.start();
    victim.dropConnectionForTest();
    const t2 = Date.now(); while (!died && Date.now() - t2 < 4000) await sleep(50);
    check(died && !victim.up && victim.liveTimers() === 0, `a dropped connection is noticed (also for observers) and the player stops (died ${died}, timers ${victim.liveTimers()})`);
    await churner.stop(); await victim.stop();
  }

  // the realistic scenario end to end at tiny scale, then an aborted run
  {
    const rPoolFile = join(mkdtempSync(join(tmpdir(), "loadtest-")), "accounts.json");
    await provision({ webapi: api.base, count: 12, file: rPoolFile, prefix: "real_", spread: true });
    const { run, report } = await import("./loadtest/scenarios/realistic.ts");
    const fast = { ...DEFAULT_BEHAVIOUR, walkDuty: 0.6, chatPerMin: 20, roomChangeMeanMs: 4000, churnPerMin: 0 };
    const r = await run(mkCtx(), { start: 2, step: 2, max: 4, mult: false, holdMs: 3000, poolFile: rPoolFile, lang: "en_US", behaviour: fast, seed: 1 });
    check(r.levels.length === 2, `realistic graded 2 levels (${r.levels.length})`);
    check(r.levels.every((l) => Number.isFinite(l.arrivalsJoinP95 ?? NaN)), `each level reports arrivals' join p95 separately (${r.levels.map((l) => Math.round(l.arrivalsJoinP95 ?? NaN)).join(", ")})`);
    check(r.levels.every((l) => l.actual === l.level), `each level measured with its full population (${r.levels.map((l) => `${l.actual}/${l.level}`).join(", ")})`);
    check(r.levels.every((l) => Number.isFinite(l.harnessLagP99 ?? NaN)), `harness event-loop lag recorded per level (${r.levels.map((l) => Math.round(l.harnessLagP99 ?? NaN)).join(", ")} ms)`);
    // ramp-up stays out of the graded window: with no room changes, the graded join p95 has no samples
    const calm = { ...fast, roomChangeMeanMs: 600_000 };
    const rc = await run(mkCtx(), { start: 2, step: 2, max: 2, mult: false, holdMs: 2000, poolFile: rPoolFile, lang: "en_US", behaviour: calm, seed: 3 });
    check(!Number.isFinite(rc.levels[0]!.joinP95), `graded join p95 excludes the ramp-up logins (${rc.levels[0]!.joinP95})`);
    // a pool whose extra accounts can't log in: the ramp stops trying and marks the level under-filled
    const badPoolFile = join(mkdtempSync(join(tmpdir(), "loadtest-")), "accounts.json");
    const good = JSON.parse(await Bun.file(rPoolFile).text());
    good.accounts = [...good.accounts.slice(0, 7), ...Array.from({ length: 4 }, (_, i) => ({ swid: `{bad-${i}}`, username: `real_nobody_${i}`, password: "wrong-password-1", accessToken: "x" }))];
    await Bun.write(badPoolFile, JSON.stringify(good));
    const tb = Date.now();
    const rb = await run(mkCtx(), { start: 2, step: 2, max: 4, mult: false, holdMs: 1000, poolFile: badPoolFile, lang: "en_US", behaviour: calm, seed: 4 });
    const lb = rb.levels[rb.levels.length - 1]!;
    check(Date.now() - tb < 60_000 && lb.level === 4 && (lb.actual ?? 4) < 4 && rb.verdict.underfilled.includes(4), `failing logins end the ramp-up and mark the level under-filled (${lb.actual}/${lb.level}, ${Date.now() - tb} ms)`);
    check(/under-filled[^\n]*4/.test(report(rb)), "the report names the under-filled level");
    check(r.leftoverTimers === 0, `all players stopped after the run (${r.leftoverTimers} timers left)`);
    const ctx = mkCtx();
    setTimeout(() => { ctx.abort.stop = true; }, 1500);
    const t0 = Date.now();
    const r2 = await run(ctx, { start: 2, step: 2, max: 6, mult: false, holdMs: 20_000, poolFile: rPoolFile, lang: "en_US", behaviour: fast, seed: 2 });
    check(Date.now() - t0 < 8000 && r2.leftoverTimers === 0, `abort mid-step returns quickly with everything stopped (${Date.now() - t0} ms, ${r2.leftoverTimers} timers)`);
  }

  // game-socket abuse scenarios
  {
    const { run } = await import("./loadtest/scenarios/conn-flood.ts");
    const r = await run(mkCtx(), { start: 5, step: 5, max: 10, mult: false });
    check(r.steps.length >= 1 && r.steps[0]!.summary.total >= 1, `conn-flood ran and probed the victim (${r.steps.length} steps)`);
  }
  {
    const { run } = await import("./loadtest/scenarios/slowloris.ts");
    const r = await run(mkCtx(), { start: 3, step: 3, max: 6, mult: false });
    check(r.steps.length >= 1, "slowloris held half-open logins and probed");
  }
  {
    const { run } = await import("./loadtest/scenarios/packet-flood.ts");
    const r = await run(mkCtx(), { start: 100, step: 100, max: 200, mult: false, conns: 3 });
    check(r.steps.length >= 1 && r.steps[0]!.summary.total >= 1, "packet-flood sent packets and probed");
  }
  {
    const { run } = await import("./loadtest/scenarios/oversized.ts");
    const r = await run(mkCtx(), { start: 32, step: 32, max: 64 });
    check(r.steps.length >= 1, "oversized sent large frames and the box stayed reachable");
    check(r.conclusion.brokeAtLevel === null, "oversized frames did not break the local box (handled)");
  }
  {
    const { run } = await import("./loadtest/scenarios/webapi.ts");
    const r = await run(mkCtx(), { start: 3, step: 3, max: 6, mult: false, mode: "get" });
    check(r.steps.length >= 1 && r.steps[0]!.summary.total >= 1, "webapi flood ran with a victim probe");
  }

  // xff-probe needs the login limit ON; restart with it enabled and TRUST_PROXY.
  await api.restart({ JOIN_SIGNING_KEY: key, AUTH_LOGIN_PER_MIN: "5", TRUST_PROXY: "1" });
  {
    const { run } = await import("./loadtest/scenarios/xff-probe.ts");
    const lines: string[] = [];
    await run(mkCtx((s) => lines.push(s)));
    const out = lines.join("\n");
    check(/fixed  XFF: [1-9]/.test(out), "xff-probe: fixed address was throttled");
    check(/FINDING \(HIGH\)/.test(out), "xff-probe: detected the XFF bypass against the direct origin (expected finding)");
  }
} finally {
  gs.stop();
  await api.stop();
}

finish(api.logs());
