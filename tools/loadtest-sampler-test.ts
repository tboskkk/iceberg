// Tests for the on-box sampler (tools/loadtest/sampler.ts): /proc parsers on
// literal fixtures, CPU maths, and a short live run against this process.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChecker } from "./lib/harness.ts";
import { parseProcStat, parsePidStat, parseRssKb, parseNetDev, cpuPercent, procCpuPercent, startSampler } from "./loadtest/sampler.ts";

const { check, finish } = makeChecker();

const stat1 = `cpu  300 0 100 1600 0 0 0 0 0 0
cpu0 100 0 50 850 0 0 0 0 0 0
cpu1 200 0 50 750 0 0 0 0 0 0
intr 1 2 3
`;
const stat2 = `cpu  500 0 200 1900 0 0 0 0 0 0
cpu0 150 0 50 900 0 0 0 0 0 0
cpu1 350 0 150 800 0 0 0 0 0 0
`;
const s1 = parseProcStat(stat1), s2 = parseProcStat(stat2);
check(s1.cpus.length === 2 && s1.cpus[0]!.idle === 850 && s1.cpus[0]!.total === 1000, `parseProcStat per-core idle/total (${JSON.stringify(s1.cpus[0])})`);
const pct = cpuPercent(s1, s2);
// core0: total +100, idle +50 -> 50%; core1: total +300, idle +50 -> 83.3%
check(Math.abs(pct[0]! - 50) < 0.01 && Math.abs(pct[1]! - 83.333) < 0.01, `cpuPercent per core (${pct.map((p) => p.toFixed(2)).join(", ")})`);

// pid stat: comm may contain spaces and parens; utime/stime are fields 14/15
const pidStat = "1234 (bun (web api)) S 1 1234 1234 0 -1 4194304 500 0 0 0 250 50 0 0 20 0 12 0 100 1000000 2000 18446744073709551615";
const ps = parsePidStat(pidStat);
check(ps.utime === 250 && ps.stime === 50, `parsePidStat utime/stime past a comm with spaces and parens (${JSON.stringify(ps)})`);
// 30 ticks over 1 s at 100 Hz = 30% of one core
check(Math.abs(procCpuPercent({ utime: 100, stime: 20 }, { utime: 120, stime: 30 }, 1000, 100) - 30) < 0.01, "procCpuPercent: 30 ticks in 1 s at 100 Hz = 30%");

check(parseRssKb("Name:\tbun\nVmRSS:\t  123456 kB\nThreads:\t4\n") === 123456, "parseRssKb reads VmRSS");

const netdev = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 987654    1000    0    0    0     0          0         0   987000    1000    0    0    0     0       0          0
  eth0: 111 2 0 0 0 0 0 0 222 3 0 0 0 0 0 0
`;
const lo = parseNetDev(netdev, "lo");
check(lo.rx === 987654 && lo.tx === 987000, `parseNetDev lo rx/tx (${JSON.stringify(lo)})`);

// live: sample this process
{
  const out = join(mkdtempSync(join(tmpdir(), "lt-sampler-")), "s.jsonl");
  const s = startSampler({ out, intervalMs: 200, pids: { self: () => [process.pid] }, probes: { webapi: async () => 1.5 } });
  const t0 = Date.now(); while (Date.now() - t0 < 300) { /* burn a little CPU */ }
  await new Promise((r) => setTimeout(r, 1000));
  await s.stop();
  const lines = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check(lines.length >= 3, `sampler wrote ≥ 3 lines in ~1 s (${lines.length})`);
  check(lines.every((l) => l.proc?.self?.cpu >= 0 && l.proc.self.rssMb > 0), "each line has self cpu ≥ 0 and rssMb > 0");
  check(lines.every((l) => Array.isArray(l.cpuPerCore) && l.cpuPerCore.length >= 1 && l.memUsedMb > 0), "each line has per-core cpu and memory");
  check(lines.some((l) => l.probeWebapiMs === 1.5), "probe results recorded");
}

// PID lookups (pgrep/systemctl spawn processes) are cached, not repeated every tick
{
  const out = join(mkdtempSync(join(tmpdir(), "lt-sampler-")), "s.jsonl");
  let calls = 0;
  const s = startSampler({ out, intervalMs: 100, pidRefreshMs: 10_000, pids: { self: () => { calls++; return [process.pid]; } } });
  await new Promise((r) => setTimeout(r, 800));
  await s.stop();
  check(calls === 1, `pid lookups cached across ticks (${calls} lookups in ~8 ticks)`);
}

finish();
