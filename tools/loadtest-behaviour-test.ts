// Pure tests for the realistic-player behaviour model (tools/loadtest/lib/behaviour.ts):
// rates, room weights and poll back-off land on the configured values over a
// long simulated clock. No server, no I/O.
import { makeChecker } from "./lib/harness.ts";
import { grade, conclude, DEFAULT_REALISTIC_THRESHOLDS as T, type LevelMetrics } from "./loadtest/lib/verdict.ts";
import { behaviourFromArgs, thresholdsFromArgs } from "./loadtest/lib/cli-options.ts";
import { Behaviour, DEFAULT_BEHAVIOUR, PollSchedule, pickRoom, mulberry32, type Action } from "./loadtest/lib/behaviour.ts";

const { check, finish } = makeChecker();
const within = (v: number, want: number, tol: number) => Math.abs(v - want) <= tol;

// ---- 10 simulated hours of one player ----
{
  const b = new Behaviour(DEFAULT_BEHAVIOUR, mulberry32(1));
  const HOURS = 10, END = HOURS * 3600_000;
  let t = 0, walkStart = -1, walkTime = 0, lastMove = -1, inBurst = false, badInBurst = 0;
  const moveGaps: number[] = [], bursts: number[] = [];
  const counts: Record<string, number> = {};
  while (t < END) {
    const { delayMs, action } = b.next();
    t += delayMs;
    counts[action.kind] = (counts[action.kind] ?? 0) + 1;
    if (action.kind === "walk-start") { inBurst = true; walkStart = t; lastMove = -1; }
    else if (action.kind === "move") { if (lastMove >= 0) moveGaps.push(t - lastMove); lastMove = t; }
    else if (action.kind === "walk-stop") { inBurst = false; walkTime += t - walkStart; bursts.push(t - walkStart); }
    else if (inBurst) badInBurst++;
  }
  const mins = END / 60_000;
  const duty = walkTime / END;
  check(within(duty, 0.30, 0.03), `walk duty ≈ 0.30 (${duty.toFixed(3)})`);
  const meanGap = moveGaps.reduce((a, b) => a + b, 0) / moveGaps.length;
  check(within(meanGap, 200, 1), `walking emits a move every 200 ms (${meanGap.toFixed(1)})`);
  check(bursts.every((d) => d >= 2000 && d <= 8000), `burst lengths within 2000–8000 ms (min ${Math.min(...bursts)}, max ${Math.max(...bursts)})`);
  const rate = (k: string) => (counts[k] ?? 0) / mins;
  check(within(rate("chat"), 0.5, 0.05), `chat ≈ 0.5/min (${rate("chat").toFixed(3)})`);
  check(within(rate("emote"), 1 / 3, 0.05), `emote ≈ 0.333/min (${rate("emote").toFixed(3)})`);
  check(within(rate("outfit"), 0.2, 0.03), `outfit ≈ 0.2/min (${rate("outfit").toFixed(3)})`);
  check(within(rate("reward"), 0.2, 0.03), `reward ≈ 0.2/min (${rate("reward").toFixed(3)})`);
  const roomMeanS = 60 / rate("change-room");
  check(within(roomMeanS, 240, 24), `room change mean ≈ 240 s (${roomMeanS.toFixed(0)})`);
  check(badInBurst === 0, `only move/walk-stop inside a walk burst (${badInBurst} others)`);
}

// logout is rare: measure over many players' worth of time
{
  const b = new Behaviour(DEFAULT_BEHAVIOUR, mulberry32(7));
  let t = 0, logouts = 0; const END = 200 * 3600_000;
  while (t < END) { const { delayMs, action } = b.next(); t += delayMs; if (action.kind === "logout") logouts++; }
  const r = logouts / (END / 60_000);
  check(within(r, 0.02, 0.005), `logout ≈ 0.02/min (${r.toFixed(4)})`);
}

// ---- room weights ----
{
  const rng = mulberry32(3), n = 100_000, c: Record<string, number> = {};
  for (let i = 0; i < n; i++) { const r = pickRoom(DEFAULT_BEHAVIOUR.roomWeights, rng); c[r] = (c[r] ?? 0) + 1; }
  const f = (k: string) => (c[k] ?? 0) / n;
  for (const [k, w] of [["Town", 0.30], ["Beach", 0.20], ["MtBlizzard", 0.15], ["Boardwalk", 0.15], ["Diving", 0.10], ["igloo", 0.05]] as const) {
    check(within(f(k), w, 0.01), `pickRoom ${k} ≈ ${w} (${f(k).toFixed(3)})`);
  }
  const others = ["MtBlizzardSummit", "TownInterior", "DotsShop", "HerbertBase", "BoxDimension", "EventMedievalDungeon1", "EventPirateParty"];
  const of = others.reduce((a, k) => a + f(k), 0);
  check(within(of, 0.05, 0.01) && others.every((k) => f(k) > 0), `the 7 other rooms sum ≈ 0.05 (${of.toFixed(3)})`);
}

