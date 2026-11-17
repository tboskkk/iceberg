// The ramp engine shared by every scenario, plus small concurrency helpers and
// the "victim probe" — a legitimate, cheap request fired repeatedly WHILE load
// is applied, so the breaking point is defined by when a real player stops
// being served, not by when the attacker's own sockets fail.
import net from "node:net";
import { Recorder, type StepSummary } from "./metrics.ts";
import { breached, concludeRamp, type Thresholds, type StepRecord, type RampConclusion } from "./ramp.ts";
import { stepHeader, stepRow } from "./report.ts";
import { now, sleep } from "./loadclient.ts";
import type { Target } from "./target.ts";

export interface RampCtx {
  target: Target;
  thresholds: Thresholds;
  /** How long to hold each level before measuring (ms). */
  holdMs: number;
  /** Set to true by Ctrl-C; scenarios must check it and bail. */
  abort: { stop: boolean };
  log: (s: string) => void;
}

/** A level's work. Returns the summary that the breaking-point check runs on. */
export type StepFn = (level: number, ctx: RampCtx) => Promise<{ summary: StepSummary; note?: string }>;

export interface RampResult {
  scenario: string;
  levelLabel: string;
  steps: StepRecord[];
  conclusion: RampConclusion;
}

/** Run `stepFn` at each level, printing a row, stopping at the first breach or abort. */
export async function runRamp(
  scenario: string, levelLabel: string, levels: number[], stepFn: StepFn, ctx: RampCtx,
): Promise<RampResult> {
  ctx.log(`\n${scenario} — ramping ${levelLabel}: ${levels.join(", ")}`);
  ctx.log(stepHeader(levelLabel));
  const steps: StepRecord[] = [];
  for (const level of levels) {
    if (ctx.abort.stop) { ctx.log("aborted."); break; }
    const { summary, note } = await stepFn(level, ctx);
    const breakReason = breached(summary, ctx.thresholds) ?? undefined;
    const rec: StepRecord = { level, summary, breakReason, note };
    steps.push(rec);
    ctx.log(stepRow(rec) + (note ? `   {${note}}` : ""));
    if (breakReason) break;
  }
  return { scenario, levelLabel, steps, conclusion: concludeRamp(steps) };
}

/** Run `count` copies of an async task concurrently, swallowing nothing. */
export async function parallel<T>(count: number, task: (i: number) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
  return Promise.allSettled(Array.from({ length: count }, (_, i) => task(i)));
}

/** Call `fn` repeatedly for `ms`, with `gapMs` between the end of one call and the next. */
export async function forDuration(ms: number, gapMs: number, fn: () => Promise<void>, abort: { stop: boolean }): Promise<void> {
  const deadline = now() + ms;
  while (now() < deadline && !abort.stop) {
    await fn();
    if (gapMs > 0) await sleep(gapMs);
  }
}

/** Classify a thrown error into a short, groupable kind. */
export function errKind(e: unknown): string {
  const msg = (e as any)?.code ?? (e as Error)?.message ?? String(e);
  if (/ECONNREFUSED/.test(msg)) return "ECONNREFUSED";
  if (/ECONNRESET|reset/i.test(msg)) return "ECONNRESET";
  if (/ETIMEDOUT|timeout/i.test(msg)) return "timeout";
  if (/EMFILE|ENFILE/.test(msg)) return "local-fd-limit";
  if (/EADDRNOTAVAIL/.test(msg)) return "local-port-exhaust";
  return String(msg).slice(0, 24);
}

/**
 * The victim probe for the game socket: can a brand-new client still open a
 * connection right now? Measures TCP connect latency; a refusal/timeout is the
 * collateral damage a real player would feel. (Transport-agnostic: a WS upgrade
 * also starts with a TCP connect, so this is a fair reachability probe.)
 */
export async function gameConnectProbe(host: string, port: number, rec: Recorder, timeoutMs = 3000): Promise<void> {
  const t0 = now();
  await new Promise<void>((resolve) => {
    const sock = net.connect(port, host);
    let done = false;
    const finish = (ok: boolean, err?: string) => {
      if (done) return;
      done = true;
      if (ok) rec.ok(now() - t0); else rec.fail(err ?? "error", now() - t0);
      sock.destroy();
      resolve();
    };
    const timer = setTimeout(() => finish(false, "timeout"), timeoutMs);
    sock.once("connect", () => { clearTimeout(timer); finish(true); });
    sock.once("error", (e) => { clearTimeout(timer); finish(false, errKind(e)); });
  });
}

/** The victim probe for the WebAPI: a cheap GET /. 5xx and network errors count as failures. */
export async function webapiProbe(base: string, rec: Recorder, timeoutMs = 5000): Promise<void> {
  const t0 = now();
  try {
    const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.status >= 500) rec.fail(String(r.status), now() - t0);
    else rec.ok(now() - t0);
    await r.body?.cancel().catch(() => {});
  } catch (e) {
    rec.fail(errKind(e), now() - t0);
  }
}
