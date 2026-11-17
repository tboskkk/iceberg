// What we are pointing at, and the banner that makes it impossible to run
// without seeing it. The harness refuses to start without an explicit target.

export type Transport = "tcp" | "ws" | "wss";

export interface Target {
  /** WebAPI base URL, e.g. http://box.example:3000 */
  webapi: string;
  /** Game-server host (no scheme). */
  gameHost: string;
  /** Game-server port. */
  gamePort: number;
  transport: Transport;
  /** Public host name for TLS SNI / Host when the target is a loopback IP behind nginx. */
  servername?: string;
}

/** Parse "host:port" (port optional with a default). Throws on nonsense. */
export function hostPort(s: string, defaultPort: number): { host: string; port: number } {
  const trimmed = s.trim().replace(/^\w+:\/\//, "");
  const m = trimmed.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!m) throw new Error(`not a host:port: ${s}`);
  const host = m[1]!.replace(/^\[|\]$/g, "");
  const port = m[2] ? Number(m[2]) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port in: ${s}`);
  return { host, port };
}

export function banner(t: Target, scenario: string, extra: Record<string, string | number>): string {
  const lines = [
    "────────────────────────────────────────────────────────",
    "  CPI load / abuse harness — generates HOSTILE traffic.",
    "  Run ONLY against infrastructure you own and intend to stress.",
    "────────────────────────────────────────────────────────",
    `  scenario : ${scenario}`,
    `  webapi   : ${t.webapi}`,
    `  game     : ${t.gameHost}:${t.gamePort} (${t.transport})`,
  ];
  for (const [k, v] of Object.entries(extra)) lines.push(`  ${k.padEnd(9)}: ${v}`);
  lines.push("────────────────────────────────────────────────────────");
  return lines.join("\n");
}

const isLoopback = (h: string) => /^(localhost|127\.|::1|0\.0\.0\.0)/.test(h);

/** True if the target looks like it is NOT on this machine (needs confirmation). */
export function isRemote(t: Target): boolean {
  const webHost = t.webapi.replace(/^\w+:\/\//, "").split(/[:/]/)[0] ?? "";
  return !isLoopback(webHost) || !isLoopback(t.gameHost);
}
