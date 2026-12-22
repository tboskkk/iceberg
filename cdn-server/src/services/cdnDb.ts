// The CDN server's own SQLite database: the CDN config/required-packs/history
// settings (services/cdnConfig.ts) and the upload-token tables
// (services/cdnTokens.ts). Deliberately separate from the game database:
// cdn-server never touches cpi_data.db (password hashes); playerimport
// generates SQL for operators to apply by hand for the same reason.
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import config from "../config.ts";

// Declared in config.ts (config.cdn.dbPath), like every other setting.
export const CDN_DB_PATH: string = config.cdn.dbPath;

mkdirSync(dirname(CDN_DB_PATH), { recursive: true });
export const db = new Database(CDN_DB_PATH);
db.exec("PRAGMA journal_mode = WAL");
// A second process (the panel's tools, a restart) may hold the file briefly.
db.exec("PRAGMA busy_timeout = 5000");
for (const file of [CDN_DB_PATH, `${CDN_DB_PATH}-wal`, `${CDN_DB_PATH}-shm`]) {
    try { chmodSync(file, 0o600); } catch { /* windows / already gone */ }
}

db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS cdn_upload_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        created_by TEXT,
        created_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS cdn_upload_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        token_id INTEGER,
        label TEXT,
        address TEXT,
        action TEXT,
        detail TEXT,
        result TEXT NOT NULL
    );
`);

/** Same semantics as web-api's database.ts getSetting/setSetting. */
export function getSetting(key: string): string | null {
    const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
    return row ? row.value : null;
}

export function setSetting(key: string, value: string): void {
    db.run(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
        [key, value],
    );
}
