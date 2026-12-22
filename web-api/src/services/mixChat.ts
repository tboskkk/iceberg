// Mix chat threads and messages (docs/MIX_API.md section 7).
//
// - A thread's members are rows in mix_chat_members; a member who left has
//   left_at set and is no longer "current".
// - Message SequenceNumber is per thread (MAX(seq)+1, from 1), separate from
//   the per-user notification sequence.
// - Thread-level notifications go to every current member via notifyMany;
//   the caller's copy is also returned in the HTTP reply, and the SDK runs
//   it through its sequence queue, so it is a real stored notification.
import * as db from "../database.ts";
import { notifyMany, notify, type MixNotification } from "./mixNotify.ts";
import { pushChatMessage } from "./mixPush.ts";
import { mixUser } from "../routes/mix/common.ts";
import { MixError } from "./mixErrors.ts";
import { filterText } from "./moderation.ts";
import { parseJson, stringifyJson, isLong } from "../lib/bigJson.ts";
import { lobbyEnabled, lobbyNumber, lobbyTitle, lobbyWithSpace, checkLobbyPost } from "./mixLobby.ts";

const sql = db.db;

export type ThreadType = "ONE_ON_ONE" | "GROUP";

// FriendSelectorPanel.MAX_GROUP_CHAT: 20 people, counting yourself. The
// SDK maps MAX_MEMBER_COUNT_EXCEEDED to its own result type.
const MAX_THREAD_MEMBERS = 20;
type ThreadRow = { id: number; type: string; is_trusted: number; official_account_id: string | null };

// ---------------------------------------------------------------------------
// Lookups

/** The friendship's IsTrusted, or null when the two aren't friends. */
function friendshipTrust(a: string, b: string): boolean | null {
    const row = sql.query("SELECT is_trusted FROM mix_friendships WHERE swid = ? AND friend_user_id = ?").get(a, b) as { is_trusted: number } | null;
    return row ? row.is_trusted === 1 : null;
}

export function currentMembers(threadId: number): string[] {
    return (sql.query("SELECT swid FROM mix_chat_members WHERE thread_id = ? AND left_at IS NULL ORDER BY rowid").all(threadId) as { swid: string }[])
        .map((r) => r.swid);
}

/** Everyone who shares a current chat thread with swid. */
export function chatPartners(swid: string): string[] {
    return (sql.query(`SELECT DISTINCT o.swid FROM mix_chat_members m
        JOIN mix_chat_members o ON o.thread_id = m.thread_id AND o.left_at IS NULL
        WHERE m.swid = ? AND m.left_at IS NULL AND o.swid != m.swid`).all(swid) as { swid: string }[]).map((r) => r.swid);
}

export function latestSeq(threadId: number): number {
    return (sql.query("SELECT COALESCE(MAX(seq), 0) AS n FROM mix_chat_messages WHERE thread_id = ?").get(threadId) as { n: number }).n;
}

/** The ChatThread wire shape (MixDomain/ChatThread.cs). */
export function threadDto(threadId: number) {
    const t = sql.query("SELECT id, type, is_trusted, official_account_id FROM mix_chat_threads WHERE id = ?").get(threadId) as ThreadRow | null;
    if (!t) throw new MixError("NOT_FOUND", 404);
    return {
        ChatThreadId: t.id,
        ChatThreadType: t.type,
        IsTrusted: t.is_trusted === 1,
        Members: currentMembers(t.id).map((swid) => mixUser(swid, db.getPlayerBySwid(swid))),
        OfficialAccountId: t.official_account_id ?? null,
    };
}

/** True when every pair of these users are trusted friends. */
function allPairsTrusted(members: string[]): boolean {
    for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
            if (friendshipTrust(members[i]!, members[j]!) !== true) return false;
        }
    }
    return true;
}

function existingOneOnOne(a: string, b: string): number | null {
    const row = sql.query(`SELECT t.id FROM mix_chat_threads t
        JOIN mix_chat_members ma ON ma.thread_id = t.id AND ma.swid = ? AND ma.left_at IS NULL
        JOIN mix_chat_members mb ON mb.thread_id = t.id AND mb.swid = ? AND mb.left_at IS NULL
        WHERE t.type = 'ONE_ON_ONE' ORDER BY t.id LIMIT 1`).get(a, b) as { id: number } | null;
    return row?.id ?? null;
}

// ---------------------------------------------------------------------------
// PUT /chatThread

/**
 * Creates a ONE_ON_ONE or GROUP thread. Members are deduplicated and the
 * creator is always one. Every other member must be the creator's friend
 * (FORBIDDEN_NOT_FRIENDS), and a thread holds at most 20 people
 * (MAX_MEMBER_COUNT_EXCEEDED).
 * A 1:1 that already exists is returned again, to the creator only.
 * IsTrusted mirrors friendship trust: for a group, every pair of members
 * must be trusted friends.
 */
export function createThread(creator: string, type: string, memberIds: unknown): MixNotification {
    if (type !== "ONE_ON_ONE" && type !== "GROUP") throw new MixError("INVALID_REQUEST");
    if (!Array.isArray(memberIds) || !memberIds.every((m) => typeof m === "string")) throw new MixError("INVALID_REQUEST");
    const others = [...new Set(memberIds as string[])].filter((m) => m !== creator);
    if (others.length === 0 || (type === "ONE_ON_ONE" && others.length !== 1)) throw new MixError("INVALID_REQUEST");
    if (others.length + 1 > MAX_THREAD_MEMBERS) throw new MixError("MAX_MEMBER_COUNT_EXCEEDED");
    // FORBIDDEN_NOT_FRIENDS is the SDK's string (ChatThreadMemberAdder).
    for (const m of others) if (friendshipTrust(creator, m) === null) throw new MixError("FORBIDDEN_NOT_FRIENDS");

    return db.inTransaction(() => {
        if (type === "ONE_ON_ONE") {
            const existing = existingOneOnOne(creator, others[0]!);
            if (existing !== null) {
                return notify(creator, "AddChatThread", { ChatThread: threadDto(existing), WelcomingUserId: creator });
            }
        }
        const members = [creator, ...others];
        const trusted = allPairsTrusted(members);
        const threadId = Number(sql.query("INSERT INTO mix_chat_threads (type, is_trusted, created_by) VALUES (?, ?, ?)")
            .run(type, trusted ? 1 : 0, creator).lastInsertRowid);
        const add = sql.query("INSERT INTO mix_chat_members (thread_id, swid) VALUES (?, ?)");
        for (const m of members) add.run(threadId, m);
        const thread = threadDto(threadId);
        const sent = notifyMany(members, "AddChatThread", () => ({ ChatThread: thread, WelcomingUserId: creator }));
        return sent.get(creator)!;
    });
}

