// Blast packets at a rising rate from a small pool of sockets, and measure a
// real player's connect experience during it. Finds MAX_PACKETS_PER_SEC
// enforcement (flood sockets get dropped — good) and per-packet CPU cost
// (victim latency rises if the box saturates).
import net from "node:net";
import { Recorder } from "../lib/metrics.ts";
import { now, sleep, spreadIp } from "../lib/loadclient.ts";
import { SFSObjectWriter, encodePacket } from "../../../smartfox-server/src/sfs-wire.ts";
import { runRamp, gameConnectProbe, errKind, type RampCtx, type RampResult } from "../lib/runner.ts";
import { rampLevels } from "../lib/ramp.ts";

export interface PacketOpts { start: number; step: number; max: number; mult: boolean; conns: number; spread?: boolean; }

const packet = encodePacket(0, 0, new SFSObjectWriter().putUtfString("api", "1.7.6").putUtfString("cl", "x")).encode("sfs2x");

export async function run(ctx: RampCtx, opts: PacketOpts): Promise<RampResult> {
  const { gameHost, gamePort } = ctx.target;
  const levels = rampLevels(opts.start, opts.step, opts.max, opts.mult ? "mult" : "linear");

  return runRamp("packet-flood", "pkts/s", levels, async (level) => {
    // A small pool of flooding sockets.
    const socks: net.Socket[] = [];
    let dropped = 0;
    for (let i = 0; i < opts.conns; i++) {
      const s = net.connect(opts.spread ? { host: gameHost, port: gamePort, localAddress: spreadIp(i) } : { host: gameHost, port: gamePort });
      s.on("error", () => { dropped++; });
      s.on("close", () => { /* counted via error */ });
      socks.push(s);
    }
    await sleep(300);

    let sent = 0;
    const tickMs = 20;
    const perTick = Math.max(1, Math.round((level * tickMs) / 1000));
    const victim = new Recorder();
    const deadline = now() + ctx.holdMs;

    const flood = (async () => {
      while (now() < deadline && !ctx.abort.stop) {
        for (let i = 0; i < perTick; i++) {
          const s = socks[i % socks.length]!;
          if (!s.destroyed) { try { s.write(packet); sent++; } catch { /* backpressure/closed */ } }
        }
        await sleep(tickMs);
      }
    })();
    const probe = (async () => {
      while (now() < deadline && !ctx.abort.stop) { await gameConnectProbe(gameHost, gamePort, victim); await sleep(100); }
    })();
    await Promise.all([flood, probe]);

    const alive = socks.filter((s) => !s.destroyed).length;
    for (const s of socks) try { s.destroy(); } catch { /* gone */ }
    const achieved = Math.round((sent * 1000) / ctx.holdMs);
    return { summary: victim.summary(), note: `~${achieved} pkts/s sent, ${opts.conns - alive}/${opts.conns} flood socks dropped` };
  }, ctx);
}
