// Player administration for the panel's signed admin routes: the dashboard
// user payload, profile edits, role/quest/import/delete operations and the
// CPI/Mix session lists. These rules formerly lived in
// web-api/src/routes/dashboard.ts (the Glacier game dashboard, since
// removed); the panel's editor is now their only consumer, so they live
// with the admin module that serves them. Every function takes the injected
// deps (see routes.ts WebApiDeps) - the same database helpers and services
// the dashboard used, reached through main.ts instead of direct imports.
import crypto from "node:crypto";
import type { WebApiDeps } from "./routes.ts";

export const MASCOT_NAMES = ["AuntArctic", "Rockhopper", "Rookie", "DJCadence"] as const;
export const XP_PER_LEVEL = 1_000_000;

// Each mascot's own level cap. Edit the numbers here.
const MASCOT_MAX_LEVELS: Record<(typeof MASCOT_NAMES)[number], number> = {
    AuntArctic: 9,
    Rockhopper: 9,
    Rookie: 6,
    DJCadence: 3
};
const ROLE_LABELS: Record<string, string> = { player: "Player", moderator: "Moderator", admin: "Admin" };

function storedRoleFor(d: WebApiDeps, swid: string): string | null {
    return d.getPlayerIdentityAndRole(swid)?.role ?? null;
}

function roleLockFor(d: WebApiDeps, username: string): string | null {
    const table = d.rawDb.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'admin_role_locks'").get();
    if (!table) return null;
    const row = d.rawDb.query("SELECT role FROM admin_role_locks WHERE username = ?").get(username) as { role: string } | null;
    return row?.role ?? null;
}

function roleSourceFor(d: WebApiDeps, username: string): "config" | "panel" | null {
    if (d.isStaffAdmin(username)) return "config";
    if (roleLockFor(d, username) !== null) return "panel";
    return null;
}

function nameProblem(reason: string | undefined): string {
    return (
        {
            length: "Names must be 3 to 20 characters",
            chars: 'Names may use letters, digits, "_", "-" and "." only',
            mixed: "Names may use letters from only one alphabet",
            spacing: "Names may not contain double spaces"
        }[reason || ""] || "Invalid name"
    );
}

