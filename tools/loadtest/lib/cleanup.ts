// Removes everything the harness leaves in the live database: the accounts it
// registered (prefix "loadtest_" by default) and every row keyed to them across
// the schema, plus (optionally) expired guest tokens/API keys left by the
// WebAPI floods. Opens the DB directly like tools/mod.ts, so it runs ON the box.
//
// Scoped strictly by the account prefix — it never touches a real player.
import { Database } from "bun:sqlite";

export interface CleanupReport {
  accounts: { swid: string; username: string }[];
  deletedByTable: Record<string, number>;
  expiredTokens: number;
  expiredApiKeys: number;
  unboundApiKeys: number;
  dryRun: boolean;
}

/** Column names of a table (name comes from sqlite_master, so it is safe to interpolate). */
function columns(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info('${table.replace(/'/g, "''")}')`).all() as { name: string }[]).map((c) => c.name);
}

export function cleanup(dbPath: string, prefix: string, opts: { dryRun?: boolean; purgeExpired?: boolean; purgeUnboundKeys?: boolean } = {}): CleanupReport {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA foreign_keys=ON");
    const like = `${prefix}%`;
    const accounts = db.query("SELECT swid, username FROM player_identity WHERE username LIKE ?").all(like) as { swid: string; username: string }[];
    const swids = accounts.map((a) => a.swid);
    const usernames = accounts.map((a) => a.username);
    const report: CleanupReport = { accounts, deletedByTable: {}, expiredTokens: 0, expiredApiKeys: 0, unboundApiKeys: 0, dryRun: !!opts.dryRun };
    if (accounts.length === 0 && !opts.purgeExpired && !opts.purgeUnboundKeys) return report;

    const tables = (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
    const inList = (n: number) => Array(n).fill("?").join(",");

    // Count (dry-run) or delete, scoped by swid or username, across every table
    // that has one of those columns. Deleting players(username) also cascades,
    // but sweeping by swid/username as well catches the no-FK tables (tokens,
    // api keys) and is idempotent.
    const run = (sql: string, params: unknown[]): number => {
      if (opts.dryRun) {
        const countSql = sql.replace(/^DELETE FROM/, "SELECT COUNT(*) AS n FROM");
        return (db.query(countSql).get(...params) as { n: number }).n;
      }
      return db.run(sql, params as any).changes;
    };

    const apply = () => {
      // Root delete first (cascades username- and swid-FK children when FKs on).
      if (usernames.length) {
        const n = run(`DELETE FROM players WHERE username IN (${inList(usernames.length)})`, usernames);
        if (n) report.deletedByTable["players"] = n;
      }
      for (const t of tables) {
        if (t === "players") continue;
        const cols = columns(db, t);
        let n = 0;
        if (cols.includes("swid") && swids.length) n += run(`DELETE FROM "${t}" WHERE swid IN (${inList(swids.length)})`, swids);
        else if (cols.includes("username") && usernames.length) n += run(`DELETE FROM "${t}" WHERE username IN (${inList(usernames.length)})`, usernames);
        if (n) report.deletedByTable[t] = (report.deletedByTable[t] ?? 0) + n;
      }
      if (opts.purgeExpired) {
        const now = new Date().toISOString();
        report.expiredTokens = run("DELETE FROM guest_controller_tokens WHERE expires_at < ?", [now]);
        report.expiredApiKeys = run("DELETE FROM guest_controller_api_keys WHERE expires_at < ?", [now]);
      }
      // Anonymous API keys (never bound to an account) are what the webapi/provision
      // floods mint in bulk; they expire on their own but pile up. A real client
      // mid-handshake would simply request a new one, so dropping them is safe.
      if (opts.purgeUnboundKeys) {
        report.unboundApiKeys = run("DELETE FROM guest_controller_api_keys WHERE swid IS NULL", []);
      }
    };

    if (opts.dryRun) apply();
    else db.transaction(apply)();
    return report;
  } finally {
    db.close();
  }
}