// ---- poll back-off ----
{
  const p = new PollSchedule([2, 5, 10], 0.1, mulberry32(5));
  const d = [p.nextDelayMs(false), p.nextDelayMs(false), p.nextDelayMs(false), p.nextDelayMs(false), p.nextDelayMs(true)];
  const ok = within(d[0]!, 2000, 200) && within(d[1]!, 5000, 500) && within(d[2]!, 10000, 1000) && within(d[3]!, 10000, 1000) && within(d[4]!, 2000, 200);
  check(ok, `PollSchedule backs off 2→5→10, stays at 10, resets to 2 (${d.map((x) => Math.round(x)).join(", ")})`);
}

// ---- verdict ----
{
  const api = { login: 100, poll: 20, chat: 30, reward: 25, outfit: 25, join: 40 };
  const lvl = (level: number, o: Partial<LevelMetrics> = {}): LevelMetrics => ({ level, joinP95: 300, moveLagP95: 40, apiP95: { ...api }, errorRate: 0, ...o });
  const allGreen = [50, 100, 150, 200].map((l) => lvl(l));
  const c1 = conclude(allGreen, T);
  check(c1.comfortable === 200 && c1.degraded === null && c1.breaks === null, `all green → comfortable 200 (${JSON.stringify(c1)})`);
  const c2 = conclude([lvl(50), lvl(100), lvl(150, { moveLagP95: 400 }), lvl(200, { moveLagP95: 600 })], T);
  check(c2.comfortable === 100 && c2.degraded === 150 && c2.breaks === null, `move lag 400 ms at 150 → degraded 150 (${JSON.stringify(c2)})`);
  const c3 = conclude([lvl(50), lvl(100), lvl(150, { moveLagP95: 400 }), lvl(200, { joinP95: 2100 })], T);
  check(c3.breaks === 200 && /join/.test(c3.gaveFirst ?? ""), `join p95 2100 at 200 → breaks 200, gave first: join (${c3.gaveFirst})`);
  check(grade(lvl(50, { apiP95: { ...api, poll: 1200 } }), T).grade === "breach", "web API group p95 1200 ms → breach");
  check(grade(lvl(50, { errorRate: 0.01 }), T).grade === "amber", "error rate 1% → amber");
  check(grade(lvl(50, { joinP95: NaN }), T).grade === "green", "a join metric with no samples (NaN) doesn't grade");
  const noLag = grade(lvl(50, { moveLagP95: NaN }), T);
  check(noLag.grade === "amber" && /move lag/.test(noLag.worst), `no move-lag samples grades amber, not green (${noLag.grade}: ${noLag.worst})`);
  const busy = conclude([lvl(50, { harnessLagP99: 10 }), lvl(100, { harnessLagP99: 80 })], T);
  check(JSON.stringify(busy.harnessBusy) === "[100]", `levels where the harness's own event loop lagged > 50 ms are flagged (${JSON.stringify(busy.harnessBusy)})`);
  const short = conclude([lvl(50, { actual: 50 }), lvl(100, { actual: 60 })], T);
  check(short.comfortable === 50 && JSON.stringify(short.underfilled) === "[100]", `a level that never reached its size isn't counted as comfortable (${JSON.stringify(short)})`);
}

// ---- CLI options ----
{
  const b0 = behaviourFromArgs({});
  check(JSON.stringify(b0) === JSON.stringify(DEFAULT_BEHAVIOUR), "no flags → DEFAULT_BEHAVIOUR");
  const b = behaviourFromArgs({ "walk-duty": "0.4", "chat-per-min": "1", "room-weights": "Town=50,Beach=50" });
  check(b.walkDuty === 0.4 && b.chatPerMin === 1 && JSON.stringify(b.roomWeights) === JSON.stringify({ Town: 50, Beach: 50 }) && b.emotePerMin === DEFAULT_BEHAVIOUR.emotePerMin,
    "flags override individual rates and room weights");
  let threw = false; try { behaviourFromArgs({ "room-weights": "Town=abc" }); } catch { threw = true; }
  check(threw, "a malformed --room-weights is rejected");
  threw = false; try { behaviourFromArgs({ "walk-duty": "1.5" }); } catch { threw = true; }
  check(threw, "--walk-duty outside 0..1 is rejected");
  const t = thresholdsFromArgs({ "join-ms": "800,1500" });
  check(t.joinMs[0] === 800 && t.joinMs[1] === 1500 && t.moveLagMs[1] === T.moveLagMs[1], "threshold band flags override one band");
  threw = false; try { thresholdsFromArgs({ "api-ms": "900,500" }); } catch { threw = true; }
  check(threw, "a band with green ≥ breach is rejected");
}

// unused import guard for the Action type (keeps the type exported)
const _a: Action = { kind: "chat" }; void _a;

finish();