export function buildDashboardUserPayload(d: WebApiDeps, swid: string) {
    const identity = d.getPlayerBySwid(swid);
    if (!identity) return null;

    const fullData = d.getFullPlayerData(identity.username);
    if (!fullData) return null;

    const identityRow = d.rawDb
        .query("SELECT created_at FROM player_identity WHERE swid = ?")
        .get(swid) as { created_at?: string } | null;

    const activeSession = d.getActiveSessionBySwid(swid) as any;
    const mute = d.mod.activeMute(swid);
    const ban = d.mod.isBanned(swid);
    const role = d.effectiveRole(identity.username, storedRoleFor(d, identity.swid));

    const mascotXP: Record<string, number> = {};
    const mascotLevels: Record<string, number> = {};
    for (const mascot of MASCOT_NAMES) {
        const xp = Number(fullData.mascotXP?.[mascot] ?? 0);
        mascotXP[mascot] = xp;
        mascotLevels[mascot] = Math.floor(xp / XP_PER_LEVEL);
    }

    const quests = Array.isArray(fullData.quests) ? fullData.quests : [];
    const completedQuests = quests.filter((q: any) => q.status === 3 || q.timesCompleted > 0).length;
    const activeQuests = quests.filter((q: any) => q.status === 2).length;

    return {
        identity: {
            swid: identity.swid,
            username: identity.username,
            displayName: identity.displayName || identity.username,
            email: identity.email ?? null,
            parentEmail: identity.parentEmail ?? null,
            role,
            createdAt: identityRow?.created_at ?? null,
            lastLoginAt: d.lastLogin.getLastLogin(identity.swid),
            roleSource: roleSourceFor(d, identity.username),
            playtimeSeconds: d.playerData.getPlayerPlaytimeSeconds(identity.username)
        },
        profile: {
            colour: Number(fullData.profile?.colour ?? 15),
            avatarImageVersion: d.avatarImages.avatarVersions(identity.swid, fullData.profile?.colour).image,
            avatarThumbVersion: d.avatarImages.avatarVersions(identity.swid, fullData.profile?.colour).thumb,
            daysOld: Number(fullData.profile?.daysOld ?? 1),
            claimedWelcomeKit: Boolean(fullData.claimedWelcomeKit)
        },
        assets: {
            coins: Number(fullData.assets?.coins ?? 0),
            savedOutfitSlots: Number(fullData.assets?.savedOutfitSlots ?? 0),
            equipmentCount: Array.isArray(fullData.equipment) ? fullData.equipment.length : 0,
            templatesCount: Array.isArray(fullData.assets?.equipmentTemplates)
                ? fullData.assets.equipmentTemplates.length
                : 0,
            durablesCount: Array.isArray(fullData.assets?.durables) ? fullData.assets.durables.length : 0,
            tubesCount: Array.isArray(fullData.assets?.tubes) ? fullData.assets.tubes.length : 0,
            emotePacksCount: Array.isArray(fullData.assets?.emotePacks) ? fullData.assets.emotePacks.length : 0,
            colourPacksCount: Array.isArray(fullData.assets?.colourPacks) ? fullData.assets.colourPacks.length : 0
        },
        mascotXP,
        mascotLevels,
        mascotMaxLevels: MASCOT_MAX_LEVELS,
        igloo: {
            activeLayoutId: fullData.iglooData?.activeLayoutId ?? null,
            visibility: Number(fullData.iglooData?.visibility ?? 2),
            layoutCount: Array.isArray(fullData.iglooLayouts) ? fullData.iglooLayouts.length : 0
        },
        quests: {
            completed: completedQuests,
            active: activeQuests,
            totalTracked: quests.length,
            list: quests.map((q: any) => ({
                questId: String(q.questId ?? q.quest_id ?? ""),
                status: Number(q.status ?? 0),
                timesCompleted: Number(q.timesCompleted ?? q.times_completed ?? 0)
            }))
        },
        session: activeSession
            ? {
                  online: true,
                  roomName: activeSession.room_name || null,
                  world: activeSession.world || null,
                  clientVersion: activeSession.client_version || null
              }
            : { online: false },
        moderation: {
            banned: Boolean(ban),
            muted: Boolean(mute),
            muteExpiresAt: mute?.expires_at ?? null,
            muteReason: mute?.reason ?? null
        }
    };
}

const KEEP_ON_DELETE = new Set(["mix_bans", "mix_sanctions", "mix_reports", "moderation_mutes", "chat_log"]);

function renameUsernameAcrossTables(d: WebApiDeps, swid: string, oldUsername: string, newUsername: string) {
    const tables = d.rawDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];

    d.rawDb.exec("PRAGMA foreign_keys = OFF");
    try {
        const tx = d.rawDb.transaction(() => {
            for (const { name } of tables) {
                if (KEEP_ON_DELETE.has(name)) continue;
                const cols = d.rawDb.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[];
                const colNames = new Set(cols.map((c) => c.name));

                if (name === "player_identity") {
                    d.rawDb.prepare(`UPDATE player_identity SET username = ? WHERE swid = ?`).run(newUsername, swid);
                    continue;
                }

                if (colNames.has("username")) {
                    if (oldUsername.toLowerCase() !== newUsername.toLowerCase()) {
                        d.rawDb.prepare(`DELETE FROM "${name}" WHERE username = ?`).run(newUsername);
                    }
                    d.rawDb.prepare(`UPDATE "${name}" SET username = ? WHERE username = ?`).run(newUsername, oldUsername);
                }

                if (colNames.has("referred_by")) {
                    d.rawDb.prepare(`UPDATE "${name}" SET referred_by = ? WHERE referred_by = ?`).run(newUsername, oldUsername);
                }
            }
        });
        tx();
    } finally {
        d.rawDb.exec("PRAGMA foreign_keys = ON");
    }
}

