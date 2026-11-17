// On-box sampler for the realistic benchmark: every interval it records CPU
// per core, CPU and RSS per watched process (web API, game server, nginx, the
// harness itself), memory in use, loopback traffic, DB and WAL size, and the
// latest responsiveness probes, as one JSON line. Linux only (/proc).
// Runs inside the harness process; its own cost is part of the harness line.
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

export interface ProcStat { cpus: { idle: number; total: number }[] }

export function parseProcStat(text: string): ProcStat {
  const cpus: { idle: number; total: number }[] = [];
  for (const line of text.split("\n")) {
    const m = /^cpu(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const f = m[2]!.trim().split(/\s+/).map(Number);
    const idle = (f[3] ?? 0) + (f[4] ?? 0); // idle + iowait
    cpus.push({ idle, total: f.reduce((a, b) => a + b, 0) });
  }
  return { cpus };
}

export function cpuPercent(prev: ProcStat, cur: ProcStat): number[] {
  return cur.cpus.map((c, i) => {
    const p = prev.cpus[i];
    if (!p) return 0;
    const dt = c.total - p.total;
    return dt > 0 ? (100 * (dt - (c.idle - p.idle))) / dt : 0;
  });
}

/** utime/stime (fields 14/15) of /proc/<pid>/stat; the comm field may contain spaces and parens. */
export function parsePidStat(text: string): { utime: number; stime: number } {
  const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
  // rest[0] is field 3 (state), so field n is rest[n - 3]
  return { utime: Number(rest[11]), stime: Number(rest[12]) };
}

export function procCpuPercent(prev: { utime: number; stime: number }, cur: { utime: number; stime: number }, elapsedMs: number, hz = 100): number {
  const ticks = cur.utime + cur.stime - prev.utime - prev.stime;
  return elapsedMs > 0 ? (100 * ticks / hz) / (elapsedMs / 1000) : 0;
}

export function parseRssKb(statusText: string): number {
  return Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(statusText)?.[1] ?? 0);
}

export function parseNetDev(text: string, iface: string): { rx: number; tx: number } {
  for (const line of text.split("\n")) {
    const m = new RegExp(`^\\s*${iface}:\\s*(.*)$`).exec(line);
    if (!m) continue;
    const f = m[1]!.trim().split(/\s+/).map(Number);
    return { rx: f[0] ?? 0, tx: f[8] ?? 0 };
  }
  return { rx: 0, tx: 0 };
}

const read = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const sizeMb = (p: string): number => { try { return statSync(p).size / 1048576; } catch { return 0; } };

/** MainPID of a systemd unit plus its descendants. */
export function systemdPids(unit: string): number[] {
  const main = Number(spawnSync("systemctl", ["show", "-p", "MainPID", "--value", unit], { encoding: "utf8" }).stdout.trim());
  return main > 0 ? [main, ...descendants(main)] : [];
}
function descendants(pid: number): number[] {
  const kids = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).map(Number);
  return kids.flatMap((k) => [k, ...descendants(k)]);
}
export function pgrepPids(name: string): number[] {
  return spawnSync("pgrep", ["-x", name], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).map(Number);
}

export interface SampleLine {
  t: number;
  cpuPerCore: number[];
  proc: Record<string, { cpu: number; rssMb: number }>;
  memUsedMb: number;
  loRxBytes: number;
  loTxBytes: number;
  dbMb: number;
  walMb: number;
  probeWebapiMs: number | null;
  probeGameMs: number | null;
}

export function startSampler(o: {
  out: string;
  intervalMs?: number;
  pids: Record<string, () => number[]>;
  /** How often to re-run the PID lookups (they spawn pgrep/systemctl), ms. Default 30 000. */
  pidRefreshMs?: number;
  dbPath?: string;
  probes?: { webapi?: () => Promise<number>; game?: () => Promise<number> };
  onSample?: (s: SampleLine) => void;
}): { stop(): Promise<void> } {
  const interval = o.intervalMs ?? 2000;
  const hz = Number(spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout.trim()) || 100;
  writeFileSync(o.out, "");
  let prevStat = parseProcStat(read("/proc/stat"));
  let prevT = performance.now();
  let prevPid = new Map<number, { utime: number; stime: number }>();
  const probe = { webapi: null as number | null, game: null as number | null };
  let probing = false;
  const pidRefresh = o.pidRefreshMs ?? 30_000;
  let pidCache: Record<string, number[]> = {}, pidAt = -Infinity;
  const currentPids = (): Record<string, number[]> => {
    const t = performance.now();
    if (t - pidAt >= pidRefresh) {
      pidCache = Object.fromEntries(Object.entries(o.pids).map(([n, get]) => [n, get()]));
      pidAt = t;
    }
    return pidCache;
  };
  const runProbes = () => {
    if (!o.probes || probing) return;
    probing = true;
    Promise.all([
      o.probes.webapi?.().then((ms) => { probe.webapi = ms; }, () => { probe.webapi = -1; }),
      o.probes.game?.().then((ms) => { probe.game = ms; }, () => { probe.game = -1; }),
    ]).finally(() => { probing = false; });
  };

  const tick = () => {
    const nowT = performance.now(), elapsed = nowT - prevT;
    const stat = parseProcStat(read("/proc/stat"));
    const curPid = new Map<number, { utime: number; stime: number }>();
    const proc: SampleLine["proc"] = {};
    for (const [name, list] of Object.entries(currentPids())) {
      let cpu = 0, rssKb = 0;
      for (const pid of list) {
        const ps = read(`/proc/${pid}/stat`);
        if (!ps) continue;
        const cur = parsePidStat(ps);
        curPid.set(pid, cur);
        const prev = prevPid.get(pid);
        if (prev) cpu += procCpuPercent(prev, cur, elapsed, hz);
        rssKb += parseRssKb(read(`/proc/${pid}/status`));
      }
      proc[name] = { cpu, rssMb: rssKb / 1024 };
    }
    const mem = read("/proc/meminfo");
    const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(mem)?.[1] ?? 0);
    const lo = parseNetDev(read("/proc/net/dev"), "lo");
    const line: SampleLine = {
      t: Date.now(), cpuPerCore: cpuPercent(prevStat, stat), proc,
      memUsedMb: (kb("MemTotal") - kb("MemAvailable")) / 1024,
      loRxBytes: lo.rx, loTxBytes: lo.tx,
      dbMb: o.dbPath ? sizeMb(o.dbPath) : 0, walMb: o.dbPath ? sizeMb(`${o.dbPath}-wal`) : 0,
      probeWebapiMs: probe.webapi, probeGameMs: probe.game,
    };
    appendFileSync(o.out, JSON.stringify(line) + "\n");
    o.onSample?.(line);
    prevStat = stat; prevT = nowT; prevPid = curPid;
    runProbes();
  };
  // Prime the per-process counters so the first line has CPU figures.
  for (const list of Object.values(currentPids())) for (const pid of list) { const ps = read(`/proc/${pid}/stat`); if (ps) prevPid.set(pid, parsePidStat(ps)); }
  runProbes();
  const timer = setInterval(tick, interval);
  return { stop: async () => { clearInterval(timer); } };
}
