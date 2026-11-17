// Realistic-player benchmark: ramp simulated real players (login burst,
// pollers, walking at 5 moves/s, chat, emotes, outfits, rewards, room changes
// weighted to the busy rooms, churn) and grade each level by what players
// feel: join time, move lag (observer bots in the busy rooms), web API
// latency, errors. Optionally samples the box (CPU per process, memory,
// network, DB size, responsiveness probes) alongside. Stops at the first
// breach and reports comfortable / degraded / breaks and what gave first.
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { loadPool } from "../lib/accounts.ts";
import { spreadIp, type Account } from "../lib/loadclient.ts";
import { runRamp, type RampCtx, type RampResult } from "../lib/runner.ts";
import { rampLevels } from "../lib/ramp.ts";
import { HttpClient } from "../lib/http.ts";
import { SimPlayer, makePlayerMetrics, CHAT_LINES, type PlayerMetrics } from "../lib/player.ts";
import { DEFAULT_BEHAVIOUR, mulberry32, type BehaviourConfig } from "../lib/behaviour.ts";
import { DEFAULT_REALISTIC_THRESHOLDS, HARNESS_LAG_LIMIT_MS, conclude, grade, type LevelMetrics, type RealisticThresholds } from "../lib/verdict.ts";
import { IGLOO_VISITS_SUPPORTED, type Group } from "../lib/webcalls.ts";
import { startSampler, systemdPids, pgrepPids, type SampleLine } from "../sampler.ts";

export const OBSERVER_ROOMS = ["Town", "Beach", "MtBlizzard", "Boardwalk", "Diving"];

export interface RealisticOpts {
  start: number; step: number; max: number; mult: boolean;
  holdMs: number;
  poolFile: string;
  lang: string;
  behaviour?: BehaviourConfig;
  thresholds?: RealisticThresholds;
  spread?: boolean;
  seed?: number;
  /** Sample the box (run ON the box): JSONL path, DB path, systemd unit names. */
  sample?: { out: string; dbPath?: string; webUnit?: string; gameUnit?: string };
}

export interface LevelBox { harnessCpu: number; webCpu: number; gameCpu: number; nginxCpu: number; maxCoreCpu: number; memUsedMb: number; probeWebapiMs: number; probeGameMs: number }

export type RealisticResult = RampResult & {
  levels: LevelMetrics[];
  box: (LevelBox | null)[];
  verdict: ReturnType<typeof conclude>;
  leftoverTimers: number;
};

const GROUPS: Group[] = ["login", "poll", "chat", "reward", "outfit", "join"];

