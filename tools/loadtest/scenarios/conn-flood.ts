// Open as many game-socket connections as possible, held open, and measure
// whether a NEW player can still connect while they are held. Finds
// MAX_CONNECTIONS, the per-IP connection cap, the per-IP connect-rate cap, and
// the OS accept backlog.
import net from "node:net";
import { Recorder } from "../lib/metrics.ts";
import { now, sleep, spreadIp } from "../lib/loadclient.ts";
import { runRamp, parallel, gameConnectProbe, errKind, type RampCtx, type RampResult } from "../lib/runner.ts";
import { rampLevels } from "../lib/ramp.ts";

export interface FloodOpts { start: number; step: number; max: number; mult: boolean; spread?: boolean; }

interface Held { close(): void; }

function openOne(host: string, port: number, transport: string, localAddress?: string): Promise<{ ok: boolean; ms: number; err?: string; held?: Held }> {
  const t0 = now();
  return new Promise((resolve) => {
    if (transport === "ws") {
      const ws = new WebSocket(`ws://${host}:${port}/BlueBox/websocket`);
      let done = false;
      const fin = (ok: boolean, err?: string) => { if (done) return; done = true; resolve({ ok, ms: now() - t0, err, held: ok ? { close: () => ws.close() } : undefined }); };
      ws.onopen = () => fin(true);
      ws.onerror = () => fin(false, "ws-refused");
      setTimeout(() => fin(false, "timeout"), 4000);
    } else {
      const sock = net.connect(localAddress ? { host, port, localAddress } : { host, port });
      let done = false;
      const fin = (ok: boolean, err?: string) => { if (done) return; done = true; resolve({ ok, ms: now() - t0, err, held: ok ? { close: () => sock.destroy() } : undefined }); };
      sock.once("connect", () => fin(true));
      sock.once("error", (e) => fin(false, errKind(e)));
      setTimeout(() => fin(false, "timeout"), 4000);
    }
  });
}

export async function run(ctx: RampCtx, opts: FloodOpts): Promise<RampResult> {
  const { gameHost, gamePort, transport } = ctx.target;
  const levels = rampLevels(opts.start, opts.step, opts.max, opts.mult ? "mult" : "linear");

  return runRamp("conn-flood", "conns", levels, async (level) => {
    const attacker = new Recorder();
    const held: Held[] = [];
    // Open `level` connections as fast as possible.
    const results = await parallel(level, async (i) => openOne(gameHost, gamePort, transport, opts.spread ? spreadIp(i) : undefined));
    for (const r of results) {
      if (r.status === "fulfilled") {
        const v = r.value;
        if (v.ok) { attacker.ok(v.ms); if (v.held) held.push(v.held); }
        else attacker.fail(v.err ?? "error", v.ms);
      } else attacker.fail(errKind(r.reason));
    }
    // With the flood established, can a fresh player still connect?
    const victim = new Recorder();
    const probeEnd = now() + ctx.holdMs;
    while (now() < probeEnd && !ctx.abort.stop) { await gameConnectProbe(gameHost, gamePort, victim); await sleep(100); }
    for (const h of held) try { h.close(); } catch { /* gone */ }
    const a = attacker.summary();
    return {
      summary: victim.summary(),
      note: `attacker opened ${a.ok}/${level}${a.failed ? ` (${a.errors[0]?.kind}×${a.errors[0]?.count})` : ""}`,
    };
  }, ctx);
}
