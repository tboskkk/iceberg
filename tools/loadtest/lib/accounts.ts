// A reusable pool of real accounts for the capacity scenario. Provisioning
// hits the live WebAPI's registration flow, so it is paced and the accounts
// are prefixed (default "loadtest_") to make them easy to find and purge.
//
// Registration is rate-limited per address (AUTH_REGISTER_PER_HOUR, default 5).
// To seed a large pool against a real box either raise/disable that limit for
// the run, or (behind a proxy that trusts X-Forwarded-For) pass --xff-base to
// spread registrations across addresses. The harness never sets these for you.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { register, spreadIp, type Account, sleep } from "./loadclient.ts";

export interface Pool {
  webapi: string;
  prefix: string;
  createdAt: string;
  accounts: Account[];
}

export function loadPool(file: string): Pool {
  if (!existsSync(file)) throw new Error(`no account pool at ${file} — run the "provision" command first`);
  const pool = JSON.parse(readFileSync(file, "utf8")) as Pool;
  if (!pool.accounts?.length) throw new Error(`account pool ${file} is empty`);
  return pool;
}

/** Register `count` accounts, writing them to `file`. Appends to an existing pool. */
export async function provision(opts: {
  webapi: string;
  count: number;
  file: string;
  prefix?: string;
  paceMs?: number;
  xffBase?: string; // e.g. "203.0.113" -> .1, .2, ... per account (needs trusted proxy)
  spread?: boolean; // vary X-Forwarded-For across 127/8 to bypass the per-IP register limit (loopback + TRUST_PROXY)
  onProgress?: (done: number, total: number, lastError?: string) => void;
}): Promise<Pool> {
  const prefix = opts.prefix ?? "loadtest_";
  const existing: Pool | null = existsSync(opts.file) ? (JSON.parse(readFileSync(opts.file, "utf8")) as Pool) : null;
  const accounts: Account[] = existing?.accounts ?? [];
  const startIndex = accounts.length;

  for (let i = 0; i < opts.count; i++) {
    const n = startIndex + i;
    const username = `${prefix}${n}_${randomBytes(3).toString("hex")}`;
    const password = `Lt-${randomBytes(12).toString("base64url")}`;
    const xff = opts.spread ? spreadIp(n) : opts.xffBase ? `${opts.xffBase}.${(n % 254) + 1}` : undefined;
    try {
      accounts.push(await register(opts.webapi, username, password, xff));
      opts.onProgress?.(i + 1, opts.count);
    } catch (e) {
      opts.onProgress?.(i + 1, opts.count, (e as Error).message);
    }
    if (opts.paceMs) await sleep(opts.paceMs);
  }

  const pool: Pool = { webapi: opts.webapi, prefix, createdAt: new Date().toISOString(), accounts };
  // Real access tokens and passwords: owner read/write only. mode on write
  // only applies to a newly created file, so chmod an existing one too.
  writeFileSync(opts.file, JSON.stringify(pool, null, 2), { mode: 0o600 });
  try { chmodSync(opts.file, 0o600); } catch { /* best effort on exotic filesystems */ }
  return pool;
}
