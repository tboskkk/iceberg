// Realistic capacity ramp: bring up a rising number of real, logged-in players
// (each registered via the WebAPI, joined to a room, emitting movement at a
// human rate) and measure how long it takes a player brought up at each level
// to log in and join. The breaking point is where join latency or login success
// degrades — i.e. the max concurrent players the box actually serves.
import { Recorder } from "../lib/metrics.ts";
import { LoadClient, joinRoom, now, sleep, spreadIp, type Account } from "../lib/loadclient.ts";
import { runRamp, errKind, type RampCtx, type RampResult } from "../lib/runner.ts";
import { rampLevels } from "../lib/ramp.ts";
import { loadPool } from "../lib/accounts.ts";

export interface CapacityOpts {
  start: number; step: number; max: number; mult: boolean;
  poolFile: string; world: string; lang: string; room: string;
  clientVersion?: string; moveIntervalMs: number; spread?: boolean;
}

interface Live { client: LoadClient; timer: ReturnType<typeof setInterval>; world: string; }

export async function run(ctx: RampCtx, opts: CapacityOpts): Promise<RampResult> {
  const pool = loadPool(opts.poolFile);
  const base = ctx.target.webapi;
  const { gameHost, gamePort, transport } = ctx.target;
  const levels = rampLevels(opts.start, opts.step, opts.max, opts.mult ? "mult" : "linear");
  const topLevel = levels[levels.length - 1]!;
  if (pool.accounts.length < topLevel) {
    ctx.log(`  pool has ${pool.accounts.length} accounts but the ramp needs ${topLevel}. Provision more or lower --max.`);
  }

  const live: Live[] = [];
  const bringUp = async (acct: Account, idx: number, rec: Recorder): Promise<void> => {
    const t0 = now();
    const src = opts.spread ? spreadIp(idx) : undefined;
    try {
      const join = await joinRoom(base, acct.accessToken, opts.world, opts.lang, opts.room, opts.clientVersion, src);
      const client = new LoadClient(gameHost, gamePort, transport, acct.username, join.joinRoomData, { localAddress: src, servername: ctx.target.servername });
      await client.open();
      const ok = await client.login();
      if (!ok) { rec.fail("login-timeout", now() - t0); client.close(); return; }
      rec.ok(now() - t0);
      const timer = setInterval(() => { if (!client.closed) (Math.random() < 0.5 ? client.move() : client.setVar()); }, opts.moveIntervalMs);
      live.push({ client, timer, world: join.world });
    } catch (e) {
      rec.fail(errKind(e), now() - t0);
    }
  };

  try {
    return await runRamp("capacity", "players", levels, async (level) => {
      const rec = new Recorder();
      const target = Math.min(level, pool.accounts.length);
      // Bring the number of live players up to `level`, in small concurrent batches.
      const batch = 25;
      for (let i = live.length; i < target && !ctx.abort.stop; i += batch) {
        const slice = pool.accounts.slice(i, Math.min(i + batch, target));
        await Promise.all(slice.map((a, k) => bringUp(a, i + k, rec)));
      }
      // Hold the population so movement traffic flows, then report.
      await sleep(ctx.holdMs);
      const up = live.filter((l) => !l.client.closed);
      const perWorld = new Map<string, number>();
      for (const l of up) perWorld.set(l.world, (perWorld.get(l.world) ?? 0) + 1);
      const worlds = [...perWorld].map(([w, n]) => `${w} ${n}`).join(", ");
      return { summary: rec.summary(), note: `${up.length} players online (${worlds}), joined ${rec.count()} this level` };
    }, ctx);
  } finally {
    for (const l of live) { clearInterval(l.timer); try { l.client.close(); } catch { /* gone */ } }
  }
}