function deletePlayerAccount(d: WebApiDeps, swid: string, username: string) {
    const tables = d.rawDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];

    d.rawDb.exec("PRAGMA foreign_keys = OFF");
    try {
        const tx = d.rawDb.transaction(() => {
            for (const { name } of tables) {
                if (KEEP_ON_DELETE.has(name)) continue;
                const cols = d.rawDb.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[];
                const colNames = new Set(cols.map((c) => c.name));

                if (colNames.has("swid")) {
                    d.rawDb.prepare(`DELETE FROM "${name}" WHERE swid = ?`).run(swid);
                }
                if (colNames.has("username")) {
                    d.rawDb.prepare(`DELETE FROM "${name}" WHERE username = ?`).run(username);
                }
                if (colNames.has("referred_by")) {
                    d.rawDb.prepare(`UPDATE "${name}" SET referred_by = NULL WHERE referred_by = ?`).run(username);
                }
                // Other players' friendship rows that point at this account.
                if (colNames.has("friend_user_id")) {
                    d.rawDb.prepare(`DELETE FROM "${name}" WHERE friend_user_id = ?`).run(swid);
                }
            }
        });
        tx();
    } finally {
        d.rawDb.exec("PRAGMA foreign_keys = ON");
    }
}

export type EditResult = { ok: true; username: string } | { ok: false; status: number; error: string };
const editFail = (status: number, error: string): EditResult => ({ ok: false, status, error });

/**
 * Validates every field first, then applies them, so one bad value can't leave
 * an earlier field already changed. (Not one big transaction: a rename turns
 * foreign keys off, which SQLite ignores inside a transaction.)
 * Mascot XP and quest progress are admin-only, whoever's account it is.
 */