// ---------------------------------------------------------------------------
// /state

/**
 * The chat fields of GetStateResponse. The two sequence lists are flat
 * [threadId, seq, threadId, seq, ...] pairs (SequenceNumberUtils), and
 * unread counts list only threads with something unread.
 */
export function stateFor(swid: string, gameStateSince?: unknown) {
    const rows = sql.query(`SELECT thread_id, last_seen_seq, history_cleared_seq FROM mix_chat_members
        WHERE swid = ? AND left_at IS NULL ORDER BY thread_id`).all(swid) as { thread_id: number; last_seen_seq: number; history_cleared_seq: number }[];
    const ChatThreads = [];
    const ChatThreadUnreadMessageCount = [];
    const ChatThreadLatestMessageSequenceNumbers: number[] = [];
    const ChatThreadLastSeenMessageSequenceNumbers: number[] = [];
    for (const r of rows) {
        if (!lobbyEnabled && lobbyNumber(r.thread_id) !== null) continue;
        const latest = latestSeq(r.thread_id);
        ChatThreads.push(threadDto(r.thread_id));
        ChatThreadLatestMessageSequenceNumbers.push(r.thread_id, latest);
        ChatThreadLastSeenMessageSequenceNumbers.push(r.thread_id, r.last_seen_seq);
        const unread = latest - Math.max(r.last_seen_seq, r.history_cleared_seq);
        if (unread > 0) ChatThreadUnreadMessageCount.push({ ChatThreadId: r.thread_id, UnreadMessageCount: unread });
    }
    const ChatThreadNicknames = (sql.query(`SELECT n.thread_id, n.nickname FROM mix_chat_nicknames n
        JOIN mix_chat_members m ON m.thread_id = n.thread_id AND m.swid = n.swid AND m.left_at IS NULL
        WHERE n.swid = ?`).all(swid) as { thread_id: number; nickname: string }[])
        .map((n) => ({ ChatThreadId: n.thread_id, Nickname: n.nickname }));
    return {
        ChatThreads,
        ChatThreadNicknames,
        ChatThreadUnreadMessageCount,
        ChatThreadLatestMessageSequenceNumbers,
        ChatThreadLastSeenMessageSequenceNumbers,
        GameStateChatMessages: gameStatesChangedSince(swid, gameStateSince),
    };
}

// ---------------------------------------------------------------------------
// Messages

export type MessageType = "TEXT" | "STICKER" | "GAG" | "GAME_STATE";
const NOTIFICATION_TYPE: Record<string, string> = {
    TEXT: "AddChatThreadTextMessage",
    STICKER: "AddChatThreadStickerMessage",
    GAG: "AddChatThreadGagMessage",
    GAME_STATE: "AddChatThreadGameStateMessage",
    GAME_EVENT: "AddChatThreadGameEventMessage",
    MEMBER_LIST_CHANGED: "AddChatThreadMemberListChangedMessage",
};
const MAX_TEXT_UNITS = 1000;
const MAX_GAME_PAYLOAD = 64 * 1024; // Payload: a JSON string, e.g. runner ghost data

// Messages are kept and copied into every member's notifications, so each
// sender gets MIX_CHAT_MESSAGES_PER_MIN (default 30, 0 = off) a minute.
// HTTP 429 is THROTTLED to the SDK.
const messageLimit = Number(process.env.MIX_CHAT_MESSAGES_PER_MIN ?? 30);
const sentThisMinute = new Map<string, { count: number; resetAt: number }>();
function checkMessageRate(sender: string): void {
    if (!(messageLimit > 0)) return;
    const now = Date.now();
    let e = sentThisMinute.get(sender);
    if (!e || e.resetAt <= now) {
        if (sentThisMinute.size >= 50_000) for (const [k, v] of sentThisMinute) if (v.resetAt <= now) sentThisMinute.delete(k);
        e = { count: 0, resetAt: now + 60_000 };
        sentThisMinute.set(sender, e);
    }
    if (++e.count > messageLimit) throw new MixError("THROTTLED", 429);
}

type MessageRow = {
    id: number; thread_id: number; seq: number; sender_swid: string; client_message_id: number;
    type: string; payload: string; created_at: string;
    /** client_message_id as text: SQLite keeps 64 bits exactly, a JS number doesn't. */
    cid_text: string;
};
// Every message read selects this, so the 64-bit client id survives.
const MSG = "SELECT *, CAST(client_message_id AS TEXT) AS cid_text FROM mix_chat_messages";

/** A stored C# long back as a number when it fits exactly, else a BigInt. */
function toLong(text: string): number | bigint {
    const big = BigInt(text);
    return Number.isSafeInteger(Number(big)) ? Number(big) : big;
}

/**
 * A mix_chat_messages row in its wire shape (MixDomain/*ChatMessage.cs).
 * payload holds the type's own fields: TEXT {Text, IsModerated},
 * STICKER {ContentId}, GAG {ContentId, TargetUserId}, GAME_STATE {GameName,
 * State}, GAME_EVENT {GameStateMessageId, GameName, Payload}. created_at is an
 * ISO-8601 string with milliseconds, so Created round-trips exactly.
 */
