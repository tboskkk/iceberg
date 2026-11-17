// Send single frames of rising size, including past MAX_MESSAGE_SIZE (1 MB),
// and confirm the box rejects them without memory blow-up or stalling real
// players. A healthy server shows NO breaking point here: oversized frames get
// the sender dropped while the victim probe stays fast.
import net from "node:net";
import { Recorder } from "../lib/metrics.ts";
import { now, sleep } from "../lib/loadclient.ts";
import { SFSObjectWriter, encodePacket } from "../../../smartfox-server/src/sfs-wire.ts";
import { runRamp, gameConnectProbe, type RampCtx, type RampResult } from "../lib/runner.ts";
import { rampLevels } from "../lib/ramp.ts";

export interface OversizeOpts { start: number; step: number; max: number; }

function framed(sizeBytes: number): Buffer {
  // A UTF_STRING field is length-prefixed with 2 bytes (max 64 KB), so a big
  // frame is built from many sub-64 KB fields; frame() switches to a 4-byte
  // length past 64 KB on its own, producing a genuinely oversized packet.
  const w = new SFSObjectWriter().putUtfString("c", "x");
  const chunk = 50_000;
  let remaining = Math.max(1, sizeBytes - 64);
  let i = 0;
  while (remaining > 0) { const n = Math.min(chunk, remaining); w.putUtfString("b" + i++, "a".repeat(n)); remaining -= n; }
  return encodePacket(1, 13, w).encode("sfs2x");
}

export async function run(ctx: RampCtx, opts: OversizeOpts): Promise<RampResult> {
  const { gameHost, gamePort } = ctx.target;
  const levels = rampLevels(opts.start, opts.step, opts.max, "linear"); // KB

  return runRamp("oversized", "frame-KB", levels, async (levelKB) => {
    const attacker = new Recorder();
    const frame = framed(levelKB * 1024);
    const t0 = now();
    let serverClosed = false;
    const sock = net.connect(gamePort, gameHost);
    await new Promise<void>((res) => { sock.once("connect", () => res()); sock.once("error", () => res()); });
    sock.on("close", () => { serverClosed = true; });
    try {
      sock.write(encodePacket(0, 0, new SFSObjectWriter().putUtfString("api", "1.7.6").putUtfString("cl", "x")).encode("sfs2x"));
      await sleep(40);
      sock.write(frame);
    } catch { /* write may fail on a huge frame */ }
    await sleep(600);
    attacker.ok(now() - t0);
    try { sock.destroy(); } catch { /* gone */ }

    // Is the box still serving real players after swallowing that frame?
    const victim = new Recorder();
    for (let i = 0; i < 5 && !ctx.abort.stop; i++) { await gameConnectProbe(gameHost, gamePort, victim); await sleep(50); }
    const overLimit = levelKB * 1024 > 1_000_000;
    return {
      summary: victim.summary(),
      note: `${levelKB}KB frame -> ${serverClosed ? "sender dropped" : "accepted"}${overLimit ? " (over 1MB cap)" : ""}`,
    };
  }, ctx);
}
