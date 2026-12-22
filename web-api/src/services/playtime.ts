import * as db from "../database.ts";

db.db.exec(`
    CREATE TABLE IF NOT EXISTS player_playtime (
        username TEXT PRIMARY KEY,
        total_ms INTEGER NOT NULL DEFAULT 0,
        credited_until INTEGER NOT NULL DEFAULT 0
    )
`);
db.db.exec(`
    CREATE TABLE IF NOT EXISTS playtime_sessions (
        session_id INTEGER PRIMARY KEY,
        username TEXT NOT NULL,
        credited_at INTEGER NOT NULL
    )
`);

const STALE_SESSION_MS = 86_400_000;

function credit(sessionId: number, now: number) {
    const s = db.db.prepare("SELECT username, credited_at FROM playtime_sessions WHERE session_id = ?").get(sessionId) as { username: string; credited_at: number } | null;
    if (!s) return;
    const p = db.db.prepare("SELECT total_ms, credited_until FROM player_playtime WHERE username = ?").get(s.username) as { total_ms: number; credited_until: number } | null;
    const from = Math.max(s.credited_at, p?.credited_until ?? 0);
    if (now > from) {
        db.db.prepare(`INSERT INTO player_playtime (username, total_ms, credited_until) VALUES (?, ?, ?)
            ON CONFLICT(username) DO UPDATE SET total_ms = total_ms + ?, credited_until = MAX(credited_until, ?)`)
            .run(s.username, now - from, now, now - from, now);
    }
    db.db.prepare("UPDATE playtime_sessions SET credited_at = ? WHERE session_id = ?").run(now, sessionId);
}

export function sessionStarted(sessionId: number) {
    try {
        const row = db.getSession(sessionId) as { username?: string } | null;
        if (!row?.username) return;
        db.db.prepare("INSERT OR REPLACE INTO playtime_sessions (session_id, username, credited_at) VALUES (?, ?, ?)").run(sessionId, row.username, Date.now());
    } catch (error) {
        console.error("[PLAYTIME] Couldn't start session:", error);
    }
}

export function sessionsAlive(sessionIds: number[]) {
    try {
        const now = Date.now();
        db.db.transaction(() => {
            for (const id of sessionIds) credit(id, now);
            db.db.prepare("DELETE FROM playtime_sessions WHERE credited_at < ?").run(now - STALE_SESSION_MS);
        })();
    } catch (error) {
        console.error("[PLAYTIME] Couldn't credit sessions:", error);
    }
}

export function sessionEnded(sessionId: number) {
    try {
        db.db.transaction(() => {
            credit(sessionId, Date.now());
            db.db.prepare("DELETE FROM playtime_sessions WHERE session_id = ?").run(sessionId);
        })();
    } catch (error) {
        console.error("[PLAYTIME] Couldn't end session:", error);
    }
}

export function clearSessions() {
    try {
        db.db.prepare("DELETE FROM playtime_sessions").run();
    } catch (error) {
        console.error("[PLAYTIME] Couldn't clear sessions:", error);
    }
}

export function getPlaytimeSeconds(username: string): number | null {
    const now = Date.now();
    const row = db.db.prepare("SELECT total_ms, credited_until FROM player_playtime WHERE username = ?").get(username) as { total_ms: number; credited_until: number } | null;
    const sessions = db.db.prepare("SELECT credited_at FROM playtime_sessions WHERE username = ? AND credited_at >= ?").all(username, now - STALE_SESSION_MS) as { credited_at: number }[];
    if (!row && sessions.length === 0) return null;

    const creditedUntil = row?.credited_until ?? 0;
    const activeMs = sessions.reduce((total, session) => total + Math.max(0, now - Math.max(session.credited_at, creditedUntil)), 0);
    return Math.floor(((row?.total_ms ?? 0) + activeMs) / 1000);
}

export function setPlaytimeSeconds(username: string, seconds: number) {
    const now = Date.now();
    db.db.prepare(`INSERT INTO player_playtime (username, total_ms, credited_until) VALUES (?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET total_ms = excluded.total_ms, credited_until = excluded.credited_until`)
        .run(username, seconds * 1000, now);
    db.db.prepare("UPDATE playtime_sessions SET credited_at = ? WHERE username = ?").run(now, username);
}
