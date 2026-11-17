// Grading for the realistic benchmark: each ramp level is green (comfortable),
// amber (degraded) or breach (broken) by what players feel — join time, move
// lag, web API latency, errors — and the ramp concludes in three numbers.
import type { Group } from "./webcalls.ts";

export type Grade = "green" | "amber" | "breach";

export interface LevelMetrics {
  level: number;
  joinP95: number;
  moveLagP95: number;
  apiP95: Record<Group, number>;
  /** 0..1 */
  errorRate: number;
  /** Players actually up when the level was measured (defaults to level). */
  actual?: number;
  /** Join p95 of the players who arrived while the level ramped up (reported, not graded). */
  arrivalsJoinP95?: number;
  /** p99 of the harness's own event-loop delay during the level, ms. */
  harnessLagP99?: number;
}

/** Above this the harness itself is the bottleneck: its timings for the level are suspect. */
export const HARNESS_LAG_LIMIT_MS = 50;
/** A level counts only if at least this share of its players came up. */
const FILL_SHARE = 0.95;

export interface RealisticThresholds {
  joinMs: [number, number];
  moveLagMs: [number, number];
  apiMs: [number, number];
  errorRate: [number, number];
}

/** [green below, breach above]. */
export const DEFAULT_REALISTIC_THRESHOLDS: RealisticThresholds = {
  joinMs: [1000, 2000],
  moveLagMs: [250, 1000],
  apiMs: [500, 1000],
  errorRate: [0.005, 0.02],
};

export function grade(m: LevelMetrics, t: RealisticThresholds): { grade: Grade; worst: string } {
  const checks: [string, number, [number, number], string][] = [
    ["join p95", m.joinP95, t.joinMs, "ms"],
    ["move lag p95", m.moveLagP95, t.moveLagMs, "ms"],
    ...Object.entries(m.apiP95).map(([g, v]) => [`web API ${g} p95`, v, t.apiMs, "ms"] as [string, number, [number, number], string]),
    ["errors", m.errorRate * 100, [t.errorRate[0] * 100, t.errorRate[1] * 100], "%"],
  ];
  let g: Grade = "green", worst = "", worstScore = -Infinity;
  // Missing move-lag data means observers weren't measuring; that can't read as green.
  if (!Number.isFinite(m.moveLagP95)) { g = "amber"; worst = "no move lag samples (observers down?)"; worstScore = 0.5; }
  for (const [name, v, [green, breach], unit] of checks) {
    if (!Number.isFinite(v)) continue;
    const here: Grade = v > breach ? "breach" : v >= green ? "amber" : "green";
    if (here === "breach") g = "breach";
    else if (here === "amber" && g === "green") g = "amber";
    const score = v / breach; // how close to breaking, relative
    if (here !== "green" && score > worstScore) { worstScore = score; worst = `${name} ${unit === "%" ? v.toFixed(2) : Math.round(v)} ${unit}`; }
  }
  return { grade: g, worst };
}

export function conclude(levels: LevelMetrics[], t: RealisticThresholds): {
  comfortable: number | null; degraded: number | null; breaks: number | null; gaveFirst: string | null;
  /** Levels where the harness's own event loop lagged past HARNESS_LAG_LIMIT_MS. */
  harnessBusy: number[];
  /** Levels where fewer than 95% of the players came up (not graded as comfortable). */
  underfilled: number[];
} {
  let comfortable: number | null = null, degraded: number | null = null, breaks: number | null = null, gaveFirst: string | null = null;
  const harnessBusy: number[] = [], underfilled: number[] = [];
  for (const m of levels) {
    const r = grade(m, t);
    const filled = (m.actual ?? m.level) >= m.level * FILL_SHARE;
    if (!filled) underfilled.push(m.level);
    if ((m.harnessLagP99 ?? 0) > HARNESS_LAG_LIMIT_MS) harnessBusy.push(m.level);
    if (r.grade === "green" && degraded === null && filled) comfortable = m.level;
    if (r.grade !== "green" && degraded === null) degraded = m.level;
    if (r.grade === "breach" && breaks === null) { breaks = m.level; gaveFirst = r.worst; }
  }
  return { comfortable, degraded, breaks, gaveFirst, harnessBusy, underfilled };
}