export function applyProfileEdits(d: WebApiDeps, targetSwid: string, targetUsername: string, body: any, actorIsAdmin: boolean): EditResult {
    const b = body && typeof body === "object" ? body : {};

    if ((b.mascotXP !== undefined || b.completeQuest !== undefined) && !actorIsAdmin) {
        return editFail(403, "Only admins can change mascot XP or quest progress.");
    }

    // ---- validate ----
    let newUsername: string | undefined;
    if (b.username !== undefined) {
        const checked = d.checkName(typeof b.username === "string" ? b.username.trim() : "");
        if (!checked.ok) return editFail(400, `Username: ${nameProblem(checked.reason)}`);
        if (
            checked.name.toLowerCase() !== targetUsername.toLowerCase() &&
            (d.usernameTakenNoCase(checked.name) || d.isDisplayNameTaken(checked.name, targetSwid) || d.isReservedStaffName(checked.name))
        ) {
            return editFail(409, "That username is already in use.");
        }
        if (checked.name !== targetUsername) {
            if (!actorIsAdmin) {
                return editFail(403, "Only admins can change usernames.");
            }
            // The game server keys its live session by username.
            if (d.getActiveSessionBySwid(targetSwid)) {
                return editFail(409, "Username can't be changed while the player is in game.");
            }
            newUsername = checked.name;
        }
    }

    let newDisplayName: string | undefined;
    if (b.displayName !== undefined) {
        const checked = d.checkName(typeof b.displayName === "string" ? b.displayName : "");
        if (!checked.ok) return editFail(400, `Display name: ${nameProblem(checked.reason)}`);
        const current = d.getPlayerBySwid(targetSwid)?.displayName ?? "";
        if (checked.name.toLowerCase() !== current.toLowerCase() && d.isDisplayNameTaken(checked.name, targetSwid)) {
            return editFail(409, "That display name is already in use.");
        }
        newDisplayName = checked.name;
    }

    const emails: { email?: string | null; parentEmail?: string | null } = {};
    if (b.email !== undefined) {
        const norm = d.normalizeEmail(b.email);
        if (norm !== null && !d.isValidEmail(norm)) return editFail(400, "Email format is invalid.");
        emails.email = norm;
    }
    if (b.parentEmail !== undefined) {
        const norm = d.normalizeEmail(b.parentEmail);
        if (norm !== null && !d.isValidEmail(norm)) return editFail(400, "Parent email format is invalid.");
        emails.parentEmail = norm;
    }

    let colour: number | undefined;
    if (b.colour !== undefined) {
        colour = Number(b.colour);
        if (!Number.isInteger(colour) || colour < 0 || colour > 47) {
            return editFail(400, "Penguin colour must be an integer between 0 and 47.");
        }
    }

    // Coin editing is disabled for all users; body.coins is intentionally ignored.

    const xpEdits: [string, number][] = [];
    if (b.mascotXP && typeof b.mascotXP === "object") {
        for (const [mascot, val] of Object.entries(b.mascotXP)) {
            if (!MASCOT_NAMES.includes(mascot as any)) continue;
            const xp = Number(val);
            const maxLevel = MASCOT_MAX_LEVELS[mascot as keyof typeof MASCOT_MAX_LEVELS];
            if (!Number.isInteger(xp) || xp < 0 || xp > maxLevel * XP_PER_LEVEL) {
                return editFail(400, `${mascot} XP must be between 0 and ${(maxLevel * XP_PER_LEVEL).toLocaleString()} (level ${maxLevel}).`);
            }
            xpEdits.push([mascot, xp]);
        }
    }

    let questId: string | undefined;
    if (b.completeQuest !== undefined) {
        questId = typeof b.completeQuest === "string" ? b.completeQuest.trim() : "";
        if (!questId || questId.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(questId)) {
            return editFail(400, "Invalid quest ID.");
        }
    }

    let iglooVisibility: number | undefined;
    if (b.iglooVisibility !== undefined) {
        iglooVisibility = Number(b.iglooVisibility);
        if (![0, 1, 2].includes(iglooVisibility)) {
            return editFail(400, "Igloo visibility must be 0 (Private), 1 (Friends), or 2 (Public).");
        }
    }

    // ---- apply ----
    if (newDisplayName !== undefined && !d.setPlayerDisplayName(targetSwid, newDisplayName)) {
        return editFail(409, "That display name is already in use.");
    }

    let activeUsername = targetUsername;
    if (newUsername) {
        renameUsernameAcrossTables(d, targetSwid, activeUsername, newUsername);
        activeUsername = newUsername;
    }

    if (Object.keys(emails).length > 0) d.setPlayerEmails(targetSwid, emails);

    if (colour !== undefined) {
        const current = d.getPlayerProfile(activeUsername);
        d.updatePlayerProfile(activeUsername, colour, current?.daysOld ?? 1);
    }

    for (const [mascot, xp] of xpEdits) d.setMascotXP(activeUsername, mascot, xp);

    if (questId !== undefined) {
        const existing = d.getOrCreateQuest(activeUsername, questId);
        const nextCount = Math.max(1, Number(existing.timesCompleted ?? 0) + 1);
        d.updateQuestStatus(activeUsername, questId, 3, nextCount, new Date().toISOString());
    }

    if (iglooVisibility !== undefined) {
        d.rawDb.prepare("INSERT OR IGNORE INTO igloo_data (username, visibility) VALUES (?, ?)").run(activeUsername, iglooVisibility);
        d.rawDb.prepare("UPDATE igloo_data SET visibility = ? WHERE username = ?").run(activeUsername, iglooVisibility);
    }

    return { ok: true, username: activeUsername };
}

// =============================================================================
// Sessions (Club Penguin Island + Disney Mix)
// =============================================================================

// client_key is the first 16 hex of sha256(X-Mix-ClientToken), as storeMixSession() saves it.
const mixClientKey = (token: string) => crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 16);
let mixAppKeysCache: Set<string> | null = null;
function mixAppKeys(d: WebApiDeps): Set<string> {
    return (mixAppKeysCache ??= new Set((d.mixClientTokens ?? []).map(mixClientKey)));
}

