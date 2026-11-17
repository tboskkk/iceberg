// Audit 2026-11-13 (realistic benchmark): every table bots write has a swid or username
// column, so cleanup covers it. Tables without one: encryption_keys (anonymous,
// expire and the web API prunes them), mix_chat_messages/threads/reports,
// community_tasks, settings, mix_moderation_rules (bots never write these).
// Verifies the destructive `cleanup` path on a throwaway database: it removes
// every harness account (prefix) and all their rows (incl. tokens + api keys),
// a dry run deletes nothing, and a REAL player and their tokens are untouched.
import { Database } from "bun:sqlite";
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { createPlayer } from "./lib/mix-client.ts";
import { provision } from "./loadtest/lib/accounts.ts";
import { cleanup } from "./loadtest/lib/cleanup.ts";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const { check, finish } = makeChecker();

const api = await startWebApi({ env: { ALLOW_SWID_AUTH: "1" } }); // createPlayer needs SWID auth to make the real account
const DB = api.dbPath;

// 3 harness accounts (with real tokens + bound api keys from registration).
const pool = await provision({ webapi: api.base, count: 3, file: join(mkdtempSync(join(tmpdir(), "clean-")), "p.json"), prefix: "loadtest_" });
// A real player that must survive, with a token and an api key of their own.
await createPlayer(api.base, DB, "{REAL-KID}", "RealKid1");
{
  const db = new Database(DB);
  db.run("INSERT INTO guest_controller_tokens (token, token_type, swid, expires_at) VALUES ('real-tok', 'access', '{REAL-KID}', ?)", [new Date(Date.now() + 3_600_000).toISOString()]);
  db.run("INSERT INTO guest_controller_api_keys (api_key, swid, expires_at) VALUES ('real-key', '{REAL-KID}', ?)", [new Date(Date.now() + 3_600_000).toISOString()]);
  // Anonymous keys like the floods mint (swid NULL), not yet expired.
  db.run("INSERT INTO guest_controller_api_keys (api_key, swid, expires_at) VALUES ('anon-1', NULL, ?)", [new Date(Date.now() + 3_600_000).toISOString()]);
  db.run("INSERT INTO guest_controller_api_keys (api_key, swid, expires_at) VALUES ('anon-2', NULL, ?)", [new Date(Date.now() + 3_600_000).toISOString()]);
  db.close();
}

await api.stop(); // operate on the file with the server down, for a deterministic test

const q = (sql: string, ...p: any[]) => { const d = new Database(DB, { readonly: true }); try { return (d.query(sql).get(...p) as any).n as number; } finally { d.close(); } };

check(q("SELECT COUNT(*) n FROM player_identity WHERE username LIKE 'loadtest_%'") === 3, "3 harness accounts exist before cleanup");
check(pool.accounts.length === 3, "pool recorded 3 accounts");

// Dry run deletes nothing.
const dry = cleanup(DB, "loadtest_", { dryRun: true });
check(dry.accounts.length === 3 && Object.values(dry.deletedByTable).reduce((a, b) => a + b, 0) > 0, "dry run reports rows but changes nothing");
check(q("SELECT COUNT(*) n FROM player_identity WHERE username LIKE 'loadtest_%'") === 3, "dry run left all 3 harness accounts in place");

check(q("SELECT COUNT(*) n FROM guest_controller_api_keys WHERE swid IS NULL") === 2, "2 anonymous api keys exist before cleanup");

// Real delete.
const rep = cleanup(DB, "loadtest_", { purgeExpired: true, purgeUnboundKeys: true });
check(q("SELECT COUNT(*) n FROM player_identity WHERE username LIKE 'loadtest_%'") === 0, "all harness accounts removed");
check(q("SELECT COUNT(*) n FROM players WHERE username LIKE 'loadtest_%'") === 0, "harness players rows removed (cascade)");
const loadtestSwids = pool.accounts.map((a) => `'${a.swid}'`).join(",");
check(q(`SELECT COUNT(*) n FROM guest_controller_tokens WHERE swid IN (${loadtestSwids})`) === 0, "harness tokens removed");
check(q(`SELECT COUNT(*) n FROM guest_controller_api_keys WHERE swid IN (${loadtestSwids})`) === 0, "harness api keys removed");

// The real player and their credentials survive.
check(q("SELECT COUNT(*) n FROM player_identity WHERE swid = '{REAL-KID}'") === 1, "real player identity untouched");
check(q("SELECT COUNT(*) n FROM players p JOIN player_identity pi ON pi.username = p.username WHERE pi.swid = '{REAL-KID}'") === 1, "real player row untouched");
check(q("SELECT COUNT(*) n FROM guest_controller_tokens WHERE token = 'real-tok'") === 1, "real player's token untouched");
check(q("SELECT COUNT(*) n FROM guest_controller_api_keys WHERE api_key = 'real-key'") === 1, "real player's (bound) api key untouched");
check(q("SELECT COUNT(*) n FROM guest_controller_api_keys WHERE swid IS NULL") === 0, "anonymous (unbound) api keys purged");
check(rep.unboundApiKeys === 2, "report counted 2 unbound api keys removed");
check(rep.accounts.length === 3, "report named the 3 removed accounts");

finish();