export function toMessageDto(row: MessageRow) {
    return {
        Created: Date.parse(row.created_at),
        ChatMessageId: row.id,
        // System messages have no client id (they're stored with a made-up
        // one only to keep (sender, client_message_id) unique). Client ids are
        // random 64-bit longs, negative ones included, and must round-trip.
        ClientChatMessageId: row.type === "MEMBER_LIST_CHANGED" ? 0 : toLong(row.cid_text),
        ChatThreadId: row.thread_id,
        SenderUserId: row.sender_swid,
        SequenceNumber: row.seq,
        MessageType: row.type,
        ...JSON.parse(row.payload),
    };
}

function isMember(threadId: number, swid: string): boolean {
    return !!sql.query("SELECT 1 FROM mix_chat_members WHERE thread_id = ? AND swid = ? AND left_at IS NULL").get(threadId, swid);
}

/**
 * Throws unless sender may post in the thread. In a 1:1 the two must still
 * be friends: unfriending someone has to stop their messages, not just the
 * thread's trust.
 */
function checkMaySend(sender: string, tid: number): void {
    if (!isMember(tid, sender)) throw new MixError("NOT_FOUND");
    const kind = (sql.query("SELECT type FROM mix_chat_threads WHERE id = ?").get(tid) as { type: string }).type;
    if (kind === "ONE_ON_ONE") {
        const other = currentMembers(tid).find((m) => m !== sender);
        if (!other || friendshipTrust(sender, other) === null) throw new MixError("FORBIDDEN_NOT_FRIENDS");
    }
    if (lobbyNumber(tid) !== null) checkLobbyPost(sender);
}

/**
 * Sends a TEXT, STICKER, GAG or GAME_STATE message. A retry with the same
 * (sender, ClientChatMessageId) gets back the sender's original
 * notification and writes nothing. Everyone in the thread, sender
 * included, gets AddChatThread<Type>Message at their own next sequence;
 * the message's SequenceNumber is the thread's next seq.
 */
export function addMessage(sender: string, threadId: unknown, clientMessageId: unknown, type: MessageType, fields: any): MixNotification {
    checkMessageRate(sender);
    if (!isLong(clientMessageId) || !Number.isSafeInteger(threadId)) throw new MixError("INVALID_REQUEST");
    const tid = threadId as number;
    const cid = clientMessageId;
    return db.inTransaction(() => {
        // 1. Retry: the original notification, unchanged.
        const prior = sql.query(`${MSG} WHERE sender_swid = ? AND client_message_id = ?`).get(sender, cid) as MessageRow | null;
        if (prior) {
            const stored = sql.query(`SELECT data FROM mix_pending_notifications
                WHERE swid = ? AND type = ? AND json_extract(data, '$.Message.ChatMessageId') = ?
                ORDER BY sequence LIMIT 1`).get(sender, NOTIFICATION_TYPE[prior.type as MessageType] ?? "", prior.id) as { data: string } | null;
            if (stored) return parseJson(stored.data);
            // The pending row was cleaned up (older than an hour). Rebuild it
            // without writing; its SequenceNumber is already applied, so the
            // client's queue ignores it.
            return { Created: Date.parse(prior.created_at), NotificationId: prior.id, SequenceNumber: db.getMixNotificationSequence(sender), Message: toMessageDto(prior) };
        }

        // 2. Membership.
        checkMaySend(sender, tid);

        // 3-4. Type fields.
        let payload: object;
        if (type === "TEXT") {
            const text = fields?.Text;
            if (typeof text !== "string" || text.length < 1 || text.length > MAX_TEXT_UNITS) throw new MixError("INVALID_REQUEST");
            const f = filterText(text);
            if (f.blocked) throw new MixError("MODERATION_BLOCKED");
            payload = { Text: f.text, IsModerated: f.moderated };
        } else if (type === "GAME_STATE") {
            const { GameName, Payload } = fields ?? {};
            if (typeof GameName !== "string" || GameName.length === 0 || GameName.length > 64) throw new MixError("INVALID_REQUEST");
            if (typeof Payload !== "string" || Payload.length === 0 || Payload.length > MAX_GAME_PAYLOAD) throw new MixError("INVALID_REQUEST");
            payload = { GameName, State: moderateGameText(Payload) };
        } else {
            const contentId = fields?.ContentId;
            if (typeof contentId !== "string" || contentId.length === 0 || contentId.length > 256) throw new MixError("INVALID_REQUEST");
            if (type === "GAG") {
                const target = fields?.TargetUserId;
                if (typeof target !== "string" || !isMember(tid, target)) throw new MixError("INVALID_REQUEST");
                payload = { ContentId: contentId, TargetUserId: target };
            } else {
                payload = { ContentId: contentId };
            }
        }

        // 5. Store and fan out.
        return storeMessage(sender, tid, cid, type, payload, currentMembers(tid)).get(sender)!;
    });
}

/**
 * Inserts a message at the thread's next seq and sends its notification to
 * `recipients`, each at their own next notification sequence. Call inside
 * inTransaction.
 */