function allTableNames(d: WebApiDeps): string[] {
    return (
        d.rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as {
            name: string;
        }[]
    ).map((t) => t.name);
}

function tableColumns(d: WebApiDeps, table: string): Set<string> {
    return new Set((d.rawDb.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name));
}

const pickCol = (cols: Set<string>, names: string[]) => names.find((n) => cols.has(n)) ?? null;

// Stored times come in as ISO text, SQLite "YYYY-MM-DD HH:MM:SS" (UTC) or epoch
// seconds/milliseconds. Callers get ISO.
function toIso(value: unknown): string | null {
    if (value === null || value === undefined || value === "") return null;
    let dt: Date;
    if (typeof value === "number" || /^\d+$/.test(String(value))) {
        const n = Number(value);
        dt = new Date(n < 1e12 ? n * 1000 : n);
    } else {
        const s = String(value);
        dt = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(" ", "T") + "Z");
    }
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

function whoIs(d: WebApiDeps, swid: string) {
    const p = d.getPlayerBySwid(swid);
    return { username: p?.username ?? null, displayName: p ? p.displayName || p.username : null };
}

const SESSION_LIMIT = 500;

// Game sessions: player_sessions. A confirmed row is a player in game ("active");
// an unconfirmed one is a session that was opened but never completed ("opened").
export function listCpiSessions(d: WebApiDeps) {
    const cols = tableColumns(d, "player_sessions");
    const startCol = pickCol(cols, ["created_at", "started_at", "connected_at"]);
    const seenCol = pickCol(cols, ["last_seen_at", "last_seen", "last_activity_at", "last_activity", "updated_at"]);
    // An explicit column list, never SELECT *: this table can hold join tokens.
    const select = ["swid", "confirmed", "room_name", "world", "client_version", startCol, seenCol]
        .filter((c): c is string => Boolean(c) && cols.has(c as string))
        .map((c) => `"${c}"`)
        .join(", ");
    const order = startCol ? `ORDER BY "${startCol}" DESC` : "";
    const rows = d.rawDb.prepare(`SELECT ${select} FROM player_sessions ${order} LIMIT ${SESSION_LIMIT}`).all() as any[];
    return rows.map((r) => ({
        platform: "cpi" as const,
        swid: r.swid,
        ...whoIs(d, r.swid),
        state: r.confirmed ? "active" : "opened",
        room: r.room_name || null,
        world: r.world || null,
        clientVersion: r.client_version || null,
        startedAt: startCol ? toIso(r[startCol]) : null,
        lastSeenAt: seenCol ? toIso(r[seenCol]) : null
    }));
}

