// Pure metrics + ramp logic for the load harness: percentiles, step summaries,
// breaking-point detection, level sequencing and ramp conclusions. No network.
import { makeChecker } from "./lib/harness.ts";
import { quantile, summarize, Recorder } from "./loadtest/lib/metrics.ts";
import { breached, rampLevels, concludeRamp, DEFAULT_THRESHOLDS, type StepRecord } from "./loadtest/lib/ramp.ts";

const { check, finish } = makeChecker();
const approx = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;

// ---- quantile ----
check(Number.isNaN(quantile([], 0.5)), "quantile of nothing is NaN");
check(quantile([42], 0.99) === 42, "quantile of one value is that value");
check(quantile([1, 2, 3, 4], 0.5) === 2.5, `median of 1..4 is 2.5 (${quantile([1, 2, 3, 4], 0.5)})`);
check(quantile([10, 20, 30, 40, 50], 0) === 10 && quantile([10, 20, 30, 40, 50], 1) === 50, "q=0 and q=1 are min and max");
check(approx(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 9.55), `p95 interpolates (${quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)})`);
{
  const input = [5, 1, 3, 2, 4];
  quantile(input, 0.5);
  check(input.join(",") === "5,1,3,2,4", "quantile does not mutate its input");
}

// ---- summarize ----
{
  const s = summarize(
    [
      { ok: true, ms: 10 },
      { ok: true, ms: 20 },
      { ok: true, ms: 30 },
      { ok: false, ms: 0, err: "timeout" },
      { ok: false, ms: 0, err: "timeout" },
      { ok: false, ms: 0, err: "ECONNREFUSED" },
    ],
    2000,
  );
  check(s.total === 6 && s.ok === 3 && s.failed === 3, "counts ok and failed");
  check(approx(s.errorRate, 0.5), `error rate is 0.5 (${s.errorRate})`);
  check(s.errors[0]!.kind === "timeout" && s.errors[0]!.count === 2, "errors grouped, most common first");
  check(s.min === 10 && s.max === 30 && s.mean === 20, "min/max/mean over OK samples only");
  check(approx(s.throughput, 1.5), `throughput = ok per second (${s.throughput})`);
}
{
  const empty = summarize([], 1000);
  check(empty.total === 0 && empty.errorRate === 0 && Number.isNaN(empty.p50), "empty summary is well-defined");
  const allFail = summarize([{ ok: false, ms: 0, err: "x" }], 1000);
  check(allFail.errorRate === 1 && Number.isNaN(allFail.mean), "all-failed: 100% error, NaN latency");
}

// ---- Recorder ----
{
  const r = new Recorder();
  r.ok(5);
  r.ok(15);
  r.fail("429");
  const s = r.summary(1000);
  check(s.ok === 2 && s.failed === 1 && s.errors[0]!.kind === "429", "recorder accumulates samples");
}

// ---- breached ----
{
  const t = { maxErrorRate: 0.1, maxP95Ms: 2000, stopOnZeroOk: true };
  check(breached(summarize([{ ok: true, ms: 10 }], 1000), t) === null, "a healthy level does not break");
  check(breached(summarize([{ ok: false, ms: 0, err: "x" }], 1000), t)!.includes("no successful"), "zero-ok level breaks");
  const halfFail = summarize([{ ok: true, ms: 1 }, { ok: false, ms: 0, err: "x" }], 1000);
  check(breached(halfFail, t)!.includes("error rate"), "high error rate breaks");
  const slow = summarize([{ ok: true, ms: 5000 }], 1000);
  check(breached(slow, t)!.includes("p95"), "high p95 breaks");
  check(breached(slow, { ...t, maxP95Ms: 0 }) === null, "maxP95Ms=0 disables the latency check");
}

// ---- rampLevels ----
check(rampLevels(10, 10, 50).join(",") === "10,20,30,40,50", "linear ramp");
check(rampLevels(100, 50, 180).join(",") === "100,150,180", "linear ramp includes the cap even off-step");
check(rampLevels(1, 2, 16, "mult").join(",") === "1,2,4,8,16", "multiplicative ramp");
check(rampLevels(5, 10, 5).join(",") === "5", "start == max yields a single level");
check(rampLevels(10, 0, 50).join(",") === "10,50", "a non-advancing step still reaches the cap once");

// ---- concludeRamp ----
{
  const mk = (level: number, breakReason?: string): StepRecord => ({ level, summary: summarize([{ ok: true, ms: 1 }], 1000), breakReason });
  const clean = concludeRamp([mk(10), mk(20), mk(30)]);
  check(clean.lastHealthyLevel === 30 && clean.brokeAtLevel === null, "a clean ramp has no break point");
  const broke = concludeRamp([mk(10), mk(20), mk(30, "p95 too high")]);
  check(broke.lastHealthyLevel === 20 && broke.brokeAtLevel === 30 && broke.breakReason === "p95 too high", "break point is reported with last healthy level");
  const firstBreaks = concludeRamp([mk(10, "refused")]);
  check(firstBreaks.lastHealthyLevel === 0 && firstBreaks.brokeAtLevel === 10, "if the first level breaks, last healthy is 0");
}

check(DEFAULT_THRESHOLDS.maxErrorRate === 0.1, "defaults exist");

finish();
