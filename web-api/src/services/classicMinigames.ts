/**
 * Coins from the classic minigames (Bean Counters, Ice Fishing, ...).
 *
 * The games run entirely in the client, so the server can't check a score.
 * It limits what a score can be worth instead: a game needs a one-time
 * ticket issued when it starts, and what the ticket pays is capped by the
 * time since then on the server's clock, per ticket and per player per day
 * (config.classicMinigames).
 */

import crypto from "node:crypto";
import config from "../config.ts";
import * as db from "../database.ts";
import { logSafe } from "../utils/logSafe.ts";

const rules = config.classicMinigames;

export const isClassicGame = (game: unknown): game is string => typeof game === "string" && rules.games.includes(game);

/**
 * The game that pays double on a day. Each block of days as long as the game
 * list is one shuffle of it, so every game gets its turn. Worked out from the
 * day alone: every restart, and every server, picks the same one.
 */
export function doubleGame(day: number = db.currentTaskDay()): string {
    const block = Math.floor(day / rules.games.length);
    const order = (game: string) => crypto.createHash("sha256").update(`${block}:${game}`).digest("hex");
    const shuffled = [...rules.games].sort((a, b) => (order(a) < order(b) ? -1 : 1));
    return shuffled[day % rules.games.length];
}

/** Starts a game: issues its ticket, dropping the player's oldest unused ones past the limit. */
export function startGame(username: string, game: string, now = Date.now()) {
    const ticket = crypto.randomBytes(24).toString("base64url");
    // Fixed now, so a game started on its double day still pays double after midnight.
    const doubled = game === doubleGame(db.currentTaskDay(now));
    db.db.transaction(() => {
        // Finished tickets are kept for a day after they expire, to answer repeats.
        db.db.prepare("DELETE FROM classic_minigame_tickets WHERE issued_at < ?").run(now - rules.ticketMs - 86_400_000);
        db.db.prepare("DELETE FROM classic_minigame_tickets WHERE username = ? AND finished_at IS NULL AND issued_at < ?").run(username, now - rules.ticketMs);
        const dropped = db.db.prepare(`
            DELETE FROM classic_minigame_tickets WHERE ticket IN (
                SELECT ticket FROM classic_minigame_tickets WHERE username = ? AND finished_at IS NULL
                ORDER BY issued_at DESC, rowid DESC LIMIT -1 OFFSET ?
            )
        `).run(username, rules.maxOpenTickets - 1).changes;
        if (dropped > 0) console.log(`[MINIGAME] ${logSafe(username)} has over ${rules.maxOpenTickets} games open: dropped ${dropped} old ticket(s)`);
        db.db.prepare("INSERT INTO classic_minigame_tickets (ticket, username, game, doubled, issued_at) VALUES (?, ?, ?, ?, ?)")
            .run(ticket, username, game, doubled ? 1 : 0, now);
    })();
    return { ticket, doubled };
}

export type FinishResult =
    | { ok: true; coins: number; earned: number; doubled: boolean; repeated: boolean }
    | { ok: false; status: number; error: string };

/** Ends a game and pays its coins. Repeating a finished ticket gives the first result and pays nothing. */
export function finishGame(username: string, ticket: string, game: string, asked: number, now = Date.now()): FinishResult {
    return db.db.transaction((): FinishResult => {
        const row = db.db.prepare("SELECT * FROM classic_minigame_tickets WHERE ticket = ?").get(ticket) as any;
        // The same answer for someone else's ticket, so it doesn't tell which tickets exist.
        if (!row || row.username !== username) return { ok: false, status: 404, error: "UNKNOWN_TICKET" };
        if (row.game !== game) return { ok: false, status: 409, error: "WRONG_GAME" };
        const doubled = row.doubled === 1;
        if (row.finished_at !== null) return { ok: true, coins: row.paid, earned: row.earned, doubled, repeated: true };
        const played = Math.max(0, now - row.issued_at);
        if (played > rules.ticketMs) return { ok: false, status: 410, error: "TICKET_EXPIRED" };

        const day = db.currentTaskDay(now);
        const today = db.db.prepare("SELECT coins FROM classic_minigame_days WHERE username = ? AND day = ?").get(username, day) as any;
        const caps = {
            time: rules.baseCoins + Math.floor((rules.coinsPerMinute * played) / 60_000),
            ticket: rules.maxPerTicket,
            day: Math.max(0, rules.maxPerDay - (today?.coins ?? 0)),
        };
        const earned = Math.min(asked, ...Object.values(caps));
        if (earned < asked) {
            const by = Object.entries(caps).filter(([, cap]) => cap === earned).map(([name]) => name).join(" and ");
            console.log(`[MINIGAME] ${logSafe(username)} ${game}: ${asked} coins cut to ${earned} by the ${by} cap (played ${Math.round(played / 1000)}s)`);
        }
        const coins = doubled ? earned * 2 : earned;

        db.db.prepare("UPDATE classic_minigame_tickets SET finished_at = ?, earned = ?, paid = ? WHERE ticket = ?").run(now, earned, coins, ticket);
        if (earned > 0) {
            // One row per player: an earlier day's count is replaced.
            db.db.prepare(`
                INSERT INTO classic_minigame_days (username, day, coins) VALUES (?, ?, ?)
                ON CONFLICT(username) DO UPDATE SET
                    coins = CASE WHEN classic_minigame_days.day = excluded.day THEN classic_minigame_days.coins ELSE 0 END + excluded.coins,
                    day = excluded.day
            `).run(username, day, earned);
            db.addPlayerCoins(username, coins);
        }
        return { ok: true, coins, earned, doubled, repeated: false };
    })();
}