function storeMessage(sender: string, tid: number, cid: number | bigint, type: string, payload: object, recipients: string[]): Map<string, MixNotification> {
    const seq = latestSeq(tid) + 1;
    const id = Number(sql.query(`INSERT INTO mix_chat_messages (thread_id, seq, sender_swid, client_message_id, type, payload, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tid, seq, sender, cid, type, JSON.stringify(payload), new Date().toISOString()).lastInsertRowid);
    const message = toMessageDto(sql.query(`${MSG} WHERE id = ?`).get(id) as MessageRow);
    pushChatMessage(message, recipients);
    return notifyMany(recipients, NOTIFICATION_TYPE[type]!, () => ({ Message: message }));
}

// ---------------------------------------------------------------------------
// Chat games (ChatMessageSender.UpdateGameStateMessage, GameManager)
//
// A game posted in a chat is a GAME_STATE message whose State is the JSON
// object {"GameData": "<the game's data, itself JSON>"}, and that data has
// a Responses list with one entry per player (MixGameData). A player who
// plays it sends their own response the same way, {"GameData": "<response
// JSON>"}. Disney's servers ran a processor per game (the GameName:
// "runner", "secretword", ...) to fold it in; what each did is not
// recoverable, so every game gets the rule the app's own reads imply: the
// response replaces that player's earlier one (MixGameData.GetMyResponse
// takes a player's first), else it is added at the end.

const MAX_GAME_STATE = 1024 * 1024; // a state holds every member's response
const GAME_STATE_UPDATED = "UpdateChatThreadGameStateMessage";

/**
 * Game data is shown to the other players (a Secret Word hint, a meme
 * caption, a quiz result), so its text goes through the chat filter like a
 * text message: a blocked word refuses the request (MODERATION_BLOCKED) and
 * masked words are starred out. Every string in the JSON is checked,
 * including JSON carried inside a string (GameData). Text that isn't JSON
 * is checked whole. Returns the text unchanged when nothing was masked.
 */
function moderateGameText(text: string, depth = 0): string {
    let root: unknown;
    try { root = parseJson(text); } catch { root = undefined; }
    if (root === null || typeof root !== "object") {
        const f = filterText(text);
        if (f.blocked) throw new MixError("MODERATION_BLOCKED");
        return f.text;
    }
    let changed = false;
    const clean = (s: string): string => {
        // JSON inside a string (never deeper than the app nests it).
        const out = depth < 2 && /^\s*[[{]/.test(s) ? moderateGameText(s, depth + 1) : (() => {
            const f = filterText(s);
            if (f.blocked) throw new MixError("MODERATION_BLOCKED");
            return f.text;
        })();
        if (out !== s) changed = true;
        return out;
    };
    // A loop, not recursion: the nesting depth is the sender's choice.
    const todo: any[] = [root];
    while (todo.length) {
        const node = todo.pop();
        for (const key of Object.keys(node)) {
            const v = node[key];
            if (typeof v === "string") node[key] = clean(v);
            else if (v !== null && typeof v === "object") todo.push(v);
        }
    }
    return changed ? stringifyJson(root) : text;
}

/** A JSON object in a string, or null. */
function jsonObject(text: unknown): Record<string, any> | null {
    if (typeof text !== "string") return null;
    try {
        const v = parseJson(text);
        return v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch {
        return null;
    }
}

/**
 * POST /chatThread/gameStateMessage: a player's answer to a game in the
 * thread. The game message keeps its id and sequence and gets the new
 * State; the answer itself becomes a GAME_EVENT message at the thread's
 * next sequence. Everyone in the thread gets AddChatThreadGameEventMessage
 * and then UpdateChatThreadGameStateMessage (the order the SDK queues the
 * sender's own pair in). A retry with the same (sender,
 * ClientChatMessageId) gets the original pair back and writes nothing.
 */
export function updateGameState(sender: string, threadId: unknown, clientMessageId: unknown, gameStateMessageId: unknown, payload: unknown) {
    checkMessageRate(sender);
    if (!isLong(clientMessageId) || !Number.isSafeInteger(threadId) || !Number.isSafeInteger(gameStateMessageId)) throw new MixError("INVALID_REQUEST");
    const tid = threadId as number;
    const cid = clientMessageId;
    return db.inTransaction(() => {
        // 1. Retry.
        const prior = sql.query(`${MSG} WHERE sender_swid = ? AND client_message_id = ?`).get(sender, cid) as MessageRow | null;
        if (prior) {
            if (prior.type !== "GAME_EVENT") throw new MixError("INVALID_REQUEST");
            const event = sql.query(`SELECT data, sequence FROM mix_pending_notifications
                WHERE swid = ? AND type = ? AND json_extract(data, '$.Message.ChatMessageId') = ?
                ORDER BY sequence LIMIT 1`).get(sender, NOTIFICATION_TYPE.GAME_EVENT!, prior.id) as { data: string; sequence: number } | null;
            // The update is the sender's very next notification.
            const update = event && sql.query("SELECT data FROM mix_pending_notifications WHERE swid = ? AND type = ? AND sequence = ?")
                .get(sender, GAME_STATE_UPDATED, event.sequence + 1) as { data: string } | null;
            if (event && update) return { UpdateGameStateNotification: parseJson(update.data), GameEventNotifications: [parseJson(event.data)] };
            // The pending rows were cleaned up (older than an hour). Rebuild
            // them without writing; their SequenceNumber is already applied,
            // so the client's queue ignores them.
            // The state returned is today's, so the sender must still be
            // allowed to read it: a current member who can see the game.
            if (!isMember(prior.thread_id, sender)) throw new MixError("NOT_FOUND");
            const game = sql.query(`${MSG} WHERE id = ? AND thread_id = ? AND type = 'GAME_STATE' AND seq > ?`)
                .get(JSON.parse(prior.payload).GameStateMessageId, prior.thread_id, visibility(sender, prior.thread_id).floor) as MessageRow | null;
            if (!game) throw new MixError("NOT_FOUND");
            const seen = { Created: Date.parse(prior.created_at), NotificationId: prior.id, SequenceNumber: db.getMixNotificationSequence(sender) };
            return { UpdateGameStateNotification: { ...seen, Result: "OK", Message: toMessageDto(game) }, GameEventNotifications: [{ ...seen, Message: toMessageDto(prior) }] };
        }

        // 2. Membership, and a game the sender can see in this thread.
        checkMaySend(sender, tid);
        const floor = visibility(sender, tid).floor;
        const game = sql.query(`${MSG} WHERE id = ? AND thread_id = ? AND type = 'GAME_STATE' AND seq > ?`).get(gameStateMessageId as number, tid, floor) as MessageRow | null;
        if (!game) throw new MixError("NOT_FOUND");

        // 3. The answer: the sender's own response.
        if (typeof payload !== "string" || payload.length === 0 || payload.length > MAX_GAME_PAYLOAD) throw new MixError("INVALID_REQUEST");
        const sent = moderateGameText(payload);
        const response = jsonObject(jsonObject(sent)?.GameData);
        if (!response || response.PlayerSwid !== sender) throw new MixError("INVALID_REQUEST");

        // 4. Fold it into the game's data.
        const stored = JSON.parse(game.payload) as { GameName: string; State: string };
        const state = jsonObject(stored.State);
        const data = jsonObject(state?.GameData);
        if (!state || !data) throw new MixError("INVALID_REQUEST"); // not a game the app posted
        const responses: any[] = Array.isArray(data.Responses) ? data.Responses : [];
        const mine = responses.findIndex((r) => r?.PlayerSwid === sender);
        if (mine >= 0) responses[mine] = response; else responses.push(response);
        data.Responses = responses;
        state.GameData = stringifyJson(data);
        const newState = stringifyJson(state);
        if (newState.length > MAX_GAME_STATE) throw new MixError("INVALID_REQUEST");
        sql.query("UPDATE mix_chat_messages SET payload = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify({ GameName: stored.GameName, State: newState }), new Date().toISOString(), game.id);

        // 5. The event message, then the update, to everyone.
        const members = currentMembers(tid);
        const events = storeMessage(sender, tid, cid, "GAME_EVENT", { GameStateMessageId: game.id, GameName: stored.GameName, Payload: sent }, members);
        const message = toMessageDto(sql.query(`${MSG} WHERE id = ?`).get(game.id) as MessageRow);
        const updates = notifyMany(members, GAME_STATE_UPDATED, () => ({ Result: "OK", Message: message }));
        return { UpdateGameStateNotification: updates.get(sender)!, GameEventNotifications: [events.get(sender)!] };
    });
}

/**
 * /state's GameStateChatMessages: games in the caller's threads whose state
 * changed after `since` (GetStateRequest.GameStateSince, epoch ms; the time
 * of the client's last notification). The client swaps the new State into
 * the message it already has, so a game answered while it was away is
 * current after a resync. Without a time there is nothing to catch up on.
 */
function gameStatesChangedSince(swid: string, since: unknown): object[] {
    const ms = typeof since === "bigint" ? Number(since) : since;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms > 8.64e15 || ms < -8.64e15) return [];
    return (sql.query(`SELECT g.*, CAST(g.client_message_id AS TEXT) AS cid_text FROM mix_chat_messages g
        JOIN mix_chat_members m ON m.thread_id = g.thread_id AND m.swid = ? AND m.left_at IS NULL
        WHERE g.type = 'GAME_STATE' AND g.updated_at > ? AND g.seq > MAX(m.joined_seq, m.history_cleared_seq)
        ORDER BY g.updated_at LIMIT ?`).all(swid, new Date(ms).toISOString(), MAX_READ) as MessageRow[]).map(toMessageDto);
}

/** A MEMBER_LIST_CHANGED system message (MemberListChangedChatMessage). */
function storeMemberListChanged(actor: string, tid: number, memberIds: string[], isAdded: boolean, recipients: string[]) {
    const cid = -((sql.query("SELECT COALESCE(MAX(id), 0) + 1 AS n FROM mix_chat_messages").get() as { n: number }).n);
    return storeMessage(actor, tid, cid, "MEMBER_LIST_CHANGED", { MemberUserIds: memberIds, IsAdded: isAdded }, recipients);
}

// ---------------------------------------------------------------------------
// Membership (group threads only; ChatThreadMemberAdder / GroupChatThread)

function groupThread(threadId: unknown): ThreadRow & { created_by: string } {
    if (!Number.isSafeInteger(threadId)) throw new MixError("INVALID_REQUEST");
    const t = sql.query("SELECT id, type, is_trusted, official_account_id, created_by FROM mix_chat_threads WHERE id = ?").get(threadId as number) as (ThreadRow & { created_by: string }) | null;
    if (!t) throw new MixError("NOT_FOUND");
    if (t.type !== "GROUP") throw new MixError("INVALID_REQUEST");
    return t;
}

/**
 * Adds friends of the actor to a group. New members start at the current
 * seq (they don't see older messages) and get AddChatThread first. Then
 * everyone gets AddChatThreadMembership {Members: the added users} and a
 * MEMBER_LIST_CHANGED message. If an added user isn't trusted with every
 * member, a trusted group becomes untrusted, and the existing members get
 * UpdateChatThreadTrustStatus last, so the actor's two reply notifications
 * stay consecutive.
 */
export function addMembers(actor: string, threadId: unknown, userIds: unknown) {
    const t = groupThread(threadId);
    // Only ensureLobbyMember fills a lobby. Someone who left one stays out.
    if (lobbyNumber(t.id) !== null) throw new MixError("INVALID_REQUEST");
    if (!Array.isArray(userIds) || userIds.length === 0 || !userIds.every((u) => typeof u === "string")) throw new MixError("INVALID_REQUEST");
    return db.inTransaction(() => {
        const existing = currentMembers(t.id);
        if (!existing.includes(actor)) throw new MixError("USER_NOT_THREAD_MEMBER");
        const added = [...new Set(userIds as string[])];
        if (added.some((u) => existing.includes(u))) throw new MixError("USER_ALREADY_THREAD_MEMBER");
        if (existing.length + added.length > MAX_THREAD_MEMBERS) throw new MixError("MAX_MEMBER_COUNT_EXCEEDED");
        if (added.some((u) => friendshipTrust(actor, u) === null)) throw new MixError("FORBIDDEN_NOT_FRIENDS");

        const latest = latestSeq(t.id);
        const join = sql.query(`INSERT INTO mix_chat_members (thread_id, swid, joined_seq, last_seen_seq, history_cleared_seq)
            VALUES (?1, ?2, ?3, ?3, ?3)
            ON CONFLICT(thread_id, swid) DO UPDATE SET left_at = NULL, joined_seq = ?3, last_seen_seq = ?3, history_cleared_seq = ?3`);
        for (const u of added) join.run(t.id, u, latest);

        const everyone = currentMembers(t.id);
        const lostTrust = t.is_trusted === 1 && !allPairsTrusted(everyone);
        if (lostTrust) sql.query("UPDATE mix_chat_threads SET is_trusted = 0 WHERE id = ?").run(t.id);

        const thread = threadDto(t.id);
        notifyMany(added, "AddChatThread", () => ({ ChatThread: thread, WelcomingUserId: actor }));
        const addedUsers = added.map((u) => mixUser(u, db.getPlayerBySwid(u)));
        const membership = notifyMany(everyone, "AddChatThreadMembership", () => ({ ChatThreadId: t.id, Members: addedUsers, WelcomingUserId: actor }));
        const message = storeMemberListChanged(actor, t.id, added, true, everyone);
        if (lostTrust) notifyMany(existing, "UpdateChatThreadTrustStatus", () => ({ ChatThreadId: t.id, IsTrusted: false }));
        return { MembershipNotification: membership.get(actor)!, ChatMessageNotification: message.get(actor)! };
    });
}

/**
 * Removes a member from a group. Anyone may leave; removing someone else
 * takes the thread's creator. The removed user and the remaining members
 * get RemoveChatThreadMembership and the MEMBER_LIST_CHANGED message, then
 * the removed user's membership ends (left_at).
 */
export function removeMember(actor: string, threadId: unknown, userId: unknown) {
    const t = groupThread(threadId);
    if (typeof userId !== "string") throw new MixError("INVALID_REQUEST");
    return db.inTransaction(() => {
        const members = currentMembers(t.id);
        if (!members.includes(actor) || !members.includes(userId)) throw new MixError("USER_NOT_THREAD_MEMBER");
        if (userId !== actor && actor !== t.created_by) throw new MixError("USER_NOT_THREAD_MEMBER");
        const membership = notifyMany(members, "RemoveChatThreadMembership", () => ({ ChatThreadId: t.id, MemberUserId: userId }));
        const message = storeMemberListChanged(actor, t.id, [userId], false, members);
        sql.query("UPDATE mix_chat_members SET left_at = ? WHERE thread_id = ? AND swid = ?").run(new Date().toISOString(), t.id, userId);
        return { MembershipNotification: membership.get(actor)!, ChatMessageNotification: message.get(actor)! };
    });
}

/**
 * Puts a Mix app user in a lobby (services/mixLobby.ts) the first time they
 * get /state. Anyone who was ever in one is left alone, so leaving sticks.
 * They start at the current seq, with the lobby's name as their own nickname
 * for it (which they may change), and the members already there get
 * AddChatThreadMembership.
 *
 * Their MEMBER_LIST_CHANGED message ("... joined") is what makes the lobby
 * appear: the app's chat list leaves out threads with no messages
 * (ConversationController.LoadCurrentMessages). A member without one gets it
 * on their next /state.
 */
export function ensureLobbyMember(swid: string): void {
    if (!lobbyEnabled) return;
    db.inTransaction(() => {
        const own = sql.query(`SELECT m.thread_id, m.left_at FROM mix_chat_members m
            JOIN mix_lobbies l ON l.thread_id = m.thread_id WHERE m.swid = ?`).get(swid) as { thread_id: number; left_at: string | null } | null;
        if (own) {
            if (own.left_at === null) announceLobbyMember(swid, own.thread_id);
            return;
        }
        const player = db.getPlayerBySwid(swid);
        if (!player) return;
        const { threadId, number } = lobbyWithSpace();
        const existing = currentMembers(threadId);
        sql.query(`INSERT INTO mix_chat_members (thread_id, swid, joined_seq, last_seen_seq, history_cleared_seq)
            VALUES (?1, ?2, ?3, ?3, ?3)`).run(threadId, swid, latestSeq(threadId));
        sql.query("INSERT OR IGNORE INTO mix_chat_nicknames (swid, thread_id, nickname) VALUES (?, ?, ?)").run(swid, threadId, lobbyTitle(number));
        // The caller's /state reply carries the thread; these two are for
        // another device of theirs that is already running.
        notify(swid, "AddChatThread", { ChatThread: threadDto(threadId), WelcomingUserId: swid });
        notify(swid, "AddChatThreadNickname", { ChatThreadNickname: { ChatThreadId: threadId, Nickname: lobbyTitle(number) } });
        const Members = [mixUser(swid, player)];
        notifyMany(existing, "AddChatThreadMembership", () => ({ ChatThreadId: threadId, Members, WelcomingUserId: swid }));
        announceLobbyMember(swid, threadId);
    });
}

/** Posts a lobby member's "joined" message, once. Call inside inTransaction. */
function announceLobbyMember(swid: string, threadId: number): void {
    if (sql.query("SELECT 1 FROM mix_chat_messages WHERE sender_swid = ? AND thread_id = ? AND type = 'MEMBER_LIST_CHANGED'").get(swid, threadId)) return;
    storeMemberListChanged(swid, threadId, [swid], true, currentMembers(threadId));
    // Their own join isn't unread, unless something before it still is.
    const seq = latestSeq(threadId);
    sql.query("UPDATE mix_chat_members SET last_seen_seq = ? WHERE thread_id = ? AND swid = ? AND last_seen_seq = ?").run(seq, threadId, swid, seq - 1);
}

// ---------------------------------------------------------------------------
// Reading history (ChatMessageRetriever, docs/MIX_API.md section 7)
//
// A reader sees messages with seq > max(joined_seq, history_cleared_seq).
// After leaving, they keep seeing what was sent up to their left_at (which
// includes the system message announcing the departure). Someone who was
// never a member gets NOT_FOUND.

const HISTORY_LISTS: Record<string, string> = {
    TEXT: "Text", STICKER: "Sticker", GAG: "Gag", VIDEO: "Video", PHOTO: "Photo",
    GAME_STATE: "GameState", GAME_EVENT: "GameEvent", MEMBER_LIST_CHANGED: "MemberListChanged",
};
const MAX_READ = 500;

type Visibility = { floor: number; leftAt: string | null };

function visibility(swid: string, threadId: unknown): Visibility {
    if (!Number.isSafeInteger(threadId)) throw new MixError("INVALID_REQUEST");
    const m = sql.query("SELECT joined_seq, history_cleared_seq, left_at FROM mix_chat_members WHERE thread_id = ? AND swid = ?")
        .get(threadId as number, swid) as { joined_seq: number; history_cleared_seq: number; left_at: string | null } | null;
    if (!m) throw new MixError("NOT_FOUND");
    return { floor: Math.max(m.joined_seq, m.history_cleared_seq), leftAt: m.left_at };
}

/** The visible-message condition for one thread, as SQL plus its parameters. */
function visibleWhere(threadId: number, v: Visibility): [string, any[]] {
    return v.leftAt
        ? ["thread_id = ? AND seq > ? AND created_at <= ?", [threadId, v.floor, v.leftAt]]
        : ["thread_id = ? AND seq > ?", [threadId, v.floor]];
}

/** Messages grouped as GetChatThreadMessagesResponse: every list present. */
export function groupMessages(rows: MessageRow[]) {
    const out: Record<string, object[]> = Object.fromEntries(Object.values(HISTORY_LISTS).map((k) => [k, []]));
    for (const r of rows) out[HISTORY_LISTS[r.type] ?? "Text"]!.push(toMessageDto(r));
    return out;
}

/**
 * POST /chatThread: newest first, 50 per page. Cursor is the lowest seq
 * returned (as a string); the next page continues below it, and a null
 * Cursor means there's nothing older. (This SDK version never calls it.)
 */
export function readPage(swid: string, threadId: unknown, cursor: unknown, maxCount: unknown, excluded: unknown) {
    const v = visibility(swid, threadId);
    const [where, params] = visibleWhere(threadId as number, v);
    const below = typeof cursor === "string" && /^\d+$/.test(cursor) ? Number(cursor) : Number.MAX_SAFE_INTEGER;
    const size = Number.isSafeInteger(maxCount) && (maxCount as number) > 0 ? Math.min(maxCount as number, 50) : 50;
    const skip = new Set(Array.isArray(excluded) ? excluded.filter((x) => Number.isSafeInteger(x)) : []);
    const rows = (sql.query(`${MSG} WHERE ${where} AND seq < ? ORDER BY seq DESC LIMIT ?`)
        .all(...params, below, size + 1) as MessageRow[]);
    const page = rows.slice(0, size);
    const more = rows.length > size;
    return {
        Cursor: more && page.length ? String(page[page.length - 1]!.seq) : null,
        ...groupMessages(page.filter((r) => !skip.has(r.id))),
    };
}

/** POST /chatThread/messages/bySequenceRange: inclusive [start, end] pairs. */
export function readRanges(swid: string, threadId: unknown, ranges: unknown) {
    const v = visibility(swid, threadId);
    if (!Array.isArray(ranges) || ranges.length % 2 === 1 || !ranges.every((x) => Number.isSafeInteger(x))) throw new MixError("INVALID_REQUEST");
    const [where, params] = visibleWhere(threadId as number, v);
    const rows: MessageRow[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < ranges.length && rows.length < MAX_READ; i += 2) {
        for (const r of sql.query(`${MSG} WHERE ${where} AND seq BETWEEN ? AND ? ORDER BY seq LIMIT ?`)
            .all(...params, ranges[i], ranges[i + 1], MAX_READ - rows.length) as MessageRow[]) {
            if (!seen.has(r.id)) { seen.add(r.id); rows.push(r); }
        }
    }
    return { Cursor: null, ...groupMessages(rows) };
}

/**
 * POST /chatThread/messages/recent: LowerBoundSequenceNumbers is flat
 * [threadId, lowerSeq, ...] pairs (inclusive); returns the newest
 * MaxMessagesPerChatThread (default 20) at or above each bound. Threads
 * the caller can't read are skipped.
 */
export function readRecentPerThread(swid: string, lowerBounds: unknown, maxPerThread: unknown) {
    if (!Array.isArray(lowerBounds) || lowerBounds.length % 2 === 1 || !lowerBounds.every((x) => Number.isSafeInteger(x))) throw new MixError("INVALID_REQUEST");
    const n = Number.isSafeInteger(maxPerThread) && (maxPerThread as number) > 0 ? Math.min(maxPerThread as number, 100) : 20;
    const rows: MessageRow[] = [];
    for (let i = 0; i < lowerBounds.length && rows.length < MAX_READ; i += 2) {
        let v: Visibility;
        try { v = visibility(swid, lowerBounds[i]); } catch { continue; }
        const [where, params] = visibleWhere(lowerBounds[i], v);
        const newest = sql.query(`${MSG} WHERE ${where} AND seq >= ? ORDER BY seq DESC LIMIT ?`)
            .all(...params, lowerBounds[i + 1], n) as MessageRow[];
        rows.push(...newest.reverse());
    }
    return { Cursor: null, ...groupMessages(rows) };
}

/** POST /chatThread/specificMessages: by ChatMessageId; invisible ones are left out. */
export function readSpecific(swid: string, threadId: unknown, messageIds: unknown) {
    const v = visibility(swid, threadId);
    if (!Array.isArray(messageIds)) throw new MixError("INVALID_REQUEST");
    const ids = [...new Set(messageIds.filter((x) => Number.isSafeInteger(x)))].slice(0, MAX_READ);
    const [where, params] = visibleWhere(threadId as number, v);
    const rows = ids.length === 0 ? [] : sql.query(`${MSG} WHERE ${where} AND id IN (${ids.map(() => "?").join(",")}) ORDER BY seq`)
        .all(...params, ...ids) as MessageRow[];
    return groupMessages(rows);
}

/** POST /chatThread/recentMessages: everything visible to the caller created after MessagesSince (ms), newest 500. */
export function readSince(swid: string, since: unknown) {
    const after = new Date(Number.isFinite(since) ? (since as number) : 0).toISOString();
    const memberships = sql.query("SELECT thread_id FROM mix_chat_members WHERE swid = ?").all(swid) as { thread_id: number }[];
    const rows: MessageRow[] = [];
    for (const { thread_id } of memberships) {
        const [where, params] = visibleWhere(thread_id, visibility(swid, thread_id));
        rows.push(...(sql.query(`${MSG} WHERE ${where} AND created_at > ?`).all(...params, after) as MessageRow[]));
    }
    rows.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    return groupMessages(rows.slice(0, MAX_READ).reverse());
}

/**
 * POST /chatThread/messages/sequenceNumber: flat [ChatMessageId, seq]
 * pairs for visible messages created up to StartMessageTimestamp (the
 * client sends its current time). The client uses them to fill in
 * sequence numbers for messages it stored locally with seq 0
 * (UserDatabase.UpdateChatMessageSequenceNumbers), and rejects an odd
 * length or a seq <= 0.
 */
export function readSequenceNumbers(swid: string, threadId: unknown, startTimestamp: unknown) {
    const v = visibility(swid, threadId);
    const until = new Date(Number.isFinite(startTimestamp) ? (startTimestamp as number) : Date.now()).toISOString();
    const [where, params] = visibleWhere(threadId as number, v);
    const rows = sql.query(`SELECT id, seq FROM mix_chat_messages WHERE ${where} AND created_at <= ? ORDER BY seq DESC LIMIT 1000`)
        .all(...params, until) as { id: number; seq: number }[];
    return { SequenceNumbers: rows.reverse().flatMap((r) => [r.id, r.seq]) };
}

// ---------------------------------------------------------------------------
// Per-member state: unread, history clears, thread nicknames. These
// notifications go to the caller only.

function requireMember(swid: string, threadId: unknown): number {
    if (!Number.isSafeInteger(threadId)) throw new MixError("INVALID_REQUEST");
    if (!isMember(threadId as number, swid)) throw new MixError("NOT_FOUND");
    return threadId as number;
}

/** POST /chatThreadMembership/unreadMessageCount/delete: everything up to now is seen. */
export function clearUnread(swid: string, threadId: unknown): MixNotification {
    const tid = requireMember(swid, threadId);
    return db.inTransaction(() => {
        sql.query("UPDATE mix_chat_members SET last_seen_seq = ? WHERE thread_id = ? AND swid = ?").run(latestSeq(tid), tid, swid);
        return notify(swid, "ClearUnreadMessageCount", { ChatThreadIds: [tid] });
    });
}

/**
 * POST /chatThreadMembership/history/delete {ChatThreadIds}: the caller
 * stops seeing everything sent so far in each thread (others keep it).
 */
export function clearHistory(swid: string, threadIds: unknown): MixNotification {
    if (!Array.isArray(threadIds) || threadIds.length === 0) throw new MixError("INVALID_REQUEST");
    const tids = [...new Set(threadIds.map((t) => requireMember(swid, t)))];
    return db.inTransaction(() => {
        for (const tid of tids) {
            const latest = latestSeq(tid);
            sql.query("UPDATE mix_chat_members SET history_cleared_seq = ?, last_seen_seq = ? WHERE thread_id = ? AND swid = ?").run(latest, latest, tid, swid);
        }
        return notify(swid, "ClearMemberChatHistory", { ChatThreadIds: tids });
    });
}

/**
 * PUT /chatThread/nickname: the caller's own name for a thread, 1-32
 * UTF-16 units, run through the shared filter (blocked gives
 * MODERATION_BLOCKED, masked words are stored masked).
 */
export function setThreadNickname(swid: string, threadId: unknown, nickname: unknown): MixNotification {
    const tid = requireMember(swid, threadId);
    if (typeof nickname !== "string" || nickname.length < 1 || nickname.length > 32) throw new MixError("INVALID_REQUEST");
    const f = filterText(nickname);
    if (f.blocked) throw new MixError("MODERATION_BLOCKED");
    return db.inTransaction(() => {
        sql.query(`INSERT INTO mix_chat_nicknames (swid, thread_id, nickname) VALUES (?, ?, ?)
            ON CONFLICT(swid, thread_id) DO UPDATE SET nickname = excluded.nickname`).run(swid, tid, f.text);
        return notify(swid, "AddChatThreadNickname", { ChatThreadNickname: { ChatThreadId: tid, Nickname: f.text } });
    });
}

/** POST /chatThread/nickname/delete */
export function removeThreadNickname(swid: string, threadId: unknown): MixNotification {
    const tid = requireMember(swid, threadId);
    return db.inTransaction(() => {
        sql.query("DELETE FROM mix_chat_nicknames WHERE swid = ? AND thread_id = ?").run(swid, tid);
        return notify(swid, "RemoveChatThreadNickname", { ChatThreadId: tid });
    });
}

// ---------------------------------------------------------------------------
// Trust follows friendships. Trust is what unlocks free text for kids
// (section 7), so a thread may never keep trust its members no longer have.

/**
 * Called inside the friendship trust-removal and unfriend transactions,
 * after the caller's own reply notification, so that reply stays the
 * caller's next sequence. Every trusted thread containing both users
 * becomes untrusted, and its current members get
 * UpdateChatThreadTrustStatus {ChatThreadId, IsTrusted: false}.
 */
export function onFriendshipTrustRemoved(a: string, b: string): void {
    const threads = sql.query(`SELECT t.id FROM mix_chat_threads t
        JOIN mix_chat_members ma ON ma.thread_id = t.id AND ma.swid = ? AND ma.left_at IS NULL
        JOIN mix_chat_members mb ON mb.thread_id = t.id AND mb.swid = ? AND mb.left_at IS NULL
        WHERE t.is_trusted = 1`).all(a, b) as { id: number }[];
    for (const { id } of threads) {
        sql.query("UPDATE mix_chat_threads SET is_trusted = 0 WHERE id = ?").run(id);
        notifyMany(currentMembers(id), "UpdateChatThreadTrustStatus", () => ({ ChatThreadId: id, IsTrusted: false }));
    }
}