// Mix sessions: the table holding the X-Mix-UserSessionId rows and their keys.
// Found by shape (a *mix*session* table with a swid), and only an allowlist of
// harmless columns is read, so the session key never leaves the database.
export function listMixSessions(d: WebApiDeps): { available: boolean; rows: any[] } {
    let best: { name: string; cols: Set<string>; hasKey: boolean } | null = null;
    for (const name of allTableNames(d)) {
        if (!/mix/i.test(name) || !/session/i.test(name)) continue;
        const cols = tableColumns(d, name);
        if (!cols.has("swid")) continue;
        const hasKey = cols.has("symmetric_key") || cols.has("symmetricKey");
        if (!best || (hasKey && !best.hasKey)) best = { name, cols, hasKey };
    }
    if (!best) return { available: false, rows: [] };

    const { name, cols } = best;
    const idCol = pickCol(cols, ["session_id", "sessionId", "id"]);
    const startCol = pickCol(cols, ["created_at", "started_at"]);
    const seenCol = pickCol(cols, ["last_seen_at", "last_seen", "last_activity_at", "last_activity", "updated_at"]);
    const expiresCol = pickCol(cols, ["expires_at", "expiry"]);
    const keyCol = pickCol(cols, ["client_key"]);
    const presenceCol = pickCol(cols, ["presence"]);
    const select = ["swid", idCol, startCol, seenCol, expiresCol, keyCol, presenceCol]
        .filter((c): c is string => Boolean(c))
        .map((c) => `"${c}"`)
        .join(", ");
    const order = startCol ? `ORDER BY "${startCol}" DESC` : idCol ? `ORDER BY "${idCol}" DESC` : "";
    const rows = d.rawDb.prepare(`SELECT ${select} FROM "${name}" ${order} LIMIT ${SESSION_LIMIT}`).all() as any[];
    const now = Date.now();
    const appKeys = mixAppKeys(d);
    return {
        available: true,
        rows: rows.map((r) => {
            const expiresAt = expiresCol ? toIso(r[expiresCol]) : null;
            const expired = expiresAt !== null && Date.parse(expiresAt) <= now;
            const key = keyCol ? r[keyCol] : null;
            const app = !key ? "unknown" : appKeys.has(key) ? "mix" : "island";
            const lastSeenAt = seenCol ? toIso(r[seenCol]) : null;
            const idle = !lastSeenAt || now - Date.parse(lastSeenAt) > 5 * 60_000;
            return {
                platform: "mix" as const,
                app,
                swid: r.swid,
                ...whoIs(d, r.swid),
                state: expired ? "expired" : "open",
                sessionId: idCol ? String(r[idCol]) : null,
                presence: idle ? "offline" : presenceCol ? r[presenceCol] : null,
                startedAt: startCol ? toIso(r[startCol]) : null,
                lastSeenAt,
                expiresAt
            };
        })
    };
}

// =============================================================================
// Quest removal
// =============================================================================

// The quest rows' table, found by shape (a quest_id plus username/swid column).
let questTableCache: { table: string; ownerCol: "username" | "swid"; questCol: string } | null = null;
function questTable(d: WebApiDeps) {
    if (questTableCache) return questTableCache;
    let found: typeof questTableCache = null;
    for (const name of allTableNames(d)) {
        const cols = tableColumns(d, name);
        const questCol = pickCol(cols, ["quest_id", "questId"]);
        const ownerCol = cols.has("username") ? "username" : cols.has("swid") ? "swid" : null;
        if (!questCol || !ownerCol) continue;
        if (!found || (/quest/i.test(name) && !/quest/i.test(found.table))) {
            found = { table: name, ownerCol, questCol };
        }
    }
    return (questTableCache = found);
}

// =============================================================================
// Mutating operations
// =============================================================================

export type OpResult =
    | { ok: true; message: string }
    | { ok: false; status: number; error: string };

export interface PlayerTarget {
    swid: string;
    username: string;
}

/** Removes one tracked quest row from a player. */
export function removePlayerQuest(d: WebApiDeps, target: PlayerTarget, questIdRaw: unknown, actor: string): OpResult {
    try {
        const questId = String(questIdRaw ?? "").trim();
        if (!questId || questId.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(questId)) {
            return { ok: false, status: 400, error: "Invalid quest ID." };
        }
        const qt = questTable(d);
        if (!qt) return { ok: false, status: 500, error: "Couldn't find the quests table." };

        const owner = qt.ownerCol === "swid" ? target.swid : target.username;
        const result = d.rawDb
            .prepare(`DELETE FROM "${qt.table}" WHERE "${qt.ownerCol}" = ? AND "${qt.questCol}" = ?`)
            .run(owner, questId);
        if (!result.changes) return { ok: false, status: 404, error: "That player isn't tracking that quest." };

        console.log(`[ADMIN] ${d.logSafe(actor, 40)} removed quest ${d.logSafe(questId, 100)} from ${d.logSafe(target.username, 40)}`);
        return { ok: true, message: `Removed ${questId}.` };
    } catch (error) {
        console.error("[ADMIN] Remove quest error:", error);
        return { ok: false, status: 500, error: "Failed to remove quest." };
    }
}

