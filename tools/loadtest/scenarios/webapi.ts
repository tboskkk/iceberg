// Flood the WebAPI with rising concurrency and measure a cheap GET's latency
// during it. Default mode "login" targets the expensive path: a VALID username
// with a wrong password forces the full 210,000-round PBKDF2 hash, the classic
// auth-endpoint CPU DoS. Also records the flood's own status mix, so you can see
// the rate limiter returning 429 (defending) vs the box slowing down.
import { Recorder } from "../lib/metrics.ts";
import { now, sleep, issueApiKey, spreadIp } from "../lib/loadclient.ts";
import { runRamp, webapiProbe, errKind, type RampCtx, type RampResult } from "../lib/runner.ts";
import { rampLevels } from "../lib/ramp.ts";

export type WebapiMode = "login" | "register" | "get";
export interface WebapiOpts { start: number; step: number; max: number; mult: boolean; mode: WebapiMode; username?: string; route?: string; spread?: boolean; }

async function oneRequest(ctx: RampCtx, opts: WebapiOpts, reqId: number): Promise<{ ok: boolean; ms: number; kind: string }> {
  const base = ctx.target.webapi;
  const t0 = now();
  // Spread per REQUEST (not per worker): each call looks like a new address, so
  // the per-IP api-key/login limits don't throttle the flood before it reaches
  // the handler (and the password hash) — that's the point of the CPU test.
  const xff = opts.spread ? { "X-Forwarded-For": spreadIp(reqId) } : {};
  try {
    if (opts.mode === "get") {
      const r = await fetch(`${base}${opts.route ?? "/game/v1/rooms"}`, { headers: xff, signal: AbortSignal.timeout(8000) });
      await r.body?.cancel().catch(() => {});
      return { ok: r.status < 500, ms: now() - t0, kind: String(r.status) };
    }
    const apiKey = await issueApiKey(base, opts.spread ? spreadIp(reqId) : undefined);
    if (opts.mode === "register") {
      const r = await fetch(`${base}/jgc/v5/client/T/guest/register?langPref=en`, {
        method: "POST", headers: { Authorization: `APIKEY ${apiKey}`, "Content-Type": "application/json", ...xff },
        // Same "loadtest_" prefix as provisioning, so one cleanup sweep removes these too.
        body: JSON.stringify({ password: "Lt-floodpw-123456", profile: { username: `loadtest_flood_${Date.now()}_${reqId}` } }),
        signal: AbortSignal.timeout(8000),
      });
      await r.body?.cancel().catch(() => {});
      return { ok: r.status < 500, ms: now() - t0, kind: String(r.status) };
    }
    // login: valid username (if given) + wrong password -> full hash computation
    const loginValue = opts.username ?? `nouser_${i}`;
    const r = await fetch(`${base}/jgc/v5/client/T/guest/login`, {
      method: "POST", headers: { Authorization: `APIKEY ${apiKey}`, "Content-Type": "application/json", ...xff },
      body: JSON.stringify({ loginValue, password: "definitely-the-wrong-password" }),
      signal: AbortSignal.timeout(8000),
    });
    await r.body?.cancel().catch(() => {});
    return { ok: r.status < 500, ms: now() - t0, kind: String(r.status) };
  } catch (e) {
    return { ok: false, ms: now() - t0, kind: errKind(e) };
  }
}

export async function run(ctx: RampCtx, opts: WebapiOpts): Promise<RampResult> {
  const levels = rampLevels(opts.start, opts.step, opts.max, opts.mult ? "mult" : "linear");
  if (opts.mode === "login" && !opts.username) {
    ctx.log("  (no --username given: login flood hits an unknown account, which skips the hash — pass a real account for the CPU-cost test)");
  }

  return runRamp("webapi", "workers", levels, async (level) => {
    const attacker = new Recorder();
    const victim = new Recorder();
    const deadline = now() + ctx.holdMs;
    let reqId = 0; // global per-request counter, so each request spreads to a distinct source IP
    const workers = Array.from({ length: level }, () => (async () => {
      while (now() < deadline && !ctx.abort.stop) {
        const r = await oneRequest(ctx, opts, reqId++);
        if (r.ok) attacker.ok(r.ms); else attacker.fail(r.kind, r.ms);
      }
    })());
    const probe = (async () => {
      while (now() < deadline && !ctx.abort.stop) { await webapiProbe(ctx.target.webapi, victim); await sleep(100); }
    })();
    await Promise.all([...workers, probe]);
    const a = attacker.summary();
    const top = a.errors[0] ? `, top=${a.errors[0].kind}×${a.errors[0].count}` : "";
    return { summary: victim.summary(), note: `flood ${a.ok}ok/${a.failed}non-2xx, p95 ${Number.isFinite(a.p95) ? a.p95.toFixed(0) : "—"}ms${top}` };
  }, ctx);
}
