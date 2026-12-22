/**
 * Last-login tracking.
 *
 * Adds a player_identity.last_login_at column the first time it is needed and
 * stamps it whenever a player signs in (Guest Controller login for the game
 * and Disney Mix clients, and the web dashboard). Everything here is
 * best-effort: a failure is logged and never blocks a login.
 */

import * as db from "../database.ts";

let columnReady = false;

function ensureColumn(): boolean {
    if (columnReady) return true;
    try {
        const cols = db.db.prepare(`PRAGMA table_info("player_identity")`).all() as { name: string }[];
        if (!cols.some((c) => c.name === "last_login_at")) {
            db.db.exec(`ALTER TABLE player_identity ADD COLUMN last_login_at TEXT`);
        }
        columnReady = true;
    } catch (error) {
        console.error("[LAST-LOGIN] Couldn't add player_identity.last_login_at:", error);
    }
    return columnReady;
}

/** Stamp "now" as this player's last login. */
export function recordLogin(swid: string): void {
    if (!swid || !ensureColumn()) return;
    try {
        db.db.prepare("UPDATE player_identity SET last_login_at = ? WHERE swid = ?").run(new Date().toISOString(), swid);
    } catch (error) {
        console.error("[LAST-LOGIN] Couldn't record login:", error);
    }
}

/** ISO timestamp of the player's last login, or null if they never have. */
export function getLastLogin(swid: string): string | null {
    if (!ensureColumn()) return null;
    try {
        const row = db.db.prepare("SELECT last_login_at FROM player_identity WHERE swid = ?").get(swid) as
            | { last_login_at?: string | null }
            | null;
        return row?.last_login_at ?? null;
    } catch {
        return null;
    }
}

/** SQL expression for the column in queries that alias player_identity as pi. */
export function lastLoginColumn(): string {
    return ensureColumn() ? "pi.last_login_at" : "NULL";
}
