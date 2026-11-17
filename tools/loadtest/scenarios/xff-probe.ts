// Security probe (not a load ramp): can per-address rate limits be bypassed by
// spoofing X-Forwarded-For from where this harness sits? With TRUST_PROXY set,
// the server believes the right-most XFF entry. Behind the proxy the proxy
// appends the real address, so spoofing is ignored (good). But if the ORIGIN
// port is reachable directly, the client's XFF is the only entry and is trusted
// — every per-IP limit (connect rate, login/register throttles) is defeated and
// one host looks like thousands.
//
// Run this against BOTH the public proxy URL and the raw origin host:port and
// compare. A bypass against the origin means: firewall the origin to the proxy.
import { now, sleep, issueApiKey } from "../lib/loadclient.ts";
import type { RampCtx } from "../lib/runner.ts";

const LOCKED = "AUTHORIZATION_ACCOUNT_LOCKED_OUT";

async function loginAttempt(base: string, apiKey: string, xff: string): Promise<{ status: number; code: string }> {
  try {
    const r = await fetch(`${base}/jgc/v5/client/T/guest/login`, {
      method: "POST",
      headers: { Authorization: `APIKEY ${apiKey}`, "Content-Type": "application/json", "X-Forwarded-For": xff },
      body: JSON.stringify({ loginValue: "no-such-account-loadtest", password: "wrong" }),
      signal: AbortSignal.timeout(8000),
    });
    const body: any = await r.json().catch(() => null);
    return { status: r.status, code: body?.error?.errors?.[0]?.code ?? "" };
  } catch {
    return { status: 0, code: "neterr" };
  }
}

/** The per-address login limit is 10/min; fire N and count how many were throttled. */
async function burst(base: string, apiKey: string, n: number, xffFor: (i: number) => string): Promise<number> {
  let limited = 0;
  for (let i = 0; i < n; i++) {
    const r = await loginAttempt(base, apiKey, xffFor(i));
    if (r.code === LOCKED) limited++;
  }
  return limited;
}

export async function run(ctx: RampCtx): Promise<void> {
  const base = ctx.target.webapi;
  const log = ctx.log;
  log("\nxff-probe — testing whether per-address limits can be bypassed by spoofing X-Forwarded-For.");

  // Reachability.
  const t0 = now();
  try {
    const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(5000) });
    log(`  reachable: ${base} -> HTTP ${r.status} in ${(now() - t0).toFixed(0)}ms`);
    await r.body?.cancel().catch(() => {});
  } catch (e) {
    log(`  NOT reachable: ${base} (${(e as Error).message}). Nothing else to test.`);
    return;
  }

  const apiKey = await issueApiKey(base);
  const N = 15; // > the 10/min login limit

  log(`  firing ${N} bad logins from a FIXED forwarded address...`);
  const fixedLimited = await burst(base, apiKey, N, () => "198.51.100.77");
  // Let the fixed-address window drain a little so it doesn't taint the next run.
  await sleep(1000);
  log(`  firing ${N} bad logins each from a DIFFERENT forwarded address...`);
  const variedLimited = await burst(base, apiKey, N, (i) => `198.51.100.${(i % 254) + 1}`);

  log("");
  log(`  fixed  XFF: ${fixedLimited}/${N} throttled`);
  log(`  varied XFF: ${variedLimited}/${N} throttled`);
  log("");

  if (fixedLimited === 0 && variedLimited === 0) {
    log("  INCONCLUSIVE: nothing was throttled. The login limit may be disabled (AUTH_LOGIN_PER_MIN=0),");
    log("  or the window didn't fill. Not a pass — re-run, or raise N.");
    return;
  }
  if (fixedLimited > 0 && variedLimited === 0) {
    log("  *** FINDING (HIGH): spoofed X-Forwarded-For BYPASSES the per-address limit from where you are. ***");
    log("  A single host can defeat every per-IP throttle by varying the header. If this was run against the");
    log("  raw origin port, the origin is reachable past the proxy and trusts client XFF.");
    log("  FIX: firewall the origin ports (3000 / 9933 / 8080 / 8088) so only the proxy can reach them,");
    log("  and confirm TRUST_PROXY matches the number of proxies actually in front of the server.");
    return;
  }
  log("  OK: spoofing X-Forwarded-For did not escape the limit from here — per-address throttling holds.");
  log("  (Still run this against the raw origin host:port to confirm the origin isn't reachable directly.)");
}