/** Changes a player's game role, refusing self-changes and owner-managed roles. */
export function changePlayerRole(d: WebApiDeps, actorSwid: string | null, target: PlayerTarget, role: unknown, actor: string): OpResult {
    if (!d.isStaffRole(role)) return { ok: false, status: 400, error: "Choose Player, Moderator or Admin." };
    const r = role as "player" | "moderator" | "admin";
    if (target.swid === actorSwid) return { ok: false, status: 400, error: "You can't change your own role." };
    const source = roleSourceFor(d, target.username);
    if (source === "config") {
        return { ok: false, status: 409, error: "This account is an admin through STAFF_ADMINS on the server, so its role can't be changed here." };
    }
    if (source === "panel") {
        return { ok: false, status: 409, error: "This account's role is managed by the admin panel." };
    }
    try {
        if (!d.setPlayerRole(target.username, r)) return { ok: false, status: 404, error: "Player not found." };
    } catch (error) {
        if (String((error as Error)?.message ?? "").includes("role managed by admin panel")) {
            return { ok: false, status: 409, error: "This account's role is managed by the admin panel." };
        }
        console.error("[ADMIN] Role change error:", error);
        return { ok: false, status: 500, error: "Failed to change the role." };
    }
    void d.notifyRoleUpdate(target.username, r);
    console.log(`[ADMIN] ${d.logSafe(actor, 40)} set ${d.logSafe(target.username, 40)} to ${r}`);
    return { ok: true, message: `${target.username} is now ${ROLE_LABELS[r]}.` };
}

/** Replaces a player's saved data from an exported data file. */
export function importIntoPlayer(d: WebApiDeps, target: PlayerTarget, content: string, actor: string): OpResult {
    try {
        const fresh = d.getPlayerBySwid(target.swid) ?? target;
        if (d.getActiveSessionBySwid(fresh.swid)) {
            return { ok: false, status: 409, error: "This player is in game. Data can only be imported while they are offline." };
        }
        if (!content) return { ok: false, status: 400, error: "Choose a data file to import." };
        const summary = d.playerData.importPlayerData(fresh.username, content);
        d.avatarImages.clearAvatarImage(fresh.swid);
        console.log(`[ADMIN] ${d.logSafe(actor, 40)} imported data into ${d.logSafe(fresh.username, 40)}`);
        return {
            ok: true,
            message: `Imported data into ${fresh.username}: ${summary.equipment} clothing items, ${summary.quests} quests, ${summary.iglooLayouts} igloo layouts.`
        };
    } catch (error) {
        if (error instanceof d.playerData.PlayerDataError) {
            return { ok: false, status: 400, error: `Import failed, nothing was changed. ${error.message}` };
        }
        console.error("[ADMIN] Import error:", error);
        return { ok: false, status: 500, error: "Import failed, nothing was changed." };
    }
}

/** Deletes an account and its data, refusing self-deletion and live players. */
export function deletePlayer(d: WebApiDeps, actorSwid: string | null, target: PlayerTarget, actor: string): OpResult {
    try {
        const fresh = d.getPlayerBySwid(target.swid) ?? target;
        if (fresh.swid === actorSwid) {
            return { ok: false, status: 400, error: "You cannot delete your own active admin account." };
        }
        if (d.getActiveSessionBySwid(fresh.swid)) {
            return { ok: false, status: 409, error: "This player is in game. Accounts can only be deleted while they are offline." };
        }
        deletePlayerAccount(d, fresh.swid, fresh.username);
        console.log(`[ADMIN] ${d.logSafe(actor, 40)} deleted account ${d.logSafe(fresh.username, 40)} (${d.logSafe(fresh.swid, 60)})`);
        return { ok: true, message: `Deleted account ${fresh.username}.` };
    } catch (error) {
        console.error("[ADMIN] Delete player error:", error);
        return { ok: false, status: 500, error: "Failed to delete account." };
    }
}
