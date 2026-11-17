// Turns ramp results into a live table, a final verdict, and an optional JSON
// dump. Pure string/number formatting — no I/O except the explicit writeJson.
import { writeFileSync } from "node:fs";
import type { StepRecord, RampConclusion } from "./ramp.ts";

const n = (v: number, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const pad = (s: string, w: number) => s.padStart(w);

export function stepHeader(levelLabel = "level"): string {
  return [
    pad(levelLabel, 8), pad("ok", 7), pad("fail", 6), pad("err%", 6),
    pad("p50", 7), pad("p95", 8), pad("p99", 8), pad("req/s", 8), "  top error",
  ].join(" ");
}

export function stepRow(r: StepRecord): string {
  const s = r.summary;
  const topErr = s.errors[0] ? `${s.errors[0].kind}×${s.errors[0].count}` : "";
  const row = [
    pad(String(r.level), 8), pad(String(s.ok), 7), pad(String(s.failed), 6),
    pad(n(s.errorRate * 100, 1), 6), pad(n(s.p50), 7), pad(n(s.p95), 8), pad(n(s.p99), 8),
    pad(n(s.throughput, 1), 8), "  " + topErr,
  ].join(" ");
  return r.breakReason ? `${row}   <-- BROKE: ${r.breakReason}` : row;
}

export function verdict(scenario: string, c: RampConclusion): string {
  if (c.brokeAtLevel === null) {
    return `\n${scenario}: held at every level up to ${c.lastHealthyLevel} — no breaking point reached (raise --max to push further).`;
  }
  return [
    `\n${scenario}: BREAKING POINT at level ${c.brokeAtLevel}.`,
    `  Last healthy level : ${c.lastHealthyLevel}`,
    `  Degraded because   : ${c.breakReason}`,
  ].join("\n");
}

export function writeJson(file: string, data: unknown): void {
  writeFileSync(file, JSON.stringify(data, null, 2));
}