export async function run(ctx: RampCtx, opts: RealisticOpts): Promise<RealisticResult> {
  const pool = loadPool(opts.poolFile);
  const behaviour = opts.behaviour ?? DEFAULT_BEHAVIOUR;
  const t = opts.thresholds ?? DEFAULT_REALISTIC_THRESHOLDS;
  const rng = mulberry32(opts.seed ?? Date.now());
  const levels = rampLevels(opts.start, opts.step, opts.max, opts.mult ? "mult" : "linear");
  const metrics: PlayerMetrics = makePlayerMetrics();
  const free: Account[] = [...pool.accounts];
  let srcIdx = 0;
  const nextSrc = () => (opts.spread ? spreadIp(srcIdx++) : undefined);

  const players = new Set<SimPlayer>();
  const everyone: SimPlayer[] = [];
  const observers: SimPlayer[] = [];
  const need = OBSERVER_ROOMS.length + levels[levels.length - 1]!;
  if (free.length < need) ctx.log(`  pool has ${free.length} accounts; this ramp needs ${need} (+ spares for churn). Provision more or lower --max.`);

  const makePlayer = (acct: Account, observer?: string): SimPlayer => {
    const replace = (gone: SimPlayer) => {
      players.delete(gone);
      const oi = observers.indexOf(gone);
      if (oi >= 0) observers.splice(oi, 1);
      free.push(acct);
      if (ctx.abort.stop || ending) return;
      if (observer) void addObserver(observer); else void addPlayer();
    };
    const p = new SimPlayer({
      acct, target: ctx.target, src: nextSrc(), behaviour, lang: opts.lang, rng: mulberry32(Math.floor(rng() * 2 ** 31)),
      metrics, observer: !!observer, room: observer, chatLines: CHAT_LINES, onLogout: replace, onDead: replace,
    });
    everyone.push(p);
    return p;
  };
  const addPlayer = async (): Promise<boolean> => {
    const acct = free.shift();
    if (!acct) return false;
    const p = makePlayer(acct);
    players.add(p);
    await p.start();
    if (!p.up) { players.delete(p); await p.stop(); free.push(acct); return false; }
    return true;
  };
  const addObserver = async (room: string): Promise<void> => {
    const acct = free.shift();
    if (!acct) return;
    const o = makePlayer(acct, room);
    await o.start();
    if (o.up) observers.push(o); else { await o.stop(); free.push(acct); }
  };
  let ending = false;
  const loopLag = monitorEventLoopDelay({ resolution: 10 });
  loopLag.enable();

  // Box sampling.
  let samples: SampleLine[] = [];
  let sampler: { stop(): Promise<void> } | null = null;
  let probeHttp: HttpClient | null = null;

  const box: (LevelBox | null)[] = [];
  let leftover = 0;
  const levelMetrics: LevelMetrics[] = [];
  let out: Omit<RealisticResult, "leftoverTimers">;
  try {
    // Observers sit in the busy rooms of the first world and only measure.
    for (const room of OBSERVER_ROOMS) await addObserver(room);
    if (opts.sample) {
      const sn = ctx.target.servername;
      probeHttp = new HttpClient(ctx.target.webapi, { servername: sn, host: sn });
      const web = opts.sample.webUnit ?? "iceberg-web-api", game = opts.sample.gameUnit ?? "iceberg-game";
      sampler = startSampler({
        out: opts.sample.out, dbPath: opts.sample.dbPath,
        pids: { web: () => systemdPids(web), game: () => systemdPids(game), nginx: () => pgrepPids("nginx"), harness: () => [process.pid] },
        probes: {
          webapi: async () => (await probeHttp!.request("GET", "/", { timeoutMs: 10_000 })).ms,
          game: () => observers[0] ? observers[0].timeGet() : Promise.reject(new Error("no observer")),
        },
        onSample: (s) => samples.push(s),
      });
    }

    // runRamp never stops on its own here; the scenario grades each level and
    // stops the ramp itself on a breach.
    const rampCtx: RampCtx = { ...ctx, thresholds: { maxErrorRate: 2, maxP95Ms: 0, stopOnZeroOk: false } };
    const result = await runRamp("realistic", "players", levels, async (level) => {
      // Bring the population up to `level`, 25 logins at a time. Failed logins return their
      // account to the pool, so attempts are capped or a breaking box would loop forever.
      let attempts = 0;
      const maxAttempts = 2 * Math.max(0, level - players.size) + 5;
      while (players.size < level && free.length && attempts < maxAttempts && !ctx.abort.stop) {
        const n = Math.min(25, level - players.size, free.length, maxAttempts - attempts);
        attempts += n;
        await Promise.all(Array.from({ length: n }, () => addPlayer()));
      }
      // Arrivals are reported; the graded window starts once the population is up.
      const arrivalsJoinP95 = metrics.join.summary().p95;
      for (const r of [metrics.join, metrics.moveLag, metrics.errors, ...GROUPS.map((g) => metrics.api[g])]) r.reset();
      samples = [];
      loopLag.reset();
      const until = performance.now() + opts.holdMs;
      while (performance.now() < until && !ctx.abort.stop) await new Promise((r) => setTimeout(r, Math.min(250, until - performance.now())));

      const err = metrics.errors.summary();
      const m: LevelMetrics = {
        level,
        joinP95: metrics.join.summary().p95,
        moveLagP95: metrics.moveLag.summary().p95,
        apiP95: Object.fromEntries(GROUPS.map((g) => [g, metrics.api[g].summary().p95])) as Record<Group, number>,
        errorRate: err.total ? err.failed / err.total : 0,
        actual: [...players].filter((p) => p.up).length,
        arrivalsJoinP95,
        harnessLagP99: loopLag.percentile(99) / 1e6,
      };
      levelMetrics.push(m);
      const b = summarizeBox(samples);
      box.push(b);
      const g = grade(m, t);
      if (g.grade === "breach") ctx.abort.stop = true;
      const up = m.actual!;
      const fmt = (v: number) => (Number.isFinite(v) ? `${Math.round(v)}` : "-");
      const cpu = b ? ` | cpu web ${fmt(b.webCpu)}% game ${fmt(b.gameCpu)}% nginx ${fmt(b.nginxCpu)}% harness ${fmt(b.harnessCpu)}%` : "";
      return {
        summary: metrics.join.summary(),
        note: `${g.grade.toUpperCase()}${g.worst ? ` (${g.worst})` : ""} | ${up}/${level} up | harness lag p99 ${fmt(m.harnessLagP99!)} | arrivals p95 ${fmt(arrivalsJoinP95)} | join p95 ${fmt(m.joinP95)} | lag p95 ${fmt(m.moveLagP95)} | err ${(m.errorRate * 100).toFixed(2)}%${cpu}`,
      };
    }, rampCtx);
    out = { ...result, levels: levelMetrics, box, verdict: conclude(levelMetrics, t) };
  } finally {
    ending = true;
    loopLag.disable();
    await sampler?.stop();
    probeHttp?.close();
    await Promise.all(everyone.map((p) => p.stop()));
    const left = everyone.reduce((a, p) => a + p.liveTimers(), 0);
    if (left) ctx.log(`  warning: ${left} player timers still live after stop`);
    leftover = left;
  }
  return { ...out, leftoverTimers: leftover };
}

