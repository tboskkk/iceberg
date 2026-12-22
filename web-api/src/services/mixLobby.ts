// The Mix lobby: a default group chat every Mix player is put in. Its
// settings are config.mix.lobby (config.ts). This file holds its rules;
// joining it is ensureLobbyMember (services/mixChat.ts), run from /state.
//
// - A lobby is an ordinary GROUP thread with a mix_lobbies row, so the app
//   needs no changes. It is never trusted, and nobody owns it: no player
//   can add or remove others, but anyone may leave, and stays out.
// - One lobby takes config.mix.lobby.size people; then the next one opens. The app
//   builds a list entry per member in the group panel and the gag tray, and
//   every message is stored once per member, so it can't grow without end.
import config from "../config.ts";
import * as db from "../database.ts";
import { MixError } from "./mixErrors.ts";
import { activeMute } from "./moderation.ts";

const sql = db.db;

// The environment variables are for the tests; config.ts is where to change these.
const settings = config.mix.lobby;
const env = process.env;
export const lobbyEnabled = env.MIX_LOBBY ? env.MIX_LOBBY === "1" : settings.enabled;
const lobbyName = (settings.name.trim() || "Mix Lobby").slice(0, 24);
const lobbySize = Number(env.MIX_LOBBY_SIZE || settings.size);
const lobbyMessageLimit = Number(env.MIX_LOBBY_MESSAGES_PER_MIN || settings.messagesPerMinute);

/** created_by of a lobby. No player has this SWID, so nobody can remove others. */
const LOBBY_OWNER = "system-lobby";

// CPI and the Mix app share accounts and this API; X-Mix-ClientToken (public,
// in each app's config) tells them apart. It only decides who is put in the
// lobby, never what they may do.
const mixAppTokens = new Set(settings.clientTokens);

export function isMixApp(req: any): boolean {
    return mixAppTokens.has(req.headers["x-mix-clienttoken"]);
}

/** A lobby's number (1, 2, ...), or null when the thread isn't a lobby. */
export function lobbyNumber(threadId: number): number | null {
    const row = sql.query("SELECT number FROM mix_lobbies WHERE thread_id = ?").get(threadId) as { number: number } | null;
    return row?.number ?? null;
}

export function lobbyTitle(n: number): string {
    return n === 1 ? lobbyName : `${lobbyName} ${n}`;
}

/** The lowest-numbered lobby with room, opening a new one when all are full. Call inside inTransaction. */
export function lobbyWithSpace(): { threadId: number; number: number } {
    const open = sql.query(`SELECT l.thread_id AS threadId, l.number FROM mix_lobbies l
        WHERE (SELECT COUNT(*) FROM mix_chat_members m WHERE m.thread_id = l.thread_id AND m.left_at IS NULL) < ?
        ORDER BY l.number LIMIT 1`).get(lobbySize) as { threadId: number; number: number } | null;
    if (open) return open;
    const next = (sql.query("SELECT COALESCE(MAX(number), 0) + 1 AS n FROM mix_lobbies").get() as { n: number }).n;
    const threadId = Number(sql.query("INSERT INTO mix_chat_threads (type, is_trusted, created_by) VALUES ('GROUP', 0, ?)")
        .run(LOBBY_OWNER).lastInsertRowid);
    sql.query("INSERT INTO mix_lobbies (thread_id, number) VALUES (?, ?)").run(threadId, next);
    console.log(`[MIX] Opened ${lobbyTitle(next)} (thread ${threadId})`);
    return { threadId, number: next };
}

const posted = new Map<string, { count: number; resetAt: number }>();

/**
 * Throws unless sender may post in a lobby now: lobbies are on, they aren't
 * muted, and they are under config.mix.lobby.messagesPerMinute (0 =
 * off). That limit is on top of MIX_CHAT_MESSAGES_PER_MIN.
 */
export function checkLobbyPost(sender: string): void {
    if (!lobbyEnabled) throw new MixError("NOT_FOUND");
    if (activeMute(sender)) throw new MixError("MODERATION_BLOCKED");
    purgeLobbyNotifications();
    if (lobbyMessageLimit === 0) return;
    const now = Date.now();
    let e = posted.get(sender);
    if (!e || e.resetAt <= now) {
        if (posted.size >= 50_000) for (const [k, v] of posted) if (v.resetAt <= now) posted.delete(k);
        e = { count: 0, resetAt: now + 60_000 };
        posted.set(sender, e);
    }
    if (++e.count > lobbyMessageLimit) throw new MixError("THROTTLED", 429);
}

// A player's old notifications are deleted when they poll, so those of a
// member who never comes back would pile up with every lobby message. Once
// an hour, drop lobby notifications over a day old. A returning app sees the
// gap in its sequence and resyncs from /state, which has everything.
let nextPurge = 0;
function purgeLobbyNotifications(): void {
    const now = Date.now();
    if (now < nextPurge) return;
    nextPurge = now + 3_600_000;
    sql.query(`DELETE FROM mix_pending_notifications WHERE created_at < datetime('now', '-1 day')
        AND COALESCE(json_extract(data, '$.Message.ChatThreadId'), json_extract(data, '$.ChatThreadId'),
            json_extract(data, '$.ChatThread.ChatThreadId'), json_extract(data, '$.ChatThreadNickname.ChatThreadId'))
            IN (SELECT thread_id FROM mix_lobbies)`).run();
}
