import express from "express";
import * as db from "../../database.ts";
import { authenticateMix } from "./auth.ts";
import { hashUserId, buildResponse, getTimestamp, userAvatar, firstNameFor } from "./common.ts";
import { stateFor } from "../../services/mixChat.ts";
import crypto from "node:crypto";
import config from "../../config.ts";

// The Mix app's client_key values (see storeMixSession). Only the Mix app's
// own presence reports count: Island's are ignored, and its activity decides.
const MIX_APP_KEYS = new Set(config.mix.lobby.clientTokens.map((t) =>
    crypto.createHash("sha256").update(String(t)).digest("hex").slice(0, 16)));

const router = express.Router();

// =============================================================================
// State Endpoints
// =============================================================================

/**
 * POST /state
 * Get full user state (friends, invitations, alerts)
 */
router.post('/state', authenticateMix, (req, res) => {
    const { UserId, ClientVersion } = req.body;
    
    console.log(`[STATE] Getting state for UserId: ${UserId}`);
    
    // Get user's friends from database
    const userFriendships = db.getMixFriendships(UserId);
    console.log(`[STATE] User has ${userFriendships.length} friendships:`, userFriendships);
    
    // Get user's friend invitations from database
    const userInvitations = db.getMixFriendshipInvitations(UserId);
    console.log(`[STATE] User has ${userInvitations.length} invitations:`, userInvitations);
    
    // Get user's alerts from database
    const userAlerts = db.getMixAlerts(UserId);
    
    // Build users list - include the local user AND their friends
    const users = [];
    
    // IMPORTANT: Always include the local user themselves in the Users array
    // The client's LocalUser.HashedId property depends on this being in the database
    const localPlayer = db.getPlayerBySwid(UserId);
    console.log(`[STATE] localPlayer lookup result:`, localPlayer);
    
    if (localPlayer) {
        const displayName = localPlayer.displayName || localPlayer.username || 'UnknownPenguin';
        console.log(`[STATE] Adding local user to Users array with DisplayName: ${displayName}`);
        users.push({
            UserId: UserId,
            HashedUserId: hashUserId(UserId),
            DisplayName: displayName,
            FirstName: firstNameFor(localPlayer),
            Avatar: userAvatar(UserId),
            Status: 'ACTIVE'
        });
    } else {
        console.error(`[STATE] ERROR: localPlayer not found for UserId: ${UserId}`);
    }
    
    // Add friends to users list
    for (const friendship of userFriendships) {
        const player = db.getPlayerBySwid(friendship.friendUserId);
        if (player) {
            users.push({
                UserId: friendship.friendUserId,
                HashedUserId: hashUserId(friendship.friendUserId),
                DisplayName: player.displayName || player.username,
                FirstName: firstNameFor(player),
                Avatar: userAvatar(friendship.friendUserId),
                Status: 'ACTIVE'
            });
        }
    }
    
    res.json(buildResponse({
        Users: users,
        // Mix app fields (GetStateResponse). Nicknames and official
        // accounts are empty until they exist; the app expects the lists.
        UserNicknames: [],
        OfficialAccounts: [],
        // ChatThreads, nicknames, unread counts and sequence pairs.
        ...stateFor(req.mixUserId, req.body.GameStateSince),
        Friendships: userFriendships.map(f => ({
            FriendUserId: f.friendUserId,
            IsTrusted: f.isTrusted
        })),
        FriendshipInvitations: userInvitations.map(inv => ({
            FriendshipInvitationId: inv.invitationId,
            FriendDisplayName: inv.friendDisplayName,
            IsInviter: inv.isInviter,
            IsTrusted: inv.isTrusted
        })),
        Alerts: userAlerts.map(a => ({
            AlertId: a.alertId,
            Level: a.level,
            Text: a.text,
            Timestamp: a.timestamp
        })),
        // PollIntervals and PokeIntervals are in SECONDS - client multiplies by 1000
        // Use shorter intervals for more responsive real-time updates
        PollIntervals: [2, 5, 10],
        PokeIntervals: [2, 3, 5],
        Timestamp: getTimestamp(),
        NotificationSequenceCounter: db.getMixNotificationSequence(UserId),
        // Milliseconds: the client uses it as MaximumMissingNotificationTime
        // (SessionResumer), how long a sequence gap may stay open before it
        // gives up and resyncs from /state. See docs/MIX_API.md section 5.
        NotificationSequenceThreshold: 10000,
        NotificationIntervalsJitter: 1000
    }));
});

/**
 * PUT /presence
 * Set presence status
 */
router.put('/presence', authenticateMix, (req, res) => {
    const state = typeof req.body.State === 'string' ? req.body.State.toLowerCase() : '';
    if (state !== 'active' && state !== 'away') {
        console.warn(`[PRESENCE] ${req.mixUserId} sent unexpected State ${JSON.stringify(req.body.State)}`);
        return res.json({ Status: 'INVALID_REQUEST' });
    }
    // This session's own presence. Island sessions always stay active.
    const sessionId = Number(req.headers['x-mix-usersessionid']);
    if (req.mixSessionSwid && Number.isSafeInteger(sessionId)) {
        const row = db.db.prepare('SELECT client_key FROM mix_user_sessions WHERE session_id = ? AND swid = ?').get(sessionId, req.mixUserId);
        const stored = row && MIX_APP_KEYS.has(row.client_key) ? state : 'active';
        db.db.prepare('UPDATE mix_user_sessions SET presence = ? WHERE session_id = ? AND swid = ?').run(stored, sessionId, req.mixUserId);
    }
    console.log(`[PRESENCE] ${req.mixUserId} session ${sessionId}: ${state}`);
    // The account is active if any session that's still making requests is active.
    const anyActive = db.db.prepare(`
        SELECT 1 FROM mix_user_sessions
        WHERE swid = ? AND presence = 'active' AND last_activity > datetime('now', '-5 minutes')
    `).get(req.mixUserId);
    db.setMixPresenceState(req.mixUserId, anyActive ? 'active' : 'away');
    res.json(buildResponse());
});

/**
 * POST /presence
 * Get presence status
 */
router.post('/presence', authenticateMix, (req, res) => {
    res.json(buildResponse({ State: (db.getMixPresenceState(req.mixUserId) || 'away').toLowerCase() }));
});

export default router;