function summarizeBox(s: SampleLine[]): LevelBox | null {
  if (!s.length) return null;
  const avg = (f: (x: SampleLine) => number) => s.reduce((a, x) => a + f(x), 0) / s.length;
  const probes = (f: (x: SampleLine) => number | null) => {
    const v = s.map(f).filter((x): x is number => x !== null && x >= 0).sort((a, b) => a - b);
    return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * 0.95))]! : NaN;
  };
  return {
    harnessCpu: avg((x) => x.proc.harness?.cpu ?? 0), webCpu: avg((x) => x.proc.web?.cpu ?? 0),
    gameCpu: avg((x) => x.proc.game?.cpu ?? 0), nginxCpu: avg((x) => x.proc.nginx?.cpu ?? 0),
    maxCoreCpu: avg((x) => Math.max(...x.cpuPerCore)), memUsedMb: avg((x) => x.memUsedMb),
    probeWebapiMs: probes((x) => x.probeWebapiMs), probeGameMs: probes((x) => x.probeGameMs),
  };
}

/** The human report printed after the ramp. */
export function report(r: RealisticResult): string {
  const v = r.verdict;
  const lines = [
    "",
    "Realistic-player verdict",
    `  comfortable : ${v.comfortable ?? "below the first level"} players (every metric green)`,
    `  degraded at : ${v.degraded ?? "not reached"}`,
    `  breaks at   : ${v.breaks ?? "not reached (raise --max)"}${v.gaveFirst ? `, first to give: ${v.gaveFirst}` : ""}`,
  ];
  const i = v.breaks !== null ? r.levels.findIndex((l) => l.level === v.breaks) : -1;
  const b = i >= 0 ? r.box[i] : r.box[r.box.length - 1];
  if (b) lines.push(`  box then    : web ${Math.round(b.webCpu)}% game ${Math.round(b.gameCpu)}% nginx ${Math.round(b.nginxCpu)}% harness ${Math.round(b.harnessCpu)}% CPU (100% = one core), busiest core ${Math.round(b.maxCoreCpu)}%, mem ${Math.round(b.memUsedMb)} MB`);
  if (v.underfilled.length) lines.push(`  under-filled: ${v.underfilled.join(", ")} (fewer than 95% of players came up; not counted as comfortable)`);
  if (v.harnessBusy.length) lines.push(`  harness busy: ${v.harnessBusy.join(", ")} (the harness's own event loop lagged > ${HARNESS_LAG_LIMIT_MS} ms; timings there are inflated)`);
  lines.push(
    "  caveats     : the load generator shares the box, so these are LOWER bounds;",
    "                Mix AES encryption isn't simulated (plain JSON);",
    `                igloo visits ${IGLOO_VISITS_SUPPORTED ? "go to each bot's own igloo" : "are folded into rooms"}.`,
  );
  return lines.join("\n");
}
