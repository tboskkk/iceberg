// Open connections that connect but never finish logging in (the SFS login
// timeout / pending-login pool test). Holds `level` half-open logins and checks
// whether a real player can still get in. Finds MAX_PENDING_LOGINS and whether
// LOGIN_TIMEOUT_MS reclaims slots fast enough to keep real logins flowing.
import net from "node:net";
import { Recorder } from "../lib/metrics.ts";
import { now, sleep, spreadIp } from "../lib/loadclient.ts";
import {
  SFSObjectWriter, encodePacket,
} from "../../../smartfox-server/src/sfs-wire.ts";
import { runRamp, gameConnectProbe, errKind, type RampCtx, type RampResult } from "../lib/runner.ts";
import { rampLevels } from "../lib/ramp.ts";
import type { FloodOpts } from "./conn-flood.ts";

/** Connect, send only the a0 handshake (never the a1 login), and hold. */
function openSlow(host: string, port: number, trickle: boolean, localAddress?: string): { close(): void; failed?: string } {
  const handshake = encodePacket(0, 0, new SFSObjectWriter().putUtfString("api", "1.7.6").putUtfString("cl", "loadtest")).encode("sfs2x");
  const sock = net.connect(localAddress ? { host, port, localAddress } : { host, port });
  const holder = { close: () => sock.destroy(), failed: undefined as string | undefined };
  sock.once("connect", () => {
    sock.write(handshake);
    if (trickle) {
      // Drip one byte every few seconds to look alive without ever logging in.
      const id = setInterval(() => { if (!sock.destroyed) sock.write(Buffer.from([0x00])); else clearInterval(id); }, 5000);
    }
  });
  sock.on("error", (e) => (holder.failed = errKind(e)));
  return holder;
}

export async function run(ctx: RampCtx, opts: FloodOpts & { trickle?: boolean }): Promise<RampResult> {
  const { gameHost, gamePort } = ctx.target;
  const levels = rampLevels(opts.start, opts.step, opts.max, opts.mult ? "mult" : "linear");

  return runRamp("slowloris", "idle-logins", levels, async (level) => {
    const held = Array.from({ length: level }, (_, i) => openSlow(gameHost, gamePort, !!opts.trickle, opts.spread ? spreadIp(i) : undefined));
    await sleep(500); // let them register in the pending pool
    const victim = new Recorder();
    const probeEnd = now() + ctx.holdMs;
    while (now() < probeEnd && !ctx.abort.stop) { await gameConnectProbe(gameHost, gamePort, victim); await sleep(100); }
    for (const h of held) try { h.close(); } catch { /* gone */ }
    const earlyClosed = held.filter((h) => h.failed).length;
    return { summary: victim.summary(), note: `${level} half-open held, ${earlyClosed} dropped by server` };
  }, ctx);
}
