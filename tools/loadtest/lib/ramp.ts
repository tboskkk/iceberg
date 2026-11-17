// Pure ramp control: what load levels to try, and when a level counts as the
// breaking point. The scenarios call these; keeping them side-effect free means
// the stop logic is unit-tested (tools/loadtest/ramp-test.ts) rather than
// discovered live against the box.

import type { StepSummary } from "./metrics.ts";

/** How a level degrades health. A non-null reason means: this level broke it. */
export interface Thresholds {
  /** Stop once the error rate (0..1) reaches this. */
  maxErrorRate: number;
  /** Stop once p95 latency (ms) reaches this. NaN/0 disables the check. */
  maxP95Ms: number;
  /** Stop if a whole level produced zero successful attempts. */
  stopOnZeroOk: boolean;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  maxErrorRate: 0.1,
  maxP95Ms: 2000,
  stopOnZeroOk: true,
};

/**
 * Why `s` is (or isn't) a breaking point under `t`. Returns a short reason
 * string when a threshold is crossed, or null when the level is healthy.
 */
export function breached(s: StepSummary, t: Thresholds): string | null {
  if (t.stopOnZeroOk && s.total > 0 && s.ok === 0) {
    return `no successful attempts (${s.failed}/${s.total} failed)`;
  }
  if (s.errorRate >= t.maxErrorRate) {
    return `error rate ${(s.errorRate * 100).toFixed(1)}% >= ${(t.maxErrorRate * 100).toFixed(0)}%`;
  }
  if (t.maxP95Ms > 0 && Number.isFinite(s.p95) && s.p95 >= t.maxP95Ms) {
    return `p95 ${s.p95.toFixed(0)}ms >= ${t.maxP95Ms}ms`;
  }
  return null;
}

/**
 * The sequence of load levels to try, inclusive of `max`. `linear` adds `step`
 * each time; `mult` multiplies by `step` (step > 1). Always starts at `start`,
 * never exceeds `max`, and is strictly increasing. Guards against a step that
 * would not advance.
 */
export function rampLevels(
  start: number,
  step: number,
  max: number,
  mode: "linear" | "mult" = "linear",
): number[] {
  const levels: number[] = [];
  let v = Math.max(1, Math.floor(start));
  const cap = Math.max(v, Math.floor(max));
  let guard = 0;
  while (v <= cap && guard++ < 100_000) {
    levels.push(v);
    const next = mode === "mult" ? Math.floor(v * step) : v + Math.floor(step);
    if (next <= v) break; // step too small to advance
    v = next;
  }
  if (levels[levels.length - 1] !== cap && cap > (levels[levels.length - 1] ?? 0)) {
    levels.push(cap);
  }
  return levels;
}

export interface StepRecord {
  level: number;
  summary: StepSummary;
  /** Set on the level that tripped a threshold. */
  breakReason?: string;
  /** Scenario-specific detail for this level (e.g. players per world). */
  note?: string;
}

/** The headline conclusion for one scenario after a ramp finishes. */
export interface RampConclusion {
  /** Highest level that stayed healthy, or 0 if even the first broke. */
  lastHealthyLevel: number;
  /** Level that first tripped a threshold, or null if none did. */
  brokeAtLevel: number | null;
  breakReason: string | null;
}

export function concludeRamp(steps: StepRecord[]): RampConclusion {
  let lastHealthy = 0;
  for (const s of steps) {
    if (s.breakReason) {
      return { lastHealthyLevel: lastHealthy, brokeAtLevel: s.level, breakReason: s.breakReason };
    }
    lastHealthy = s.level;
  }
  return { lastHealthyLevel: lastHealthy, brokeAtLevel: null, breakReason: null };
}
