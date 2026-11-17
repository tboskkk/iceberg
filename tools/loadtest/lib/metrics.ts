// Pure measurement helpers for the load harness. No I/O: given samples,
// summarise them. Kept side-effect free so the numbers the report prints can
// be unit-tested (tools/loadtest/metrics-test.ts) without any network.

/** One recorded attempt: whether it succeeded and how long it took (ms). */
export interface Sample {
  ok: boolean;
  ms: number;
  /** Error kind for failures (e.g. "ECONNREFUSED", "timeout", "429"). */
  err?: string;
}

export interface StepSummary {
  /** Attempts recorded. */
  total: number;
  ok: number;
  failed: number;
  /** 0..1 */
  errorRate: number;
  /** Failures grouped by kind, most common first. */
  errors: { kind: string; count: number }[];
  /** Latency of the OK samples, in ms. NaN when there were none. */
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
  mean: number;
  /** Successful attempts per second over the window. */
  throughput: number;
}

/**
 * The q-quantile (0..1) of a numeric list using linear interpolation between
 * the closest ranks. Returns NaN for an empty list. Does not mutate the input.
 */
export function quantile(values: number[], q: number): number {
  if (values.length === 0) return NaN;
  if (values.length === 1) return values[0]!;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * Math.min(Math.max(q, 0), 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

/** Summarise a batch of samples taken over `elapsedMs`. */
export function summarize(samples: Sample[], elapsedMs: number): StepSummary {
  const okSamples = samples.filter((s) => s.ok);
  const okMs = okSamples.map((s) => s.ms);
  const total = samples.length;
  const ok = okSamples.length;
  const failed = total - ok;

  const byKind = new Map<string, number>();
  for (const s of samples) {
    if (!s.ok) byKind.set(s.err ?? "error", (byKind.get(s.err ?? "error") ?? 0) + 1);
  }
  const errors = [...byKind.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count);

  const sum = okMs.reduce((a, b) => a + b, 0);
  return {
    total,
    ok,
    failed,
    errorRate: total === 0 ? 0 : failed / total,
    errors,
    p50: quantile(okMs, 0.5),
    p95: quantile(okMs, 0.95),
    p99: quantile(okMs, 0.99),
    min: okMs.length ? Math.min(...okMs) : NaN,
    max: okMs.length ? Math.max(...okMs) : NaN,
    mean: okMs.length ? sum / okMs.length : NaN,
    throughput: elapsedMs > 0 ? (ok * 1000) / elapsedMs : 0,
  };
}

/** A running collector you hand `Sample`s to as a step runs. */
export class Recorder {
  private samples: Sample[] = [];
  private startedAt = Date.now();

  reset(): void {
    this.samples = [];
    this.startedAt = Date.now();
  }
  add(ok: boolean, ms: number, err?: string): void {
    this.samples.push({ ok, ms, err });
  }
  ok(ms: number): void {
    this.add(true, ms);
  }
  fail(err: string, ms = 0): void {
    this.add(false, ms, err);
  }
  count(): number {
    return this.samples.length;
  }
  summary(elapsedMs = Date.now() - this.startedAt): StepSummary {
    return summarize(this.samples, elapsedMs);
  }
}
