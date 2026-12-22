/**
 * SQLite Database Module for CPI Web API
 * 
 * This module provides persistent storage for player data using SQLite.
 * It replaces the previous JSON file-based storage with a proper relational database.
 */

import { normalizeName } from "./utils/names.ts";
import { Database } from "bun:sqlite";
import path from "path";
import { chmodSync } from "fs";
import { createHash, randomBytes } from "node:crypto";
import { parseJson, stringifyJson } from "./lib/bigJson.ts";
import config from "./config.ts";
import { DEFAULT_WORLD } from "./utils/lastWorld.ts";

// Database file path. ICEBERG_DB_PATH lets tools (tools/mod.ts --db) open
// another database through this module.
// Penguin colour ids: the client's avatar colour list (AvatarColors.json) has
// ids 0-47, and it paints an id it doesn't know in a random colour.
export const DEFAULT_COLOUR = 0;
export const MAX_COLOUR_ID = 47;
export function isColourId(value: unknown): value is number {
    return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_COLOUR_ID;
}
/** A saved colour the client can show; rows saved before ids were checked (old default 3235500) read as the default. */
function savedColour(value: unknown): number {
    return isColourId(value) ? value : DEFAULT_COLOUR;
}

const DB_PATH = process.env.ICEBERG_DB_PATH || path.join(import.meta.dir, "cpi_data.db");

// Initialize database connection
const db = new Database(DB_PATH);

// Enable WAL mode for better performance
db.exec("PRAGMA journal_mode = WAL");
// The server and tools/mod.ts can write at the same time; wait instead of
// failing with "database is locked".
db.exec("PRAGMA busy_timeout = 5000");

// The database holds password hashes and login tokens: only the account
// that runs the server may read it (SQLite gives new -wal/-shm files the
// main file's mode).
for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
    try { chmodSync(file, 0o600); } catch {}
}

// Runs fn in one SQLite transaction. Re-entrant: inside another
// inTransaction it just calls fn, so the outer transaction covers it.
let transactionDepth = 0;
function inTransaction<T>(fn: () => T): T {
    if (transactionDepth > 0) return fn();
    transactionDepth++;
    try {
        return db.transaction(fn)();
    } finally {
        transactionDepth--;
    }
}

/**
 * Initialize all database tables
 */
function initializeDatabase() {
    console.log('[DATABASE] Initializing database...');

    // Players table - core player information
    db.exec(`
        CREATE TABLE IF NOT EXISTS players (
            username TEXT PRIMARY KEY,
            profile_colour INTEGER DEFAULT 0,
            profile_days_old INTEGER DEFAULT 1,
            claimed_welcome_kit INTEGER DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Player assets - coins and various owned items
    db.exec(`
        CREATE TABLE IF NOT EXISTS player_assets (
            username TEXT PRIMARY KEY,
            coins INTEGER DEFAULT 1000,
            saved_outfit_slots INTEGER DEFAULT 0,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Mascot XP - stored per mascot
    db.exec(`
        CREATE TABLE IF NOT EXISTS mascot_xp (
            username TEXT NOT NULL,
            mascot_name TEXT NOT NULL,
            xp_amount INTEGER DEFAULT 0,
            PRIMARY KEY (username, mascot_name),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Equipment templates owned by player
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_equipment_templates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            template_id INTEGER NOT NULL,
            UNIQUE(username, template_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Durables (items like jackhammer)
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_durables (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            durable_id INTEGER NOT NULL,
            UNIQUE(username, durable_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Emote packs owned
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_emote_packs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            emote_pack_id TEXT NOT NULL,
            UNIQUE(username, emote_pack_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Colour packs owned
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_colour_packs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            colour_pack_id INTEGER NOT NULL,
            UNIQUE(username, colour_pack_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Decals owned
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_decals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            decal_id INTEGER NOT NULL,
            UNIQUE(username, decal_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Fabrics owned
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_fabrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            fabric_id INTEGER NOT NULL,
            UNIQUE(username, fabric_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Sizzle clips owned
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_sizzle_clips (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            sizzle_clip_id INTEGER NOT NULL,
            UNIQUE(username, sizzle_clip_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Tubes owned
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_tubes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            tube_id INTEGER NOT NULL,
            UNIQUE(username, tube_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Music tracks, decoration purchase rights and structure purchase rights
    // owned (granted by claimable rewards)
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_music_tracks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            track_id INTEGER NOT NULL,
            UNIQUE(username, track_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_decoration_purchase_rights (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            right_id INTEGER NOT NULL,
            UNIQUE(username, right_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS owned_structure_purchase_rights (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            right_id INTEGER NOT NULL,
            UNIQUE(username, right_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Collectible currencies
    db.exec(`
        CREATE TABLE IF NOT EXISTS collectible_currencies (
            username TEXT NOT NULL,
            currency_type TEXT NOT NULL,
            amount INTEGER DEFAULT 0,
            PRIMARY KEY (username, currency_type),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Quest progress
    db.exec(`
        CREATE TABLE IF NOT EXISTS quests (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            quest_id TEXT NOT NULL,
            status INTEGER DEFAULT 0,
            times_completed INTEGER DEFAULT 0,
            unlock_time TEXT,
            completed_time TEXT,
            UNIQUE(username, quest_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Quest completed objectives (many-to-one with quests)
    db.exec(`
        CREATE TABLE IF NOT EXISTS quest_objectives (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            quest_id TEXT NOT NULL,
            objective_id TEXT NOT NULL,
            UNIQUE(username, quest_id, objective_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS saved_outfits (
            username TEXT NOT NULL,
            outfit_slot INTEGER NOT NULL,
            parts TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY (username, outfit_slot)
        )
    `);
    const savedOutfitCols = db.prepare("SELECT name FROM pragma_table_info('saved_outfits')").all().map(c => c.name);
    if (!savedOutfitCols.includes('colour')) db.exec("ALTER TABLE saved_outfits ADD COLUMN colour INTEGER");

    db.exec(`
        CREATE TABLE IF NOT EXISTS cfc_donations (
            username TEXT PRIMARY KEY,
            coins INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS cfc_donation_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL DEFAULT 'donation',
            username TEXT NOT NULL,
            coins INTEGER NOT NULL,
            total_after INTEGER NOT NULL,
            at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_cfc_donation_log_username ON cfc_donation_log(username);
    `);

    // Daily task progress
    db.exec(`
        CREATE TABLE IF NOT EXISTS community_tasks (
            task_id TEXT PRIMARY KEY,
            counter INTEGER NOT NULL DEFAULT 0,
            day INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS daily_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            task_id TEXT NOT NULL,
            counter INTEGER DEFAULT 0,
            day INTEGER,
            claimed INTEGER DEFAULT 0,
            UNIQUE(username, task_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Tutorial progress (stored as byte array serialized)
    db.exec(`
        CREATE TABLE IF NOT EXISTS tutorial_progress (
            username TEXT PRIMARY KEY,
            tutorial_data TEXT NOT NULL,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Breadcrumbs
    db.exec(`
        CREATE TABLE IF NOT EXISTS breadcrumbs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            breadcrumb_id INTEGER NOT NULL,
            UNIQUE(username, breadcrumb_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Outfit (equipped items - just the equipment IDs)
    db.exec(`
        CREATE TABLE IF NOT EXISTS outfit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            equipment_id INTEGER NOT NULL,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Custom equipment (player-created/customized items)
    db.exec(`
        CREATE TABLE IF NOT EXISTS equipment (
            equipment_id INTEGER PRIMARY KEY,
            username TEXT NOT NULL,
            date_time_created INTEGER NOT NULL,
            definition_id INTEGER NOT NULL,
            parts_json TEXT NOT NULL DEFAULT '[]',
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Room collectibles a player picked up, by the server's clock, so each
    // one pays once per respawn (routes/reward.ts POST /reward/v1/room).
    db.exec(`
        CREATE TABLE IF NOT EXISTS room_collectibles (
            username TEXT NOT NULL,
            room TEXT NOT NULL,
            path TEXT NOT NULL,
            collected_at INTEGER NOT NULL,
            PRIMARY KEY (username, room, path)
        )
    `);

    // Once-a-day claims (quick-notification reward), by currentTaskDay().
    db.exec(`
        CREATE TABLE IF NOT EXISTS daily_claims (
            username TEXT NOT NULL,
            kind TEXT NOT NULL,
            day INTEGER NOT NULL,
            PRIMARY KEY (username, kind)
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS progression_equipment_grants (
            username TEXT NOT NULL,
            level INTEGER NOT NULL,
            PRIMARY KEY (username, level),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Claimed reward IDs
    db.exec(`
        CREATE TABLE IF NOT EXISTS claimed_rewards (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            reward_id INTEGER NOT NULL,
            UNIQUE(username, reward_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Daily spin data
    db.exec(`
        CREATE TABLE IF NOT EXISTS daily_spin_data (
            username TEXT PRIMARY KEY,
            current_chest_id INTEGER DEFAULT 0,
            num_chests_received INTEGER DEFAULT 0,
            num_punches INTEGER DEFAULT 0,
            time_of_last_spin INTEGER DEFAULT 0,
            num_spins_since_chest INTEGER DEFAULT 0,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Catalog submissions
    db.exec(`
        CREATE TABLE IF NOT EXISTS catalog_submissions (
            clothing_catalog_item_id INTEGER PRIMARY KEY,
            username TEXT NOT NULL,
            creator_name TEXT NOT NULL,
            cost INTEGER DEFAULT 100,
            number_sold INTEGER DEFAULT 0,
            scheduled_theme_challenge_id INTEGER DEFAULT 0,
            date_submitted INTEGER NOT NULL,
            equipment_json TEXT NOT NULL,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Catalog purchases (which player bought which catalog item)
    db.exec(`
        CREATE TABLE IF NOT EXISTS catalog_purchases (
            username TEXT NOT NULL,
            clothing_catalog_item_id INTEGER NOT NULL,
            equipment_id INTEGER NOT NULL,
            date_purchased INTEGER NOT NULL,
            PRIMARY KEY (username, clothing_catalog_item_id)
        )
    `);

    // Consumable inventory
    db.exec(`
        CREATE TABLE IF NOT EXISTS consumable_inventory (
            username TEXT NOT NULL,
            consumable_type TEXT NOT NULL,
            item_count INTEGER DEFAULT 0,
            partial_count INTEGER DEFAULT 0,
            PRIMARY KEY (username, consumable_type),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Igloo data - player's igloo settings
    db.exec(`
        CREATE TABLE IF NOT EXISTS igloo_data (
            username TEXT PRIMARY KEY,
            visibility INTEGER DEFAULT 2,
            active_layout_id INTEGER,
            max_igloo_layouts INTEGER DEFAULT 3,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Igloo layouts - saved layouts for a player's igloo
    db.exec(`
        CREATE TABLE IF NOT EXISTS igloo_layouts (
            layout_id INTEGER PRIMARY KEY,
            username TEXT NOT NULL,
            name TEXT DEFAULT 'My Igloo',
            zone_id TEXT DEFAULT 'DefaultIgloo',
            lighting_id INTEGER DEFAULT 0,
            music_id INTEGER DEFAULT 0,
            extra_info_json TEXT DEFAULT '{}',
            decorations_layout_json TEXT DEFAULT '[]',
            created_date INTEGER,
            last_modified_date INTEGER,
            member_only INTEGER DEFAULT 1,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Decoration inventory - decorations owned by player
    db.exec(`
        CREATE TABLE IF NOT EXISTS decoration_inventory (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            definition_id INTEGER NOT NULL,
            type INTEGER NOT NULL,
            custom_id INTEGER,
            count INTEGER DEFAULT 1,
            UNIQUE(username, definition_id, type, custom_id),
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS player_asset_lists (
            username TEXT NOT NULL,
            list_name TEXT NOT NULL,
            items_json TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY (username, list_name)
        )
    `);
    // Player identity mapping - maps SWIDs to usernames
    db.exec(`
        CREATE TABLE IF NOT EXISTS player_identity (
            swid TEXT PRIMARY KEY,
            username TEXT NOT NULL UNIQUE,
            display_name TEXT,
            password_hash TEXT,
            email TEXT,
            parent_email TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Check if password_hash, email, parent_email columns exist in player_identity (for existing databases)
    const columns = db.query("PRAGMA table_info(player_identity)").all() as { name: string }[];
    const colNames = new Set(columns.map(c => c.name));
    if (!colNames.has('password_hash')) {
        console.log('[DATABASE] Adding password_hash column to player_identity table');
        db.exec('ALTER TABLE player_identity ADD COLUMN password_hash TEXT');
    }
    if (!colNames.has('email')) {
        console.log('[DATABASE] Adding email column to player_identity table');
        db.exec('ALTER TABLE player_identity ADD COLUMN email TEXT');
    }
    if (!colNames.has('parent_email')) {
        console.log('[DATABASE] Adding parent_email column to player_identity table');
        db.exec('ALTER TABLE player_identity ADD COLUMN parent_email TEXT');
    }

    // Active sessions - maps session IDs to players
    db.exec(`
        CREATE TABLE IF NOT EXISTS player_sessions (
            session_id INTEGER PRIMARY KEY,
            swid TEXT NOT NULL,
            username TEXT NOT NULL,
            room_name TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            last_activity TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (swid) REFERENCES player_identity(swid) ON DELETE CASCADE
        )
    `);
    // World and instance (igloo owner) of the session's room, for the
    // onlineLocation on player cards. Added to older databases here.
    const sessionCols = db.prepare("SELECT name FROM pragma_table_info('player_sessions')").all().map(c => c.name);
    if (!sessionCols.includes('world')) db.exec("ALTER TABLE player_sessions ADD COLUMN world TEXT");
    if (!sessionCols.includes('instance_id')) db.exec("ALTER TABLE player_sessions ADD COLUMN instance_id TEXT DEFAULT ''");
    // Client version of the session (rooms are split by it).
    if (!sessionCols.includes('client_version')) db.exec("ALTER TABLE player_sessions ADD COLUMN client_version TEXT");
    // Set when the game server reports the SFS login of this join. Rows from
    // before the column count as confirmed (they were online by the old rule).
    if (!sessionCols.includes('confirmed')) db.exec("ALTER TABLE player_sessions ADD COLUMN confirmed INTEGER DEFAULT 1");
    // Staff role for the game server's chat commands (utils/staffRoles.ts).
    const playerCols = db.prepare("SELECT name FROM pragma_table_info('players')").all().map(c => c.name);
    if (!playerCols.includes('role')) db.exec("ALTER TABLE players ADD COLUMN role TEXT DEFAULT 'player'");
    // Equipped snow tube, handed back as JoinRoomData.selectedTubeId.
    if (!playerCols.includes('equipped_tube')) db.exec("ALTER TABLE players ADD COLUMN equipped_tube INTEGER DEFAULT 0");
    // Set by a player's first-ever daily spin, so the first-time reward (which
    // shares the respin's outcome id and leaves the day open for that respin)
    // can't repeat. Rows from before the column that have spun get it here.
    const spinCols = db.prepare("SELECT name FROM pragma_table_info('daily_spin_data')").all().map(c => c.name);
    if (!spinCols.includes('first_spin_done')) {
        db.exec("ALTER TABLE daily_spin_data ADD COLUMN first_spin_done INTEGER DEFAULT 0");
        db.exec("UPDATE daily_spin_data SET first_spin_done = 1 WHERE time_of_last_spin > 0 OR num_punches > 0 OR num_chests_received > 0 OR current_chest_id > 0 OR num_spins_since_chest > 0");
    }

    // Referrals table - tracks who referred whom and pending rewards
    db.exec(`
        CREATE TABLE IF NOT EXISTS referrals (
            username TEXT PRIMARY KEY,
            referred_by TEXT,
            needs_reward INTEGER DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (username) REFERENCES players(username) ON DELETE CASCADE
        )
    `);

    // Encryption keys table - stores symmetric keys for encrypted communication
    db.exec(`
        CREATE TABLE IF NOT EXISTS encryption_keys (
            key_id TEXT PRIMARY KEY,
            symmetric_key BLOB NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            expires_at TEXT
        )
    `);

    // Guest controller tokens - access and refresh tokens
    db.exec(`
        CREATE TABLE IF NOT EXISTS guest_controller_tokens (
            token TEXT PRIMARY KEY,
            token_type TEXT NOT NULL,
            swid TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);
    // Links an access token to the refresh token issued with it, so a
    // refresh revokes that one login's pair and no other app's tokens.
    const tokenCols = db.prepare("SELECT name FROM pragma_table_info('guest_controller_tokens')").all().map((c) => c.name);
    if (!tokenCols.includes('pair_id')) db.exec('ALTER TABLE guest_controller_tokens ADD COLUMN pair_id TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_guest_controller_tokens_pair_id ON guest_controller_tokens(pair_id)');

    // Tokens are stored as SHA-256 hashes, so a copy of the database can't
    // be used to log in. Rows from before that are hashed here, which keeps
    // those sessions valid.
    {
        const plain = db.prepare("SELECT token FROM guest_controller_tokens WHERE token NOT LIKE 'sha256:%'").all();
        if (plain.length > 0) {
            const update = db.prepare('UPDATE guest_controller_tokens SET token = ? WHERE token = ?');
            db.transaction(() => { for (const row of plain) update.run(hashToken(row.token), row.token); })();
            console.log(`[DATABASE] Hashed ${plain.length} stored login tokens`);
        }
    }

    // Password reset tokens - single-use SHA-256 hashed tokens for email resets
    db.exec(`
        CREATE TABLE IF NOT EXISTS password_reset_tokens (
            token_hash TEXT PRIMARY KEY,
            swid TEXT NOT NULL,
            email TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            used_at TEXT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (swid) REFERENCES player_identity(swid) ON DELETE CASCADE
        )
    `);

    // Guest controller API keys
    db.exec(`
        CREATE TABLE IF NOT EXISTS guest_controller_api_keys (
            api_key TEXT PRIMARY KEY,
            request_count INTEGER DEFAULT 0,
            expires_at TEXT NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);
    // The account last logged in or registered with the key. The client's
    // validate call carries only the API key, so this is how validate knows
    // whose own display name it is checking.
    const apiKeyCols = db.prepare("SELECT name FROM pragma_table_info('guest_controller_api_keys')").all().map((c) => c.name);
    if (!apiKeyCols.includes('swid')) db.exec('ALTER TABLE guest_controller_api_keys ADD COLUMN swid TEXT');

    // Mix user sessions - stores session data for Mix API. One row per
    // session, not per account: a player can be signed in on several Mix SDK
    // clients at once (the Mix app and Club Penguin Island, or two devices),
    // and starting a session on one must not end the others'.
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_user_sessions (
            session_id INTEGER PRIMARY KEY,
            swid TEXT NOT NULL,
            hashed_user_id TEXT NOT NULL,
            symmetric_key BLOB NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            last_activity TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);
    // Older databases keyed this table by swid (one session per account).
    // Rebuild it keyed by session_id, keeping the existing sessions.
    {
        const pk = db.prepare("SELECT name FROM pragma_table_info('mix_user_sessions') WHERE pk = 1").get();
        if (pk && pk.name === 'swid') {
            db.transaction(() => {
                db.exec('ALTER TABLE mix_user_sessions RENAME TO mix_user_sessions_old');
                db.exec(`
                    CREATE TABLE mix_user_sessions (
                        session_id INTEGER PRIMARY KEY,
                        swid TEXT NOT NULL,
                        hashed_user_id TEXT NOT NULL,
                        symmetric_key BLOB NOT NULL,
                        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                        last_activity TEXT DEFAULT CURRENT_TIMESTAMP
                    )
                `);
                db.exec(`
                    INSERT OR IGNORE INTO mix_user_sessions (session_id, swid, hashed_user_id, symmetric_key, created_at, last_activity)
                    SELECT session_id, swid, hashed_user_id, symmetric_key, created_at, last_activity FROM mix_user_sessions_old
                `);
                db.exec('DROP TABLE mix_user_sessions_old');
            })();
            console.log('[DATABASE] Migrated mix_user_sessions to one row per session');
        }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_mix_user_sessions_swid ON mix_user_sessions(swid)');
    // Which app the session belongs to (a hash of its X-Mix-ClientToken), so
    // each app keeps one session: Club Penguin Island and the Mix app.
    const mixSessionCols = db.prepare("SELECT name FROM pragma_table_info('mix_user_sessions')").all().map((c) => c.name);
    if (!mixSessionCols.includes('client_key')) db.exec('ALTER TABLE mix_user_sessions ADD COLUMN client_key TEXT');
    // Start order. Timestamps only have one-second resolution, so they can't
    // tell which of two sessions started in the same second came first.
    if (!mixSessionCols.includes('started_seq')) db.exec('ALTER TABLE mix_user_sessions ADD COLUMN started_seq INTEGER NOT NULL DEFAULT 0');
    // Per-session presence, 'active' or 'away' (routes/mix/state.ts and auth.ts).
    if (!mixSessionCols.includes('presence')) db.exec("ALTER TABLE mix_user_sessions ADD COLUMN presence TEXT NOT NULL DEFAULT 'active'");

    // Which group threads are Mix lobbies (services/mixLobby.ts).
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_lobbies (
            thread_id INTEGER PRIMARY KEY,
            number INTEGER NOT NULL UNIQUE
        )
    `);

    // Mix friendships - friend relationships
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_friendships (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swid TEXT NOT NULL,
            friend_user_id TEXT NOT NULL,
            is_trusted INTEGER DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(swid, friend_user_id)
        )
    `);

    // Mix friendship invitations
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_friendship_invitations (
            invitation_id INTEGER NOT NULL,
            swid TEXT NOT NULL,
            friend_display_name TEXT NOT NULL,
            is_inviter INTEGER DEFAULT 0,
            is_trusted INTEGER DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (invitation_id, swid)
        )
    `);
    // Each invitation has one row per side (inviter and invitee) with the
    // same invitation_id. Older databases made invitation_id alone the
    // primary key, so the invitee's row always failed to insert.
    const invitationPk = db.prepare("SELECT name FROM pragma_table_info('mix_friendship_invitations') WHERE pk > 0").all();
    if (invitationPk.length === 1) {
        db.exec(`
            ALTER TABLE mix_friendship_invitations RENAME TO mix_friendship_invitations_old;
            CREATE TABLE mix_friendship_invitations (
                invitation_id INTEGER NOT NULL,
                swid TEXT NOT NULL,
                friend_display_name TEXT NOT NULL,
                is_inviter INTEGER DEFAULT 0,
                is_trusted INTEGER DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (invitation_id, swid)
            );
            INSERT OR IGNORE INTO mix_friendship_invitations SELECT * FROM mix_friendship_invitations_old;
            DROP TABLE mix_friendship_invitations_old;
            -- Half-written invitations from the old schema (inviter row only).
            DELETE FROM mix_friendship_invitations WHERE invitation_id IN (
                SELECT invitation_id FROM mix_friendship_invitations GROUP BY invitation_id HAVING COUNT(*) < 2
            );
        `);
        console.log('[DATABASE] Migrated mix_friendship_invitations to a per-side primary key');
    }

    // The other side's SWID. Accepting used to find the inviter by display
    // name, so renaming onto a pending inviter's old name redirected the
    // friendship. Rows from before this column fall back to the name.
    const invitationCols = db.prepare("SELECT name FROM pragma_table_info('mix_friendship_invitations')").all().map((c: any) => c.name);
    if (!invitationCols.includes('friend_swid')) db.exec("ALTER TABLE mix_friendship_invitations ADD COLUMN friend_swid TEXT");

    // Mix alerts
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_alerts (
            alert_id INTEGER PRIMARY KEY AUTOINCREMENT,
            swid TEXT NOT NULL,
            level TEXT NOT NULL,
            text TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Mix avatars (PUT /avatar), the client's Avatar parts as JSON.
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_avatars (
            swid TEXT PRIMARY KEY,
            avatar TEXT NOT NULL,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Mix presence state
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_presence_state (
            swid TEXT PRIMARY KEY,
            state TEXT NOT NULL,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Mix pending notifications - for long polling
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_pending_notifications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swid TEXT NOT NULL,
            type TEXT NOT NULL,
            data TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Mix notification sequence numbers are per user and must never repeat
    // or go backwards: the client applies a notification only if its
    // number is exactly one past the last it saw. Seeded once from any
    // pending notifications already stored.
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_notification_counters (
            swid TEXT PRIMARY KEY,
            last_sequence INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO mix_notification_counters (swid, last_sequence)
            SELECT swid, MAX(sequence) FROM mix_pending_notifications GROUP BY swid;
    `);

    // Mix chat (services/mixChat.ts, docs/MIX_API.md section 7). Message
    // seq is per thread; a member sees messages with
    // seq > max(joined_seq, history_cleared_seq).
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_chat_threads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT NOT NULL CHECK (type IN ('ONE_ON_ONE', 'GROUP', 'OFFICIAL_ACCOUNT')),
            is_trusted INTEGER NOT NULL DEFAULT 0,
            official_account_id TEXT NULL,
            created_by TEXT NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS mix_chat_members (
            thread_id INTEGER NOT NULL,
            swid TEXT NOT NULL,
            joined_seq INTEGER NOT NULL DEFAULT 0,
            left_at TEXT NULL,
            last_seen_seq INTEGER NOT NULL DEFAULT 0,
            history_cleared_seq INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (thread_id, swid)
        );
        CREATE TABLE IF NOT EXISTS mix_chat_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            sender_swid TEXT NOT NULL,
            client_message_id INTEGER NOT NULL,
            type TEXT NOT NULL,
            payload TEXT NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (thread_id, seq),
            UNIQUE (sender_swid, client_message_id)
        );
        CREATE TABLE IF NOT EXISTS mix_chat_nicknames (
            swid TEXT NOT NULL,
            thread_id INTEGER NOT NULL,
            nickname TEXT NOT NULL,
            PRIMARY KEY (swid, thread_id)
        );
        CREATE INDEX IF NOT EXISTS idx_mix_chat_members_swid ON mix_chat_members(swid);
        CREATE INDEX IF NOT EXISTS idx_mix_chat_messages_thread_seq ON mix_chat_messages(thread_id, seq);
    `);
    // When a GAME_STATE message's state last changed (an answer to a chat
    // game); NULL for every other message. Added to older databases here.
    const chatMessageCols = db.prepare("SELECT name FROM pragma_table_info('mix_chat_messages')").all().map(c => c.name);
    if (!chatMessageCols.includes('updated_at')) db.exec("ALTER TABLE mix_chat_messages ADD COLUMN updated_at TEXT");

    // Moderation (Mix and CPI). The text filter rules are read by
    // services/moderation.ts and edited live with tools/mod.ts.
    const rulesExisted = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mix_moderation_rules'").get();
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_moderation_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pattern TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('word', 'regex')),
            action TEXT NOT NULL CHECK (action IN ('mask', 'block')),
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);
    if (!rulesExisted) {
        // Starter list, seeded once when the table is first created: the
        // three most common English swear words, masked. Operators extend
        // it with `bun tools/mod.ts rules add`.
        const seed = db.prepare("INSERT INTO mix_moderation_rules (pattern, kind, action) VALUES (?, 'word', 'mask')");
        for (const word of ["fuck", "shit", "bitch"]) seed.run(word);
    }
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            reporter_swid TEXT NOT NULL,
            reported_swid TEXT NOT NULL,
            reason TEXT,
            thread_id INTEGER NULL,
            message_id INTEGER NULL,
            source TEXT NOT NULL CHECK (source IN ('mix', 'cpi')),
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_sanctions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swid TEXT NOT NULL,
            type TEXT NOT NULL,
            level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
            alert_id INTEGER,
            moderator TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS mix_bans (
            swid TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('ban', 'lock')),
            until TEXT NULL,
            sanction_id INTEGER,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            lifted_at TEXT NULL
        )
    `);

    // Admin panel moderation: who set or lifted a ban and why, sanction
    // reasons, report resolutions, and saved chat mutes (the game server
    // caches the active ones).
    const addCol = (table: string, col: string, type: string) => {
        const have = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c: any) => c.name);
        if (!have.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    };
    addCol('mix_bans', 'set_by', 'TEXT NULL');
    addCol('mix_bans', 'reason', 'TEXT NULL');
    addCol('mix_bans', 'lifted_by', 'TEXT NULL');
    addCol('mix_sanctions', 'reason', 'TEXT NULL');
    addCol('mix_reports', 'resolved_by', 'TEXT NULL');
    addCol('mix_reports', 'resolved_at', 'TEXT NULL');
    addCol('mix_reports', 'resolution', 'TEXT NULL');
    db.exec(`
        CREATE TABLE IF NOT EXISTS moderation_mutes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swid TEXT NOT NULL,
            until TEXT NOT NULL,
            set_by TEXT NOT NULL,
            set_by_rank TEXT NOT NULL CHECK (set_by_rank IN ('moderator', 'admin')),
            reason TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            lifted_at TEXT NULL,
            lifted_by TEXT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_moderation_mutes_swid ON moderation_mutes(swid);
    `);

    // Room chat log for the admin panel (services/chatLog.ts). status is
    // how the filter and mutes treated the message, not whether it was relayed.
    db.exec(`
        CREATE TABLE IF NOT EXISTS chat_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            swid TEXT NOT NULL,
            username TEXT NOT NULL,
            room TEXT NULL,
            world TEXT NULL,
            original TEXT NOT NULL,
            shown TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('sent', 'masked', 'blocked', 'muted')),
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_log_swid ON chat_log(swid, id);
        CREATE INDEX IF NOT EXISTS idx_chat_log_room ON chat_log(room, id);
        CREATE INDEX IF NOT EXISTS idx_chat_log_created ON chat_log(created_at);
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // CDN upload tokens (services/cdnTokens.ts): only the SHA-256 is kept.
    db.exec(`
        CREATE TABLE IF NOT EXISTS cdn_upload_tokens (
            id INTEGER PRIMARY KEY,
            label TEXT NOT NULL,
            hash TEXT NOT NULL UNIQUE,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            revoked_at TEXT,
            last_used_at TEXT
        );
        CREATE TABLE IF NOT EXISTS cdn_upload_log (
            id INTEGER PRIMARY KEY,
            at TEXT NOT NULL,
            token_id INTEGER,
            label TEXT,
            address TEXT,
            action TEXT NOT NULL,
            detail TEXT,
            result TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_cdn_upload_log_at ON cdn_upload_log(at);
    `);

    // Create indexes for performance
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_mix_reports_status ON mix_reports(status);
        CREATE INDEX IF NOT EXISTS idx_mix_sanctions_swid ON mix_sanctions(swid);
        CREATE INDEX IF NOT EXISTS idx_mix_bans_swid ON mix_bans(swid);
        CREATE INDEX IF NOT EXISTS idx_quests_username ON quests(username);
        CREATE INDEX IF NOT EXISTS idx_daily_tasks_username ON daily_tasks(username);
        CREATE INDEX IF NOT EXISTS idx_equipment_username ON equipment(username);
        CREATE INDEX IF NOT EXISTS idx_catalog_username ON catalog_submissions(username);
        CREATE INDEX IF NOT EXISTS idx_player_identity_username ON player_identity(username);
        CREATE INDEX IF NOT EXISTS idx_player_identity_display_name ON player_identity(display_name);
        CREATE INDEX IF NOT EXISTS idx_player_identity_email ON player_identity(email COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_player_identity_parent_email ON player_identity(parent_email COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_swid ON password_reset_tokens(swid);
        CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires_at ON password_reset_tokens(expires_at);
        CREATE INDEX IF NOT EXISTS idx_player_sessions_swid ON player_sessions(swid);
        CREATE INDEX IF NOT EXISTS idx_igloo_layouts_username ON igloo_layouts(username);
        CREATE INDEX IF NOT EXISTS idx_decoration_inventory_username ON decoration_inventory(username);
        CREATE INDEX IF NOT EXISTS idx_referrals_referred_by ON referrals(referred_by);
        CREATE INDEX IF NOT EXISTS idx_encryption_keys_expires_at ON encryption_keys(expires_at);
        CREATE INDEX IF NOT EXISTS idx_guest_controller_tokens_swid ON guest_controller_tokens(swid);
        CREATE INDEX IF NOT EXISTS idx_guest_controller_tokens_expires_at ON guest_controller_tokens(expires_at);
        CREATE INDEX IF NOT EXISTS idx_mix_friendships_swid ON mix_friendships(swid);
        CREATE INDEX IF NOT EXISTS idx_mix_friendship_invitations_swid ON mix_friendship_invitations(swid);
        CREATE INDEX IF NOT EXISTS idx_mix_alerts_swid ON mix_alerts(swid);
        CREATE INDEX IF NOT EXISTS idx_mix_pending_notifications_swid ON mix_pending_notifications(swid);
    `);

    console.log('[DATABASE] Database initialized successfully');
}

// ========== PLAYER OPERATIONS ==========

/**
 * Get or create a player record
 */
function getOrCreatePlayer(username) {
    const existing = db.prepare('SELECT * FROM players WHERE username = ?').get(username);
    if (existing) {
        return existing;
    }

    // Create new player with defaults
    const stmt = db.prepare(`
        INSERT INTO players (username, profile_colour, profile_days_old, claimed_welcome_kit)
        VALUES (?, 0, 1, 0)
    `);
    stmt.run(username);

    // Create default assets
    db.prepare('INSERT OR IGNORE INTO player_assets (username, coins, saved_outfit_slots) VALUES (?, 1000, 0)').run(username);

    // Create default durables (15 = some default item)
    db.prepare('INSERT OR IGNORE INTO owned_durables (username, durable_id) VALUES (?, 15)').run(username);

    // Create empty tutorial data
    const emptyTutorialData = JSON.stringify(new Array(16).fill(-1));
    db.prepare('INSERT OR IGNORE INTO tutorial_progress (username, tutorial_data) VALUES (?, ?)').run(username, emptyTutorialData);

    return db.prepare('SELECT * FROM players WHERE username = ?').get(username);
}

/**
 * Update player's profile
 */
function updatePlayerProfile(username, colour, daysOld) {
    getOrCreatePlayer(username);
    db.prepare(`
        UPDATE players SET profile_colour = ?, profile_days_old = ?, updated_at = CURRENT_TIMESTAMP
        WHERE username = ?
    `).run(colour, daysOld, username);
}

/**
 * Set claimed welcome kit flag
 */
function setClaimedWelcomeKit(username, claimed) {
    getOrCreatePlayer(username);
    db.prepare('UPDATE players SET claimed_welcome_kit = ? WHERE username = ?').run(claimed ? 1 : 0, username);
}

/**
 * The profile's daysOld: whole days since the player row was created
 * (created_at is SQLite CURRENT_TIMESTAMP, UTC), with the first day counting
 * as 1 like the default. profile_days_old only stayed at its starting value,
 * so it is the fallback when created_at can't be read.
 */
function accountDaysOld(player) {
    const created = Date.parse(`${String(player.created_at).replace(' ', 'T')}Z`);
    if (!Number.isFinite(created)) return player.profile_days_old;
    return Math.max(1, Math.floor((Date.now() - created) / 86400000) + 1);
}

/**
 * Get full player profile
 */
function getPlayerProfile(username) {
    const player = getOrCreatePlayer(username);
    return {
        colour: savedColour(player.profile_colour),
        daysOld: accountDaysOld(player)
    };
}

// ========== PLAYER IDENTITY OPERATIONS ==========

/** Account name and stored staff role (null if unset) for a swid, or null. */
function getPlayerIdentityAndRole(swid) {
    return db.prepare(`
        SELECT i.username AS username, p.role AS role
        FROM player_identity i LEFT JOIN players p ON p.username = i.username
        WHERE i.swid = ?
    `).get(swid) ?? null;
}

/**
 * The exact username if it exists, else the only username matching it
 * ignoring case; null when there is none or more than one.
 */
function findUsernameNoCase(username) {
    const exact = db.prepare('SELECT username FROM players WHERE username = ?').get(username);
    if (exact) return exact.username;
    const loose = db.prepare('SELECT username FROM players WHERE username = ? COLLATE NOCASE LIMIT 2').all(username);
    return loose.length === 1 ? loose[0].username : null;
}

/** Writes players.role for an exact username; false when there's no such player. */
function setPlayerRole(username, role) {
    return db.prepare('UPDATE players SET role = ? WHERE username = ?').run(role, username).changes > 0;
}

/**
 * Get player info by SWID
 * @param {string} swid - The player's SWID
 * @returns {object|null} { swid, username, displayName } or null if not found
 */
function getPlayerBySwid(swid) {
    const row = db.prepare('SELECT * FROM player_identity WHERE swid = ?').get(swid);
    if (!row) return null;
    
    // Ensure displayName is never empty - fall back through multiple options
    let displayName = row.display_name;
    if (!displayName || displayName.trim() === '') {
        displayName = row.username;
    }
    if (!displayName || displayName.trim() === '') {
        displayName = `Penguin${(swid || 'Unknown').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
    }
    
    return {
        swid: row.swid,
        username: row.username,
        displayName: displayName,
        email: row.email ?? null,
        parentEmail: row.parent_email ?? null
    };
}

/**
 * Get player info by display name
 * @param {string} displayName - The player's display name
 * @returns {object|null} { swid, username, displayName, email, parentEmail } or null if not found
 */
function getPlayerByDisplayName(displayName) {
    // First try exact match on display_name
    let row = db.prepare('SELECT * FROM player_identity WHERE display_name = ? COLLATE NOCASE').get(displayName);
    if (!row) {
        // Fall back to username match
        row = db.prepare('SELECT * FROM player_identity WHERE username = ? COLLATE NOCASE').get(displayName);
    }
    if (!row) return null;
    
    // Ensure displayName is never empty - fall back through multiple options
    let resolvedDisplayName = row.display_name;
    if (!resolvedDisplayName || resolvedDisplayName.trim() === '') {
        resolvedDisplayName = row.username;
    }
    if (!resolvedDisplayName || resolvedDisplayName.trim() === '') {
        resolvedDisplayName = `Penguin${(row.swid || 'Unknown').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
    }
    
    return {
        swid: row.swid,
        username: row.username,
        displayName: resolvedDisplayName,
        email: row.email ?? null,
        parentEmail: row.parent_email ?? null
    };
}

/**
 * Get player info by session ID
 * @param {number} sessionId - The session ID
 * @returns {object|null} { swid, username, displayName } or null if not found
 */
function getPlayerBySessionId(sessionId) {
    const session = db.prepare('SELECT * FROM player_sessions WHERE session_id = ?').get(sessionId);
    if (!session) return null;
    return getPlayerBySwid(session.swid);
}

/**
 * Get multiple players by SWIDs
 * @param {string[]} swids - Array of SWIDs
 * @returns {object[]} Array of player info objects
 */
function getPlayersBySwids(swids) {
    if (!swids || swids.length === 0) return [];
    const placeholders = swids.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM player_identity WHERE swid IN (${placeholders})`).all(...swids);
    return rows.map(row => ({
        swid: row.swid,
        username: row.username,
        displayName: row.display_name || row.username
    }));
}

/**
 * Get multiple players by display names
 * @param {string[]} displayNames - Array of display names
 * @returns {object[]} Array of player info objects
 */
function getPlayersByDisplayNames(displayNames) {
    if (!displayNames || displayNames.length === 0) return [];
    const results = [];
    for (const name of displayNames) {
        const player = getPlayerByDisplayName(name);
        if (player) results.push(player);
    }
    return results;
}

/**
 * Create a new player from SWID
 * @param {string} swid - The player's SWID
 * @returns {string} The generated username
 */
function createPlayerFromSwid(swid) {
    const existing = db.prepare('SELECT username FROM player_identity WHERE swid = ?').get(swid);
    if (existing) return existing.username;
    // Penguin + the swid's first 8 letters and digits. Two swids can share
    // those, so a taken name gets a number: an existing player row must
    // never be handed to a new swid.
    const base = `Penguin${swid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
    let username = base;
    for (let n = 2; db.prepare('SELECT 1 FROM players WHERE username = ?').get(username); n++) username = `${base}${n}`;

    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO player_identity (swid, username, display_name)
        VALUES (?, ?, ?)
    `).run(swid, username, username);

    return username;
}

/** Whether any player has this username, ignoring case. */
function usernameTakenNoCase(username) {
    return !!db.prepare('SELECT 1 FROM players WHERE username = ? COLLATE NOCASE').get(username);
}

/**
 * Update player's display name
 * @param {string} swid - The player's SWID
 * @param {string} displayName - The new display name
 */
/**
 * Whether another player already uses this name as a display name or a
 * username (case-insensitive). getPlayerByDisplayName matches either, so
 * both have to be unique for name lookups to be unambiguous.
 */
function isDisplayNameTaken(displayName, exceptSwid) {
    return !!db.prepare(`SELECT 1 FROM player_identity
        WHERE swid != ? AND (display_name = ? COLLATE NOCASE OR username = ? COLLATE NOCASE) LIMIT 1`)
        .get(exceptSwid, displayName, displayName);
}


/** Returns false (and changes nothing) when the name is empty or another player's. */
function setPlayerDisplayName(swid, displayName) {
    displayName = displayName == null ? displayName : normalizeName(String(displayName));
    // Don't allow empty display names
    if (!displayName || displayName.trim() === '') {
        console.warn(`[DATABASE] Attempted to set empty display name for SWID ${swid}, ignoring`);
        return false;
    }
    if (isDisplayNameTaken(displayName.trim(), swid)) {
        console.warn(`[DATABASE] Display name "${displayName.trim()}" is taken, not set for SWID ${swid}`);
        return false;
    }
    
    const player = getPlayerBySwid(swid);
    if (player) {
        db.prepare('UPDATE player_identity SET display_name = ? WHERE swid = ?').run(displayName.trim(), swid);
    }
    return true;
}

/**
 * Set player password hash
 * @param {string} swid - The player's SWID
 * @param {string} passwordHash - The hashed password
 */
function setPlayerPassword(swid, passwordHash) {
    db.prepare('UPDATE player_identity SET password_hash = ? WHERE swid = ?').run(passwordHash, swid);
}

/**
 * Get player password hash
 * @param {string} swid - The player's SWID
 * @returns {string|null} The password hash or null
 */
function getPlayerPassword(swid) {
    const row = db.prepare('SELECT password_hash FROM player_identity WHERE swid = ?').get(swid);
    return row?.password_hash;
}

/**
 * Store or update email and/or parentEmail on player_identity.
 * Undefined fields are left unchanged; empty strings are stored as null.
 */
function setPlayerEmails(swid, emails: { email?: string | null; parentEmail?: string | null }) {
    const norm = (v: string | null) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
    if (emails.email !== undefined) {
        db.prepare('UPDATE player_identity SET email = ? WHERE swid = ?').run(norm(emails.email), swid);
    }
    if (emails.parentEmail !== undefined) {
        db.prepare('UPDATE player_identity SET parent_email = ? WHERE swid = ?').run(norm(emails.parentEmail), swid);
    }
}

/**
 * Look up a player for password recovery by displayName, username, email, or parentEmail.
 */
function getPlayerByRecoveryLookup(lookupValue: string) {
    const q = typeof lookupValue === 'string' ? lookupValue.trim() : '';
    if (!q) return null;
    const row =
        db.prepare('SELECT * FROM player_identity WHERE display_name = ? COLLATE NOCASE').get(q) ||
        db.prepare('SELECT * FROM player_identity WHERE username = ? COLLATE NOCASE').get(q) ||
        db.prepare('SELECT * FROM player_identity WHERE email = ? COLLATE NOCASE').get(q) ||
        db.prepare('SELECT * FROM player_identity WHERE parent_email = ? COLLATE NOCASE').get(q);
    if (!row) return null;
    return {
        swid: row.swid,
        username: row.username,
        displayName: row.display_name || row.username,
        email: row.email ?? null,
        parentEmail: row.parent_email ?? null
    };
}

/**
 * Create a single-use password reset token for a player.
 * Replaces any older unused tokens for that SWID. Returns the raw token.
 */
function createPasswordResetToken(swid: string, email: string, ttlMinutes = 30) {
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    db.transaction(() => {
        db.prepare('DELETE FROM password_reset_tokens WHERE swid = ? AND used_at IS NULL').run(swid);
        db.prepare(`
            INSERT INTO password_reset_tokens (token_hash, swid, email, expires_at)
            VALUES (?, ?, ?, ?)
        `).run(tokenHash, swid, email, expiresAt);
    })();
    return rawToken;
}

/**
 * Look up an active (unused, unexpired) password reset token.
 */
function getPasswordResetToken(rawToken: string) {
    if (typeof rawToken !== 'string' || !rawToken) return null;
    const row = db.prepare(`
        SELECT t.swid, t.email, t.expires_at, i.username, i.display_name
        FROM password_reset_tokens t
        JOIN player_identity i ON i.swid = t.swid
        WHERE t.token_hash = ? AND t.used_at IS NULL AND datetime(t.expires_at) > datetime('now')
    `).get(hashToken(rawToken));
    if (!row) return null;
    return {
        swid: row.swid,
        email: row.email,
        expiresAt: row.expires_at,
        username: row.username,
        displayName: row.display_name || row.username
    };
}

/**
 * Atomically consume a password reset token, update the account password,
 * and revoke active guest-controller and Mix sessions for that SWID.
 */
function consumePasswordResetToken(rawToken: string, newPasswordHash: string): boolean {
    if (typeof rawToken !== 'string' || !rawToken) return false;
    const tokenHash = hashToken(rawToken);
    return db.transaction(() => {
        const row = db.prepare(`
            SELECT swid FROM password_reset_tokens
            WHERE token_hash = ? AND used_at IS NULL AND datetime(expires_at) > datetime('now')
        `).get(tokenHash);
        if (!row) return false;

        const marked = db.prepare(`
            UPDATE password_reset_tokens
            SET used_at = CURRENT_TIMESTAMP
            WHERE token_hash = ? AND used_at IS NULL AND datetime(expires_at) > datetime('now')
        `).run(tokenHash);
        if (marked.changes === 0) return false;

        db.prepare('UPDATE player_identity SET password_hash = ? WHERE swid = ?').run(newPasswordHash, row.swid);
        db.prepare('DELETE FROM guest_controller_tokens WHERE swid = ?').run(row.swid);
        db.prepare('DELETE FROM mix_user_sessions WHERE swid = ?').run(row.swid);
        db.prepare('DELETE FROM password_reset_tokens WHERE swid = ? AND used_at IS NULL').run(row.swid);
        return true;
    })();
}

/**
 * Delete expired password reset tokens (and used tokens older than 1 day).
 */
function cleanupExpiredPasswordResetTokens() {
    const result = db.prepare(`
        DELETE FROM password_reset_tokens
        WHERE datetime(expires_at) <= datetime('now')
           OR (used_at IS NOT NULL AND datetime(used_at, '+1 day') <= datetime('now'))
    `).run();
    if (result.changes > 0) {
        console.log(`[DATABASE] Cleaned up ${result.changes} expired password reset tokens`);
    }
}

/**
 * Register or update a player session
 * @param {string} swid - The player's SWID
 * @param {number} sessionId - The session ID
 * @param {string} roomName - The room name
 */
// last_activity is SQLite CURRENT_TIMESTAMP text ("YYYY-MM-DD HH:MM:SS",
// UTC), so it's compared with datetime(), never with a JS ISO string. It's
// written when a room is joined and refreshed by the game server's heartbeat
// (/api/internal/sessions-alive, every 10 minutes by default) while the
// connection lasts; the row is deleted when it closes
// (/api/internal/session-ended). The window only catches a close that never
// arrived (a WebAPI restart, a timeout, a crashed game server): it used to be
// 12 hours, which kept such ghosts in the population bars for half a day.
// Three missed heartbeats; SESSION_ONLINE_MINUTES changes it (raise it if
// the game server's heartbeat is slowed or turned off).
const SESSION_ONLINE_MINUTES = /^\d+$/.test(process.env.SESSION_ONLINE_MINUTES ?? '') && Number(process.env.SESSION_ONLINE_MINUTES) > 0
    ? Number(process.env.SESSION_ONLINE_MINUTES) : 30;
const SESSION_ONLINE_WINDOW = `-${SESSION_ONLINE_MINUTES} minutes`;

// A join counts as online once the game server reports its login
// (confirmSession). Until then it counts for a short grace period, so a
// join that never connects (a client that gave up, a failed handshake)
// doesn't leave the player online for the whole window. The grace is long
// enough for a slow connect. Needs the window as the first parameter.
const SESSION_CONNECT_GRACE = '-60 seconds';
const ONLINE_SQL = "last_activity > datetime('now', ?) AND (confirmed = 1 OR created_at > datetime('now', ?))";

function registerPlayerSession(swid, sessionId, roomName, world = null, instanceId = '', clientVersion = null) {
    const player = getPlayerBySwid(swid);
    if (!player) {
        console.log(`[DB] registerPlayerSession: No player found for SWID ${swid}`);
        return;
    }
    
    console.log(`[DB] registerPlayerSession: Registering session ${sessionId} for ${swid} (${player.username}) in room ${roomName}`);
    // A player is in one room at a time. Their earlier joins that never
    // connected stop counting (dated past SESSION_CONNECT_GRACE), so an
    // account can't hold an unconfirmed place in every room against the room
    // cap (countRoomOccupants). They're kept, not deleted: such a join's
    // signed token still works, and if it's used the game server's
    // session-started confirms the row and it counts again. A confirmed join
    // is a live connection and is left alone.
    db.prepare("UPDATE player_sessions SET created_at = datetime('now', '-1 day') WHERE swid = ? AND confirmed = 0 AND session_id != ?").run(swid, sessionId);
    db.prepare(`
        INSERT OR REPLACE INTO player_sessions (session_id, swid, username, room_name, world, instance_id, client_version, last_activity, created_at, confirmed)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
    `).run(sessionId, swid, player.username, roomName, world, instanceId || '', clientVersion);
    console.log(`[DB] registerPlayerSession: Session registered successfully`);
}

/**
 * Get online player SWIDs from a list
 * @param {string[]} swids - Array of SWIDs to check
 * @returns {string[]} Array of online SWIDs
 */
function getOnlinePlayerSwids(swids) {
    if (!swids || swids.length === 0) return [];
    
    const placeholders = swids.map(() => '?').join(',');
    const rows = db.prepare(`
        SELECT DISTINCT swid FROM player_sessions 
        WHERE swid IN (${placeholders}) AND ${ONLINE_SQL}
    `).all(...swids, SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE);
    
    return rows.map(r => r.swid);
}

/**
 * Remove expired sessions
 */
function cleanupExpiredSessions() {
    db.prepare("DELETE FROM player_sessions WHERE last_activity < datetime('now', ?)").run(SESSION_ONLINE_WINDOW);
}

/**
 * The game server's periodic list of its live connections: their confirmed
 * sessions get a fresh last_activity, so a long session doesn't age out of
 * SESSION_ONLINE_WINDOW while the player is still connected. A session the
 * game server stops reporting still ages out. Returns rows refreshed.
 */
function touchConfirmedSessions(sessionIds) {
    const stmt = db.prepare('UPDATE player_sessions SET last_activity = CURRENT_TIMESTAMP WHERE session_id = ? AND confirmed = 1');
    let changed = 0;
    db.transaction(() => { for (const id of sessionIds) changed += stmt.run(id).changes; })();
    return changed;
}

/** The game server saw the login of this join: it is online until the connection closes. */
function confirmSession(sessionId) {
    return db.prepare('UPDATE player_sessions SET confirmed = 1 WHERE session_id = ?').run(sessionId).changes > 0;
}

/** The game server just started, so no connection from before it is still open. */
function clearAllSessions() {
    return db.prepare('DELETE FROM player_sessions').run().changes;
}

/**
 * Delete a specific session
 * @param {number} sessionId - The session ID to delete
 */
function deleteSession(sessionId) {
    db.prepare('DELETE FROM player_sessions WHERE session_id = ?').run(sessionId);
}

/**
 * Get session by session ID
 * @param {number} sessionId - The session ID
 * @returns {object|null} Session data or null
 */
function getSession(sessionId) {
    return db.prepare('SELECT * FROM player_sessions WHERE session_id = ?').get(sessionId);
}

/**
 * Get active session by player SWID
 * @param {string} swid - The player's SWID
 * @returns {object|null} Session data or null if player not online
 */
function getActiveSessionBySwid(swid) {
    const result = db.prepare(`
        SELECT * FROM player_sessions 
        WHERE swid = ? AND ${ONLINE_SQL}
        ORDER BY last_activity DESC
        LIMIT 1
    `).get(swid, SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE);
    console.log(`[DB] getActiveSessionBySwid: Result =`, result);
    return result;
}

/**
 * Update session with world and room info
 * @param {number} sessionId - The session ID
 * @param {string} worldName - The world name
 * @param {string} roomName - The room name
 */
function updateSessionLocation(sessionId, worldName, roomName) {
    db.prepare(`
        UPDATE player_sessions 
        SET world = COALESCE(?, world), room_name = ?, last_activity = CURRENT_TIMESTAMP
        WHERE session_id = ?
    `).run(worldName ?? null, roomName, sessionId);
}

/**
 * Get room population for a world
 * @param {string} worldName - The world name to query
 * @param {string[]} roomNames - List of rooms to check
 * @returns {object[]} Array of room populations
 */
function getRoomPopulationsForWorld(worldName, roomNames) {
    const populations = [];
    for (const roomName of roomNames) {
        const row = db.prepare(`
            SELECT COUNT(DISTINCT swid) AS count FROM player_sessions 
            WHERE COALESCE(world, ?) = ? AND room_name = ? AND ${ONLINE_SQL}
        `).get(DEFAULT_WORLD, worldName, roomName, SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE);
        
        populations.push({
            roomName: roomName,
            count: row?.count || 0
        });
    }
    
    return populations;
}

/**
 * Get room population across all worlds for a specific room
 * @param {string} roomName - The room name
 * @param {string[]} worldNames - List of world names
 * @returns {object[]} Array of world populations
 */
function getRoomPopulationAcrossWorlds(roomName, worldNames) {
    const rows = db.prepare(`
        SELECT COALESCE(world, ?) AS world, COUNT(DISTINCT swid) AS count
        FROM player_sessions 
        WHERE room_name = ? AND ${ONLINE_SQL}
        GROUP BY COALESCE(world, ?)
    `).all(DEFAULT_WORLD, roomName, SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE, DEFAULT_WORLD);
    
    const byWorld = new Map(rows.map(r => [r.world, r.count]));
    return worldNames.map(world => ({
        worldName: world,
        count: byWorld.get(world) ?? 0
    }));
}

/**
 * Get all active sessions count by room
 * @returns {object} Map of room name to player count
 */
function getActiveSessionsByRoom(clientVersion = null) {
    // With a client version, only sessions of that version count (rooms are
    // split by version; sessions from before the split count as the default).
    const rows = clientVersion === null
        ? db.prepare(`
            SELECT room_name, COUNT(*) as count FROM player_sessions
            WHERE ${ONLINE_SQL}
            GROUP BY room_name
        `).all(SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE)
        : db.prepare(`
            SELECT room_name, COUNT(*) as count FROM player_sessions
            WHERE ${ONLINE_SQL} AND COALESCE(client_version, ?) = ?
            GROUP BY room_name
        `).all(SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE, config.content.clientVersion, clientVersion);
    
    const result = {};
    rows.forEach(row => {
        if (row.room_name) {
            result[row.room_name] = row.count;
        }
    });
    return result;
}

/**
 * Players online per world and room, for the caller's client version (rooms
 * are split by version). Players in igloos have the world "Igloo". Sessions
 * from before worlds were stored have no world; they count as the default one.
 * @returns {{world: string, room: string, count: number}[]}
 */
function getActiveSessionsByWorldAndRoom(clientVersion) {
    const rows = db.prepare(`
        SELECT world, room_name AS room, COUNT(DISTINCT swid) AS count FROM player_sessions
        WHERE ${ONLINE_SQL} AND room_name IS NOT NULL AND COALESCE(client_version, ?) = ?
        GROUP BY world, room_name
    `).all(SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE, config.content.clientVersion, clientVersion);
    return rows.map(row => ({ world: row.world || DEFAULT_WORLD, room: row.room, count: row.count }));
}

/**
 * Players online in one game-server room: a world, room and instance (an
 * igloo's owner; '' for public rooms) for one client version. Counts players,
 * not join rows, so a player who joined twice takes one place; excludeSwid
 * leaves out the player asking, so re-joining a room you're in never counts
 * yourself against the cap (utils/roomCap.ts).
 */
function countRoomOccupants(world, roomName, instanceId, clientVersion, excludeSwid = null) {
    const row = db.prepare(`
        SELECT COUNT(DISTINCT swid) AS count FROM player_sessions
        WHERE ${ONLINE_SQL} AND world = ? AND room_name = ? AND COALESCE(instance_id, '') = ?
          AND COALESCE(client_version, ?) = ? AND swid != ?
    `).get(SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE, world, roomName, instanceId || '',
        config.content.clientVersion, clientVersion, excludeSwid ?? '');
    return row?.count ?? 0;
}

/**
 * countRoomOccupants for every public room at once (instance ''), keyed
 * `${world}\n${room}`, for one client version. One query for a whole room
 * list, so the list's length doesn't set the number of queries.
 */
function getPublicRoomOccupancy(clientVersion) {
    const rows = db.prepare(`
        SELECT world, room_name AS room, COUNT(DISTINCT swid) AS count FROM player_sessions
        WHERE ${ONLINE_SQL} AND world IS NOT NULL AND room_name IS NOT NULL
          AND COALESCE(instance_id, '') = '' AND COALESCE(client_version, ?) = ?
        GROUP BY world, room_name
    `).all(SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE, config.content.clientVersion, clientVersion);
    return new Map(rows.map((row) => [`${row.world}\n${row.room}`, row.count]));
}

/**
 * Check if a player identity exists
 */
function playerIdentityExists(swid) {
    const row = db.prepare('SELECT 1 FROM player_identity WHERE swid = ?').get(swid);
    return !!row;
}

/**
 * Get all registered players (for admin purposes)
 */
function getAllPlayers() {
    return db.prepare('SELECT * FROM player_identity ORDER BY created_at DESC').all();
}

// ========== ASSETS OPERATIONS ==========

/**
 * Get player assets
 */
function getPlayerAssets(username) {
    getOrCreatePlayer(username);
    
    const assetsRow = db.prepare('SELECT * FROM player_assets WHERE username = ?').get(username);
    
    // Get mascot XP
    const mascotXP = {};
    const xpRows = db.prepare('SELECT mascot_name, xp_amount FROM mascot_xp WHERE username = ?').all(username);
    xpRows.forEach(row => { mascotXP[row.mascot_name] = row.xp_amount; });

    // Get collectible currencies
    const collectibleCurrencies = {};
    const currencyRows = db.prepare('SELECT currency_type, amount FROM collectible_currencies WHERE username = ?').all(username);
    currencyRows.forEach(row => { collectibleCurrencies[row.currency_type] = row.amount; });

    // Get owned items
    const colourPacks = db.prepare('SELECT colour_pack_id FROM owned_colour_packs WHERE username = ?').all(username).map(r => r.colour_pack_id);
    const decals = db.prepare('SELECT decal_id FROM owned_decals WHERE username = ?').all(username).map(r => r.decal_id);
    const fabrics = db.prepare('SELECT fabric_id FROM owned_fabrics WHERE username = ?').all(username).map(r => r.fabric_id);
    const emotePacks = db.prepare('SELECT emote_pack_id FROM owned_emote_packs WHERE username = ?').all(username).map(r => r.emote_pack_id);
    const sizzleClips = db.prepare('SELECT sizzle_clip_id FROM owned_sizzle_clips WHERE username = ?').all(username).map(r => r.sizzle_clip_id);
    const equipmentTemplates = db.prepare('SELECT template_id FROM owned_equipment_templates WHERE username = ?').all(username).map(r => r.template_id);
    const durables = db.prepare('SELECT durable_id FROM owned_durables WHERE username = ?').all(username).map(r => r.durable_id);
    const tubes = db.prepare('SELECT tube_id FROM owned_tubes WHERE username = ?').all(username).map(r => r.tube_id);
    const musicTracks = db.prepare('SELECT track_id FROM owned_music_tracks WHERE username = ?').all(username).map(r => r.track_id);
    const decorationPurchaseRights = db.prepare('SELECT right_id FROM owned_decoration_purchase_rights WHERE username = ?').all(username).map(r => r.right_id);
    const structurePurchaseRights = db.prepare('SELECT right_id FROM owned_structure_purchase_rights WHERE username = ?').all(username).map(r => r.right_id);
    const assetLists = {};
    for (const row of db.prepare('SELECT list_name, items_json FROM player_asset_lists WHERE username = ?').all(username)) {
        try {
            const items = JSON.parse(row.items_json);
            if (Array.isArray(items)) assetLists[row.list_name] = items;
        } catch {
        }
    }

    return {
        coins: assetsRow?.coins || 1000,
        mascotXP: mascotXP,
        collectibleCurrencies: collectibleCurrencies,
        colourPacks: colourPacks,
        decals: decals,
        fabrics: fabrics,
        emotePacks: emotePacks,
        sizzleClips: sizzleClips,
        equipmentTemplates: equipmentTemplates,
        lots: assetLists.lots ?? [],
        decorations: decorationPurchaseRights,
        structures: structurePurchaseRights,
        musicTracks: musicTracks,
        lighting: assetLists.lighting ?? [],
        durables: durables,
        partySupplies: assetLists.partySupplies ?? [],
        tubes: tubes,
        savedOutfitSlots: assetsRow?.saved_outfit_slots || 0
    };
}

/**
 * Update player coins
 */
function updatePlayerCoins(username, coins) {
    getOrCreatePlayer(username);
    db.prepare('UPDATE player_assets SET coins = ? WHERE username = ?').run(coins, username);
}

/**
 * Add coins to player
 */
function addPlayerCoins(username, amount) {
    getOrCreatePlayer(username);
    db.prepare('UPDATE player_assets SET coins = coins + ? WHERE username = ?').run(amount, username);
    return db.prepare('SELECT coins FROM player_assets WHERE username = ?').get(username).coins;
}

/**
 * Get player coins
 */
function getPlayerCoins(username) {
    getOrCreatePlayer(username);
    const row = db.prepare('SELECT coins FROM player_assets WHERE username = ?').get(username);
    return row?.coins ?? 1000;
}

function getSavedOutfits(username) {
    return db.prepare('SELECT outfit_slot, parts, colour FROM saved_outfits WHERE username = ? ORDER BY outfit_slot').all(username)
        .map(row => ({ outfitSlot: row.outfit_slot, parts: JSON.parse(row.parts), colour: row.colour ?? 0, hasColour: row.colour !== null && row.colour !== undefined }));
}

function saveSavedOutfit(username, outfitSlot, parts, colour = null) {
    const ids = (Array.isArray(parts) ? parts : []).map(Number).filter(n => Number.isFinite(n));
    const colourId = Number.isSafeInteger(colour) ? colour : null;
    db.prepare('INSERT INTO saved_outfits (username, outfit_slot, parts, colour) VALUES (?, ?, ?, ?) ON CONFLICT(username, outfit_slot) DO UPDATE SET parts = excluded.parts, colour = excluded.colour')
        .run(username, Number(outfitSlot), JSON.stringify(ids), colourId);
}

function deleteSavedOutfit(username, outfitSlot) {
    db.prepare('DELETE FROM saved_outfits WHERE username = ? AND outfit_slot = ?').run(username, Number(outfitSlot));
}

function getCFCContribution(username) {
    const row = db.prepare('SELECT coins FROM cfc_donations WHERE username = ?').get(username);
    return row?.coins ?? 0;
}

function addCFCContribution(username, coins) {
    return db.transaction(() => {
        db.prepare('INSERT INTO cfc_donations (username, coins) VALUES (?, ?) ON CONFLICT(username) DO UPDATE SET coins = coins + excluded.coins').run(username, coins);
        db.prepare("INSERT INTO cfc_donation_log (kind, username, coins, total_after) VALUES ('donation', ?, ?, ?)").run(username, coins, getCFCTotal());
        return getCFCContribution(username);
    })();
}

function getCFCTotal() {
    const row = db.prepare('SELECT COALESCE(SUM(coins), 0) AS total FROM cfc_donations').get();
    return row?.total ?? 0;
}

function clearCFCDonations(by = 'server') {
    return db.transaction(() => {
        const total = getCFCTotal();
        db.prepare('DELETE FROM cfc_donations').run();
        db.prepare("INSERT INTO cfc_donation_log (kind, username, coins, total_after) VALUES ('reset', ?, ?, 0)").run(String(by), total);
        return total;
    })();
}

function getCFCSummary() {
    const row = db.prepare('SELECT COALESCE(SUM(coins), 0) AS total, COUNT(*) AS donors FROM cfc_donations WHERE coins > 0').get();
    const reset = db.prepare("SELECT username, coins, at FROM cfc_donation_log WHERE kind = 'reset' ORDER BY id DESC LIMIT 1").get();
    const top = db.prepare(`SELECT d.username, d.coins, i.swid, i.display_name AS displayName FROM cfc_donations d
        LEFT JOIN player_identity i ON i.username = d.username WHERE d.coins > 0 ORDER BY d.coins DESC, d.username LIMIT 10`).all();
    return { total: row?.total ?? 0, donors: row?.donors ?? 0, lastReset: reset ?? null, top };
}

function getCFCLog(page = 0, pageSize = 50, username = null) {
    const where = username ? 'WHERE l.username = ?' : '';
    const args = username ? [username] : [];
    const count = db.prepare(`SELECT COUNT(*) AS n FROM cfc_donation_log l ${where}`).get(...args)?.n ?? 0;
    const rows = db.prepare(`SELECT l.id, l.kind, l.username, l.coins, l.total_after AS totalAfter, l.at, i.swid, i.display_name AS displayName
        FROM cfc_donation_log l LEFT JOIN player_identity i ON i.username = l.username ${where}
        ORDER BY l.id DESC LIMIT ? OFFSET ?`).all(...args, pageSize, page * pageSize);
    return { count, rows };
}

// ========== MASCOT XP OPERATIONS ==========

/**
 * Get mascot XP for a player
 */
function getMascotXP(username) {
    getOrCreatePlayer(username);
    const mascotXP = {};
    const rows = db.prepare('SELECT mascot_name, xp_amount FROM mascot_xp WHERE username = ?').all(username);
    rows.forEach(row => { mascotXP[row.mascot_name] = row.xp_amount; });
    return mascotXP;
}

/**
 * Set mascot XP for a specific mascot
 */
function setMascotXP(username, mascotName, xpAmount) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO mascot_xp (username, mascot_name, xp_amount) VALUES (?, ?, ?)
        ON CONFLICT(username, mascot_name) DO UPDATE SET xp_amount = excluded.xp_amount
    `).run(username, mascotName, xpAmount);
    grantProgressionEquipment(username);
}

function getProgressionLevel(username) {
    const mascotXP = getMascotXP(username);
    let level = 0;
    for (const mascot of config.progressionMascots) {
        const maxLevel = (config.mascotXPThresholds[mascot]?.length ?? 1) - 1;
        level += Math.min(Math.floor((mascotXP[mascot] || 0) / 1_000_000), maxLevel);
    }
    return level;
}

function grantProgressionEquipment(username) {
    getOrCreatePlayer(username);
    const level = getProgressionLevel(username);
    return inTransaction(() => {
        const granted = [];
        for (const unlock of config.progressionUnlockEquipment) {
            if (unlock.Level > level) continue;
            const claimed = db.prepare('INSERT OR IGNORE INTO progression_equipment_grants (username, level) VALUES (?, ?)').run(username, unlock.Level);
            if (claimed.changes !== 1) continue;
            const owned = new Set(getEquipment(username).map(e => e.definitionId));
            for (const item of unlock.equipmentInstances) {
                addEquipmentTemplate(username, item.definitionId);
                if (owned.has(item.definitionId)) continue;
                granted.push(addEquipmentInstance(username, item.definitionId, item.parts || []));
                owned.add(item.definitionId);
            }
        }
        return granted;
    });
}

/**
 * Add XP to a mascot
 */
function addMascotXP(username, mascotName, xpToAdd) {
    getOrCreatePlayer(username);
    const current = db.prepare('SELECT xp_amount FROM mascot_xp WHERE username = ? AND mascot_name = ?').get(username, mascotName);
    const newAmount = (current?.xp_amount || 0) + xpToAdd;
    setMascotXP(username, mascotName, newAmount);
    return newAmount;
}

// ========== OWNED ITEMS OPERATIONS ==========

function addEquipmentTemplate(username, templateId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_equipment_templates (username, template_id) VALUES (?, ?)').run(username, templateId);
}

function addDurable(username, durableId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_durables (username, durable_id) VALUES (?, ?)').run(username, durableId);
}

function addEmotePack(username, emotePackId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_emote_packs (username, emote_pack_id) VALUES (?, ?)').run(username, String(emotePackId));
}

function hasEmotePack(username, emotePackId) {
    return !!db.prepare('SELECT 1 FROM owned_emote_packs WHERE username = ? AND emote_pack_id = ?').get(username, String(emotePackId));
}

function addColourPack(username, colourPackId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_colour_packs (username, colour_pack_id) VALUES (?, ?)').run(username, colourPackId);
}

function addDecal(username, decalId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_decals (username, decal_id) VALUES (?, ?)').run(username, decalId);
}

function addFabric(username, fabricId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_fabrics (username, fabric_id) VALUES (?, ?)').run(username, fabricId);
}

function addSizzleClip(username, sizzleClipId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_sizzle_clips (username, sizzle_clip_id) VALUES (?, ?)').run(username, sizzleClipId);
}

function addTube(username, tubeId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_tubes (username, tube_id) VALUES (?, ?)').run(username, tubeId);
}

function addMusicTrack(username, trackId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_music_tracks (username, track_id) VALUES (?, ?)').run(username, trackId);
}

function addDecorationPurchaseRight(username, rightId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_decoration_purchase_rights (username, right_id) VALUES (?, ?)').run(username, rightId);
}

function addStructurePurchaseRight(username, rightId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO owned_structure_purchase_rights (username, right_id) VALUES (?, ?)').run(username, rightId);
}

function setEquippedTube(username, tubeId) {
    getOrCreatePlayer(username);
    db.prepare('UPDATE players SET equipped_tube = ? WHERE username = ?').run(tubeId, username);
}

function getEquippedTube(username) {
    const row = db.prepare('SELECT equipped_tube FROM players WHERE username = ?').get(username);
    return row?.equipped_tube ?? 0;
}

function addCollectibleCurrency(username, currencyType, amount) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO collectible_currencies (username, currency_type, amount) VALUES (?, ?, ?)
        ON CONFLICT(username, currency_type) DO UPDATE SET amount = amount + excluded.amount
    `).run(username, currencyType, amount);
}

// ========== QUEST OPERATIONS ==========

/**
 * Get all quests for a player
 */
function getQuests(username) {
    getOrCreatePlayer(username);
    const questRows = db.prepare('SELECT * FROM quests WHERE username = ?').all(username);
    
    return questRows.map(q => {
        // Get completed objectives for this quest
        const objectives = db.prepare('SELECT objective_id FROM quest_objectives WHERE username = ? AND quest_id = ?')
            .all(username, q.quest_id)
            .map(o => o.objective_id);
        
        return {
            questId: q.quest_id,
            status: q.status,
            completedObjectives: objectives,
            timesCompleted: q.times_completed,
            unlockTime: q.unlock_time,
            completedTime: q.completed_time
        };
    });
}

/**
 * Get or create a quest for a player
 */
function getOrCreateQuest(username, questId) {
    getOrCreatePlayer(username);
    const existing = db.prepare('SELECT * FROM quests WHERE username = ? AND quest_id = ?').get(username, questId);
    
    if (existing) {
        const objectives = db.prepare('SELECT objective_id FROM quest_objectives WHERE username = ? AND quest_id = ?')
            .all(username, questId)
            .map(o => o.objective_id);
        return {
            questId: existing.quest_id,
            status: existing.status,
            completedObjectives: objectives,
            timesCompleted: existing.times_completed,
            unlockTime: existing.unlock_time,
            completedTime: existing.completed_time
        };
    }

    db.prepare(`
        INSERT INTO quests (username, quest_id, status, times_completed) VALUES (?, ?, 0, 0)
    `).run(username, questId);

    return {
        questId: questId,
        status: 0,
        completedObjectives: [],
        timesCompleted: 0,
        unlockTime: null,
        completedTime: null
    };
}

/**
 * Update quest status
 */
function updateQuestStatus(username, questId, status, timesCompleted = null, completedTime = null) {
    getOrCreateQuest(username, questId);
    
    if (timesCompleted !== null && completedTime !== null) {
        db.prepare(`
            UPDATE quests SET status = ?, times_completed = ?, completed_time = ? WHERE username = ? AND quest_id = ?
        `).run(status, timesCompleted, completedTime, username, questId);
    } else if (timesCompleted !== null) {
        db.prepare(`
            UPDATE quests SET status = ?, times_completed = ? WHERE username = ? AND quest_id = ?
        `).run(status, timesCompleted, username, questId);
    } else {
        db.prepare('UPDATE quests SET status = ? WHERE username = ? AND quest_id = ?').run(status, username, questId);
    }
}

/**
 * Add completed objective to a quest
 */
function addQuestObjective(username, questId, objectiveId) {
    getOrCreateQuest(username, questId);
    db.prepare('INSERT OR IGNORE INTO quest_objectives (username, quest_id, objective_id) VALUES (?, ?, ?)').run(username, questId, objectiveId);
}

/**
 * Clear quest objectives (for replaying)
 */
function clearQuestObjectives(username, questId) {
    db.prepare('DELETE FROM quest_objectives WHERE username = ? AND quest_id = ?').run(username, questId);
}

/**
 * Suspend all active quests except one
 */
function suspendOtherQuests(username, exceptQuestId) {
    db.prepare('UPDATE quests SET status = 2 WHERE username = ? AND quest_id != ? AND status = 1').run(username, exceptQuestId);
}

// ========== DAILY TASK OPERATIONS ==========

/**
 * Get all daily tasks for a player
 */
// Daily task progress belongs to a day: whole UTC days since the epoch,
// the same value the game server uses (smartfox-server/src/daily-tasks.ts).
// Rows from earlier days are ignored and overwritten.
function currentTaskDay(now = Date.now()) {
    return Math.floor(now / 86400000);
}

function getDailyTasks(username) {
    getOrCreatePlayer(username);
    const day = currentTaskDay();
    const rows = db.prepare('SELECT * FROM daily_tasks WHERE username = ? AND day = ?').all(username, day);
    const progress = new Map(rows.map(t => [t.task_id, {
        taskId: t.task_id,
        counter: t.counter,
        day: t.day,
        claimed: t.claimed === 1
    }]));
    // Community tasks: everyone's shared counter, with this player's own
    // claimed flag.
    for (const c of db.prepare('SELECT * FROM community_tasks WHERE day = ?').all(day)) {
        const own = progress.get(c.task_id);
        progress.set(c.task_id, { taskId: c.task_id, counter: c.counter, day, claimed: own?.claimed ?? false });
    }
    return [...progress.values()];
}

/**
 * Get or create a daily task
 */
function getOrCreateDailyTask(username, taskId) {
    getOrCreatePlayer(username);
    const existing = db.prepare('SELECT * FROM daily_tasks WHERE username = ? AND task_id = ?').get(username, taskId);
    
    if (existing) {
        return {
            taskId: existing.task_id,
            counter: existing.counter,
            day: existing.day,
            claimed: existing.claimed === 1
        };
    }

    db.prepare('INSERT INTO daily_tasks (username, task_id, counter, day, claimed) VALUES (?, ?, 0, ?, 0)')
        .run(username, taskId, Date.now());

    return { taskId, counter: 0, day: Date.now(), claimed: false };
}

/**
 * Update daily task
 */
function updateDailyTask(username, taskId, counter = null, day = null, claimed = null) {
    getOrCreateDailyTask(username, taskId);
    
    const updates = [];
    const params = [];
    
    if (counter !== null) { updates.push('counter = ?'); params.push(counter); }
    if (day !== null) { updates.push('day = ?'); params.push(day); }
    if (claimed !== null) { updates.push('claimed = ?'); params.push(claimed ? 1 : 0); }
    
    if (updates.length > 0) {
        params.push(username, taskId);
        db.prepare(`UPDATE daily_tasks SET ${updates.join(', ')} WHERE username = ? AND task_id = ?`).run(...params);
    }
}

// Sets a task's counter for a day (from the game server). A row left from
// an earlier day starts over, unclaimed.
function setDailyTaskCounter(username, taskId, counter, day) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO daily_tasks (username, task_id, counter, day, claimed) VALUES (?, ?, ?, ?, 0)
        ON CONFLICT(username, task_id) DO UPDATE SET
            counter = excluded.counter,
            claimed = CASE WHEN daily_tasks.day = excluded.day THEN daily_tasks.claimed ELSE 0 END,
            day = excluded.day
    `).run(username, taskId, counter, day);
}

function getCommunityTaskCounter(taskId, day = currentTaskDay()) {
    const row = db.prepare('SELECT counter FROM community_tasks WHERE task_id = ? AND day = ?').get(taskId, day);
    return row ? row.counter : 0;
}

function setCommunityTaskCounter(taskId, counter, day) {
    db.prepare(`
        INSERT INTO community_tasks (task_id, counter, day) VALUES (?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET counter = excluded.counter, day = excluded.day
    `).run(taskId, counter, day);
}

// Today's row for one task, or null.
function getTodaysDailyTask(username, taskId) {
    const row = db.prepare('SELECT * FROM daily_tasks WHERE username = ? AND task_id = ? AND day = ?').get(username, taskId, currentTaskDay());
    return row ? { taskId: row.task_id, counter: row.counter, day: row.day, claimed: row.claimed === 1 } : null;
}

// Marks today's row claimed. Returns false if it was already claimed or
// doesn't exist, so a reward is paid once.
function claimTodaysDailyTask(username, taskId) {
    // Community tasks have no counter row for the player until claimed.
    db.prepare('INSERT OR IGNORE INTO daily_tasks (username, task_id, counter, day, claimed) VALUES (?, ?, 0, ?, 0)').run(username, taskId, currentTaskDay());
    db.prepare('UPDATE daily_tasks SET counter = 0, claimed = 0, day = ? WHERE username = ? AND task_id = ? AND day != ?').run(currentTaskDay(), username, taskId, currentTaskDay());
    const info = db.prepare('UPDATE daily_tasks SET claimed = 1 WHERE username = ? AND task_id = ? AND day = ? AND claimed = 0').run(username, taskId, currentTaskDay());
    return info.changes === 1;
}

// ========== TUTORIAL OPERATIONS ==========

/**
 * Get tutorial data for a player
 */
function getTutorialData(username) {
    getOrCreatePlayer(username);
    const row = db.prepare('SELECT tutorial_data FROM tutorial_progress WHERE username = ?').get(username);
    if (row) {
        return JSON.parse(row.tutorial_data);
    }
    return new Array(16).fill(-1);
}

/**
 * Set tutorial data
 */
function setTutorialData(username, tutorialData) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO tutorial_progress (username, tutorial_data) VALUES (?, ?)
        ON CONFLICT(username) DO UPDATE SET tutorial_data = excluded.tutorial_data
    `).run(username, JSON.stringify(tutorialData));
}

/**
 * Mark a tutorial as complete
 */
function completeTutorial(username, tutorialId) {
    const data = getTutorialData(username);
    const byteIndex = Math.floor(tutorialId / 8);
    const bitIndex = tutorialId % 8;
    if (byteIndex < data.length) {
        data[byteIndex] |= (1 << bitIndex);
        setTutorialData(username, data);
    }
}

// ========== BREADCRUMB OPERATIONS ==========

/**
 * Get breadcrumbs for a player
 */
function getBreadcrumbs(username) {
    getOrCreatePlayer(username);
    const rows = db.prepare('SELECT breadcrumb_id FROM breadcrumbs WHERE username = ?').all(username);
    return rows.map(r => r.breadcrumb_id);
}

/**
 * Add a breadcrumb
 */
function addBreadcrumb(username, breadcrumbId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO breadcrumbs (username, breadcrumb_id) VALUES (?, ?)').run(username, breadcrumbId);
}

/**
 * Remove breadcrumbs
 */
function removeBreadcrumbs(username, breadcrumbIds) {
    getOrCreatePlayer(username);
    const placeholders = breadcrumbIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM breadcrumbs WHERE username = ? AND breadcrumb_id IN (${placeholders})`).run(username, ...breadcrumbIds);
}

// ========== OUTFIT OPERATIONS ==========

/**
 * Get equipped outfit (equipment IDs)
 */
function getOutfit(username) {
    getOrCreatePlayer(username);
    const rows = db.prepare('SELECT equipment_id FROM outfit WHERE username = ?').all(username);
    return rows.map(r => r.equipment_id);
}

/**
 * Set outfit (replace all equipped items)
 */
function setOutfit(username, equipmentIds) {
    getOrCreatePlayer(username);
    
    // Clear existing outfit
    db.prepare('DELETE FROM outfit WHERE username = ?').run(username);
    
    // Insert new outfit items
    const insert = db.prepare('INSERT INTO outfit (username, equipment_id) VALUES (?, ?)');
    equipmentIds.forEach(id => insert.run(username, id));
}

// ========== EQUIPMENT OPERATIONS ==========

/**
 * Get all equipment for a player
 */
function getEquipment(username) {
    getOrCreatePlayer(username);
    const rows = db.prepare('SELECT * FROM equipment WHERE username = ?').all(username);
    return rows.map(e => ({
        equipmentId: e.equipment_id,
        dateTimeCreated: e.date_time_created,
        definitionId: e.definition_id,
        parts: JSON.parse(e.parts_json)
    }));
}

/**
 * Get a single equipment item
 */
function getEquipmentById(username, equipmentId) {
    const row = db.prepare('SELECT * FROM equipment WHERE username = ? AND equipment_id = ?').get(username, equipmentId);
    if (!row) return null;
    return {
        equipmentId: row.equipment_id,
        dateTimeCreated: row.date_time_created,
        definitionId: row.definition_id,
        parts: JSON.parse(row.parts_json)
    };
}

/**
 * Create or update equipment
 */
// Inserts, or updates the player's own item with that id. Returns false
// (and changes nothing) when the id belongs to another player.
function saveEquipment(username, equipment) {
    getOrCreatePlayer(username);
    return db.prepare(`
        INSERT INTO equipment (equipment_id, username, date_time_created, definition_id, parts_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(equipment_id) DO UPDATE SET
            date_time_created = excluded.date_time_created,
            definition_id = excluded.definition_id,
            parts_json = excluded.parts_json
        WHERE equipment.username = excluded.username
    `).run(
        equipment.equipmentId,
        username,
        equipment.dateTimeCreated,
        equipment.definitionId,
        JSON.stringify(equipment.parts || [])
    ).changes === 1;
}

/**
 * Creates a new equipment item for the player (the database assigns the id)
 * and returns it in the client's CustomEquipment shape.
 */
function addEquipmentInstance(username, definitionId, parts = []) {
    getOrCreatePlayer(username);
    const dateTimeCreated = Date.now();
    const result = db.prepare(`
        INSERT INTO equipment (username, date_time_created, definition_id, parts_json)
        VALUES (?, ?, ?, ?)
    `).run(username, dateTimeCreated, definitionId, JSON.stringify(parts));
    return { equipmentId: Number(result.lastInsertRowid), dateTimeCreated, definitionId, parts };
}

/**
 * Delete equipment
 */
function deleteEquipment(username, equipmentId) {
    db.prepare('DELETE FROM equipment WHERE username = ? AND equipment_id = ?').run(username, equipmentId);
}

// ========== ONCE-A-DAY CLAIMS ==========

// Records today's claim of `kind`; false if it was already claimed today.
function claimDaily(username, kind) {
    const day = currentTaskDay();
    const info = db.prepare(`
        INSERT INTO daily_claims (username, kind, day) VALUES (?, ?, ?)
        ON CONFLICT(username, kind) DO UPDATE SET day = excluded.day WHERE daily_claims.day < excluded.day
    `).run(username, kind, day);
    return info.changes === 1;
}

// ========== ROOM COLLECTIBLES ==========

function getRoomCollectedAt(username, room, path) {
    const row = db.prepare('SELECT collected_at FROM room_collectibles WHERE username = ? AND room = ? AND path = ?').get(username, room, path);
    return row ? row.collected_at : null;
}

// Everything this player has collected in a room: { path: collected_at }.
// The client hides each one until its respawn time (CollectibleController).
function getRoomCollected(username, room) {
    const out = {};
    for (const row of db.prepare('SELECT path, collected_at FROM room_collectibles WHERE username = ? AND room = ?').all(username, room)) {
        out[row.path] = row.collected_at;
    }
    return out;
}

function setRoomCollectedAt(username, room, path, at) {
    db.prepare(`
        INSERT INTO room_collectibles (username, room, path, collected_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(username, room, path) DO UPDATE SET collected_at = excluded.collected_at
    `).run(username, room, path, at);
}
// Everything this player has collected in a room: { path: collected_at }.
// The client hides each one until its respawn time (CollectibleController).
function getRoomCollected(username, room) {
    const out = {};
    for (const row of db.prepare('SELECT path, collected_at FROM room_collectibles WHERE username = ? AND room = ?').all(username, room)) {
        out[row.path] = row.collected_at;
    }
    return out;
}
// ========== CLAIMED REWARDS OPERATIONS ==========

/**
 * Get claimed reward IDs
 */
function getClaimedRewards(username) {
    getOrCreatePlayer(username);
    const rows = db.prepare('SELECT reward_id FROM claimed_rewards WHERE username = ?').all(username);
    return rows.map(r => r.reward_id);
}

/**
 * Add claimed reward
 */
function addClaimedReward(username, rewardId) {
    getOrCreatePlayer(username);
    db.prepare('INSERT OR IGNORE INTO claimed_rewards (username, reward_id) VALUES (?, ?)').run(username, rewardId);
}

// ========== DAILY SPIN OPERATIONS ==========

/**
 * Get daily spin data
 */
function getDailySpinData(username) {
    getOrCreatePlayer(username);
    const row = db.prepare('SELECT * FROM daily_spin_data WHERE username = ?').get(username);
    
    if (!row) {
        return {
            currentChestId: 0,
            numChestsReceivedOfCurrentChestId: 0,
            numPunchesOnCurrentChest: 0,
            timeOfLastSpinInMilliseconds: 0,
            numSpinsSinceReceivedChest: 0
        };
    }
    
    return {
        currentChestId: row.current_chest_id,
        numChestsReceivedOfCurrentChestId: row.num_chests_received,
        numPunchesOnCurrentChest: row.num_punches,
        timeOfLastSpinInMilliseconds: row.time_of_last_spin,
        numSpinsSinceReceivedChest: row.num_spins_since_chest
    };
}

/**
 * Save daily spin data
 */
function saveDailySpinData(username, spinData) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO daily_spin_data (username, current_chest_id, num_chests_received, num_punches, time_of_last_spin, num_spins_since_chest)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET
            current_chest_id = excluded.current_chest_id,
            num_chests_received = excluded.num_chests_received,
            num_punches = excluded.num_punches,
            time_of_last_spin = excluded.time_of_last_spin,
            num_spins_since_chest = excluded.num_spins_since_chest
    `).run(
        username,
        spinData.currentChestId || 0,
        spinData.numChestsReceivedOfCurrentChestId || 0,
        spinData.numPunchesOnCurrentChest || 0,
        spinData.timeOfLastSpinInMilliseconds || 0,
        spinData.numSpinsSinceReceivedChest || 0
    );
}

/**
 * Whether the player has had the first-time daily spin. Kept out of
 * getDailySpinData, which goes to the client as-is.
 */
function hasHadFirstSpin(username) {
    const row = db.prepare('SELECT first_spin_done, time_of_last_spin, num_punches, num_chests_received, current_chest_id, num_spins_since_chest FROM daily_spin_data WHERE username = ?').get(username);
    if (!row) return false;
    return row.first_spin_done === 1 || row.time_of_last_spin > 0 || row.num_punches > 0 ||
        row.num_chests_received > 0 || row.current_chest_id > 0 || row.num_spins_since_chest > 0;
}

function markFirstSpinDone(username) {
    db.prepare('UPDATE daily_spin_data SET first_spin_done = 1 WHERE username = ?').run(username);
}

// ========== CATALOG SUBMISSION OPERATIONS ==========

/**
 * Get all catalog submissions (optionally filtered by theme)
 */
function getCatalogSubmissions(themeId = null) {
    let query = 'SELECT * FROM catalog_submissions';
    let params = [];
    
    if (themeId !== null && themeId !== 0) {
        query += ' WHERE scheduled_theme_challenge_id = ?';
        params.push(themeId);
    }
    
    const rows = db.prepare(query).all(...params);
    return rows.map(s => ({
        clothingCatalogItemId: s.clothing_catalog_item_id,
        creatorName: s.creator_name,
        cost: s.cost,
        numberSold: s.number_sold,
        scheduledThemeChallengeId: s.scheduled_theme_challenge_id,
        dateSubmitted: s.date_submitted,
        equipment: JSON.parse(s.equipment_json)
    }));
}

/**
 * Get catalog submissions for a specific player
 */
function getPlayerCatalogSubmissions(username) {
    const rows = db.prepare('SELECT * FROM catalog_submissions WHERE username = ?').all(username);
    return rows.map(s => ({
        clothingCatalogItemId: s.clothing_catalog_item_id,
        creatorName: s.creator_name,
        cost: s.cost,
        numberSold: s.number_sold,
        scheduledThemeChallengeId: s.scheduled_theme_challenge_id,
        dateSubmitted: s.date_submitted,
        equipment: JSON.parse(s.equipment_json)
    }));
}

/**
 * Add catalog submission
 */
function addCatalogSubmission(username, submission) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO catalog_submissions (clothing_catalog_item_id, username, creator_name, cost, number_sold, scheduled_theme_challenge_id, date_submitted, equipment_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        submission.clothingCatalogItemId,
        username,
        submission.creatorName,
        submission.cost || 100,
        submission.numberSold || 0,
        submission.scheduledThemeChallengeId || 0,
        submission.dateSubmitted,
        JSON.stringify(submission.equipment)
    );
}

/**
 * Record a purchase and bump the item's sold counter
 */
function recordCatalogPurchase(username, clothingCatalogItemId, equipmentId) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT OR REPLACE INTO catalog_purchases (username, clothing_catalog_item_id, equipment_id, date_purchased)
        VALUES (?, ?, ?, ?)
    `).run(username, clothingCatalogItemId, equipmentId, Date.now());
    db.prepare('UPDATE catalog_submissions SET number_sold = number_sold + 1 WHERE clothing_catalog_item_id = ?')
        .run(clothingCatalogItemId);
}

/**
 * Map of clothingCatalogItemId -> buyer's equipmentId for one player
 */
function getCatalogPurchases(username) {
    const rows = db.prepare('SELECT clothing_catalog_item_id, equipment_id FROM catalog_purchases WHERE username = ?').all(username);
    const map = {};
    rows.forEach(r => { map[r.clothing_catalog_item_id] = r.equipment_id; });
    return map;
}

// ========== CONSUMABLE INVENTORY OPERATIONS ==========

/**
 * Get consumable inventory
 */
function getConsumableInventory(username) {
    getOrCreatePlayer(username);
    const rows = db.prepare('SELECT * FROM consumable_inventory WHERE username = ?').all(username);
    const inventoryMap = {};
    rows.forEach(r => {
        inventoryMap[r.consumable_type] = {
            itemCount: r.item_count,
            partialCount: r.partial_count
        };
    });
    return { inventoryMap };
}

/**
 * Update consumable inventory
 */
function updateConsumable(username, consumableType, itemCount, partialCount = 0) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO consumable_inventory (username, consumable_type, item_count, partial_count)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(username, consumable_type) DO UPDATE SET
            item_count = excluded.item_count,
            partial_count = excluded.partial_count
    `).run(username, consumableType, itemCount, partialCount);
}

/**
 * Add consumable to inventory
 */
function addConsumable(username, consumableType, count) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO consumable_inventory (username, consumable_type, item_count, partial_count)
        VALUES (?, ?, ?, 0)
        ON CONFLICT(username, consumable_type) DO UPDATE SET item_count = item_count + ?
    `).run(username, consumableType, count, count);
}

// ========== IGLOO OPERATIONS ==========

/**
 * Get igloo data for a player
 */
function getIglooData(username) {
    getOrCreatePlayer(username);
    const row = db.prepare('SELECT * FROM igloo_data WHERE username = ?').get(username);
    
    if (!row) {
        // Return default igloo data
        return {
            visibility: 2,
            activeLayoutId: null,
            activeLayout: null,
            maxIglooLayouts: 3
        };
    }
    
    // Get the active layout if there is one
    let activeLayout = null;
    if (row.active_layout_id) {
        activeLayout = getIglooLayout(username, row.active_layout_id);
    }
    
    return {
        visibility: row.visibility,
        activeLayoutId: row.active_layout_id,
        activeLayout: activeLayout,
        maxIglooLayouts: row.max_igloo_layouts
    };
}

/**
 * Save igloo data for a player
 */
function saveIglooData(username, iglooData) {
    getOrCreatePlayer(username);
    db.prepare(`
        INSERT INTO igloo_data (username, visibility, active_layout_id, max_igloo_layouts)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET
            visibility = excluded.visibility,
            active_layout_id = excluded.active_layout_id,
            max_igloo_layouts = excluded.max_igloo_layouts
    `).run(
        username,
        iglooData.visibility !== undefined ? iglooData.visibility : 2,
        iglooData.activeLayoutId || null,
        iglooData.maxIglooLayouts || 3
    );
}

/**
 * Get all igloo layouts for a player
 */
function getIglooLayouts(username) {
    getOrCreatePlayer(username);
    const rows = db.prepare('SELECT * FROM igloo_layouts WHERE username = ?').all(username);
    
    return rows.map(row => ({
        layoutId: row.layout_id,
        name: row.name,
        zoneId: row.zone_id,
        lightingId: row.lighting_id,
        musicId: row.music_id,
        extraInfo: JSON.parse(row.extra_info_json || '{}'),
        decorationsLayout: JSON.parse(row.decorations_layout_json || '[]'),
        createdDate: row.created_date,
        lastModifiedDate: row.last_modified_date,
        memberOnly: row.member_only === 1
    }));
}

/**
 * Get a specific igloo layout
 */
function getIglooLayout(username, layoutId) {
    const row = db.prepare('SELECT * FROM igloo_layouts WHERE username = ? AND layout_id = ?').get(username, layoutId);
    
    if (!row) return null;
    
    return {
        layoutId: row.layout_id,
        name: row.name,
        zoneId: row.zone_id,
        lightingId: row.lighting_id,
        musicId: row.music_id,
        extraInfo: JSON.parse(row.extra_info_json || '{}'),
        decorationsLayout: JSON.parse(row.decorations_layout_json || '[]'),
        createdDate: row.created_date,
        lastModifiedDate: row.last_modified_date,
        memberOnly: row.member_only === 1
    };
}

/**
 * Save an igloo layout
 */
// Inserts, or updates the player's own layout with that id. Returns false
// (and changes nothing) when the id is another player's layout.
function saveIglooLayout(username, layout) {
    getOrCreatePlayer(username);
    return db.prepare(`
        INSERT INTO igloo_layouts (layout_id, username, name, zone_id, lighting_id, music_id, extra_info_json, decorations_layout_json, created_date, last_modified_date, member_only)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(layout_id) DO UPDATE SET
            name = excluded.name,
            zone_id = excluded.zone_id,
            lighting_id = excluded.lighting_id,
            music_id = excluded.music_id,
            extra_info_json = excluded.extra_info_json,
            decorations_layout_json = excluded.decorations_layout_json,
            last_modified_date = excluded.last_modified_date,
            member_only = excluded.member_only
        WHERE igloo_layouts.username = excluded.username
    `).run(
        layout.layoutId,
        username,
        layout.name || 'My Igloo',
        layout.zoneId || 'DefaultIgloo',
        layout.lightingId || 0,
        layout.musicId || 0,
        JSON.stringify(layout.extraInfo || {}),
        JSON.stringify(layout.decorationsLayout || []),
        layout.createdDate || Date.now(),
        layout.lastModifiedDate || Date.now(),
        layout.memberOnly !== false ? 1 : 0
    ).changes === 1;
}

/**
 * Delete an igloo layout
 */
function deleteIglooLayout(username, layoutId) {
    db.prepare('DELETE FROM igloo_layouts WHERE username = ? AND layout_id = ?').run(username, layoutId);
    
    // If this was the active layout, clear it
    const iglooData = getIglooData(username);
    if (iglooData.activeLayoutId === layoutId) {
        db.prepare('UPDATE igloo_data SET active_layout_id = NULL WHERE username = ?').run(username);
    }
}

/**
 * Get decoration inventory for a player
 */
function getDecorationInventory(username) {
    getOrCreatePlayer(username);
    const rows = db.prepare('SELECT * FROM decoration_inventory WHERE username = ? ORDER BY id').all(username);
    
    // One item per decoration. A plain decoration's custom_id is NULL, and
    // SQLite's UNIQUE treats NULLs as different, so addDecoration used to add
    // a row per purchase instead of raising the count. The client builds a
    // Dictionary from this list (DecorationInventoryService), and a repeated
    // decoration threw there and lost the whole inventory.
    const byKey = new Map();
    for (const row of rows) {
        const key = `${row.definition_id}:${row.type}:${row.custom_id ?? ''}`;
        const item = byKey.get(key);
        if (item) {
            item.count += row.count;
        } else {
            byKey.set(key, {
                decorationId: {
                    definitionId: row.definition_id,
                    type: row.type,
                    customId: row.custom_id
                },
                count: row.count
            });
        }
    }
    return { items: [...byKey.values()] };
}

/**
 * Add decoration to inventory
 */
function addDecoration(username, decorationId, count = 1) {
    getOrCreatePlayer(username);
    
    const customId = decorationId.customId !== null && decorationId.customId !== undefined ? decorationId.customId : null;
    
    // ON CONFLICT never fires for a NULL custom_id (NULLs aren't equal under
    // UNIQUE), so match with IS, and fold any rows that piled up that way
    // back into one.
    db.transaction(() => {
        const match = 'username = ? AND definition_id = ? AND type = ? AND custom_id IS ?';
        const args = [username, decorationId.definitionId, decorationId.type, customId];
        const have = db.prepare(`SELECT COALESCE(SUM(count), 0) AS total FROM decoration_inventory WHERE ${match}`).get(...args).total;
        db.prepare(`DELETE FROM decoration_inventory WHERE ${match}`).run(...args);
        db.prepare('INSERT INTO decoration_inventory (username, definition_id, type, custom_id, count) VALUES (?, ?, ?, ?, ?)')
            .run(username, decorationId.definitionId, decorationId.type, customId, have + count);
    })();
}

/**
 * Delete decoration from inventory
 */
function deleteDecoration(username, decorationIdStr) {
    const parts = decorationIdStr.split(':');
    const definitionId = parseInt(parts[0]);
    const type = parseInt(parts[1]);
    const customId = parts.length > 2 ? parseInt(parts[2]) : null;
    
    if (customId !== null) {
        db.prepare('DELETE FROM decoration_inventory WHERE username = ? AND definition_id = ? AND type = ? AND custom_id = ?')
            .run(username, definitionId, type, customId);
    } else {
        db.prepare('DELETE FROM decoration_inventory WHERE username = ? AND definition_id = ? AND type = ? AND custom_id IS NULL')
            .run(username, definitionId, type);
    }
}

/**
 * Get friends' igloos (placeholder - returns empty for now; the client lists
 * friends' igloos from the friends list and asks for their populations)
 */
function getFriendsIgloos(username, language) {
    return [];
}

/**
 * Players now inside each igloo, by owner swid (an igloo's instance id).
 * Counts only the joins the game server confirmed, in the viewer's client
 * version (rooms are split by version).
 * @returns {Map<string, number>}
 */
function getIglooPopulations(clientVersion = null) {
    const rows = db.prepare(`
        SELECT instance_id, COUNT(DISTINCT swid) AS count FROM player_sessions
        WHERE world = 'Igloo' AND instance_id != '' AND ${ONLINE_SQL}
          AND (? IS NULL OR COALESCE(client_version, ?) = ?)
        GROUP BY instance_id
    `).all(SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE, clientVersion, config.content.clientVersion, clientVersion);
    return new Map(rows.map((r) => [r.instance_id, r.count]));
}

/**
 * Public igloos, busiest first; then the empty ones, most recently decorated
 * first, so the list isn't empty whenever nobody happens to be in an igloo.
 * @param {string} exceptSwid - The player asking, whose own igloo is left out
 * @returns {{ swid: string, username: string, displayName: string, count: number }[]}
 */
function getPopularIgloos(clientVersion = null, exceptSwid = '', limit = 50) {
    return db.prepare(`
        SELECT i.swid AS swid, i.username AS username, i.display_name AS displayName,
            (SELECT COUNT(*) FROM player_sessions s
             WHERE s.world = 'Igloo' AND s.instance_id = i.swid
               AND ${ONLINE_SQL.replaceAll('last_activity', 's.last_activity').replaceAll('confirmed', 's.confirmed').replaceAll('created_at', 's.created_at')}
               AND (? IS NULL OR COALESCE(s.client_version, ?) = ?)) AS count,
            COALESCE(l.last_modified_date, 0) AS modified
        FROM player_identity i
        LEFT JOIN igloo_data d ON d.username = i.username
        LEFT JOIN igloo_layouts l ON l.layout_id = d.active_layout_id AND l.username = i.username
        WHERE COALESCE(d.visibility, 2) = 2 AND i.swid != ?
        ORDER BY count DESC, modified DESC, i.username
        LIMIT ?
    `).all(SESSION_ONLINE_WINDOW, SESSION_CONNECT_GRACE, clientVersion, config.content.clientVersion, clientVersion, exceptSwid, limit);
}

// ========== REFERRAL OPERATIONS ==========

/**
 * Get referral data for a player
 * @param {string} username - The player's username
 * @returns {object|null} { username, referredBy, needsReward } or null
 */
function getReferralData(username) {
    const row = db.prepare('SELECT * FROM referrals WHERE username = ?').get(username);
    if (!row) return null;
    return {
        username: row.username,
        referredBy: row.referred_by,
        needsReward: row.needs_reward === 1
    };
}

/**
 * Set that a player was referred by another player
 * This also marks the referrer as needing a reward
 * @param {string} newPlayerUsername - The new player who was referred
 * @param {string} referrerUsername - The player who referred them
 */
function setPlayerReferral(newPlayerUsername, referrerUsername) {
    getOrCreatePlayer(newPlayerUsername);
    getOrCreatePlayer(referrerUsername);
    
    // Create referral record for the new player (who was referred by someone)
    db.prepare(`
        INSERT INTO referrals (username, referred_by, needs_reward)
        VALUES (?, ?, 1)
        ON CONFLICT(username) DO UPDATE SET referred_by = ?, needs_reward = 1
    `).run(newPlayerUsername, referrerUsername, referrerUsername);
    
    // Mark the referrer as needing a reward too
    db.prepare(`
        INSERT INTO referrals (username, referred_by, needs_reward)
        VALUES (?, NULL, 1)
        ON CONFLICT(username) DO UPDATE SET needs_reward = 1
    `).run(referrerUsername);
}

/**
 * Clear the pending reward flag for a player
 * @param {string} username - The player's username
 */
function clearReferralReward(username) {
    db.prepare('UPDATE referrals SET needs_reward = 0 WHERE username = ?').run(username);
}

/**
 * Check if a player has a pending referral reward
 * @param {string} username - The player's username
 * @returns {boolean} True if they need a reward
 */
function hasReferralReward(username) {
    const row = db.prepare('SELECT needs_reward FROM referrals WHERE username = ?').get(username);
    return row?.needs_reward === 1;
}

// ========== ENCRYPTION KEY OPERATIONS ==========

/**
 * Store an encryption key
 * @param {string} keyId - The key ID
 * @param {Buffer} symmetricKey - The symmetric key
 * @param {number} ttlSeconds - Time to live in seconds (default 1 hour)
 */
function storeEncryptionKey(keyId, symmetricKey, ttlSeconds = 3600) {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    db.prepare(`
        INSERT INTO encryption_keys (key_id, symmetric_key, expires_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key_id) DO UPDATE SET symmetric_key = ?, expires_at = ?
    `).run(keyId, symmetricKey, expiresAt, symmetricKey, expiresAt);
}

/**
 * Get an encryption key
 * @param {string} keyId - The key ID
 * @returns {Buffer|null} The symmetric key or null if not found/expired
 */
function getEncryptionKey(keyId) {
    const row = db.prepare(`
        SELECT symmetric_key FROM encryption_keys 
        WHERE key_id = ? AND datetime(expires_at) > datetime('now')
    `).get(keyId);
    return row ? row.symmetric_key : null;
}

/**
 * Delete an encryption key
 * @param {string} keyId - The key ID
 */
function deleteEncryptionKey(keyId) {
    db.prepare('DELETE FROM encryption_keys WHERE key_id = ?').run(keyId);
}

/**
 * Clean up expired encryption keys
 */
function cleanupExpiredEncryptionKeys() {
    const result = db.prepare(`DELETE FROM encryption_keys WHERE datetime(expires_at) <= datetime('now')`).run();
    if (result.changes > 0) {
        console.log(`[DATABASE] Cleaned up ${result.changes} expired encryption keys`);
    }
}

// ========== GUEST CONTROLLER TOKEN OPERATIONS ==========

// What is stored for a login token: its SHA-256 (tokens are 256 random
// bits, so a plain hash is enough and the lookup stays a key match).
function hashToken(token) {
    return 'sha256:' + createHash('sha256').update(String(token)).digest('hex');
}

/**
 * Store a guest controller token
 * @param {string} token - The token value
 * @param {string} tokenType - 'access' or 'refresh'
 * @param {string} swid - The player's SWID
 * @param {number} ttlSeconds - Time to live in seconds
 */
function storeGuestToken(token, tokenType, swid, ttlSeconds, pairId = null) {
    token = hashToken(token);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    db.prepare(`
        INSERT INTO guest_controller_tokens (token, token_type, swid, expires_at, pair_id)
        VALUES (?, ?, ?, ?, ?)
    `).run(token, tokenType, swid, expiresAt, pairId);
}

/**
 * Store the access and refresh token issued together (by a login, register
 * or refresh). They share a pair id so a refresh can revoke exactly that
 * pair, leaving the account's other logins (other apps) signed in.
 */
function storeGuestTokenPair(token, swid) {
    const pairId = randomBytes(16).toString('hex');
    db.transaction(() => {
        storeGuestToken(token.access_token, 'access', swid, token.ttl, pairId);
        storeGuestToken(token.refresh_token, 'refresh', swid, token.refresh_ttl, pairId);
    })();
}

/**
 * Revoke a refresh token and the access token issued with it.
 * @param {string} refreshToken - The refresh token (plain)
 */
function deleteGuestTokenPair(refreshToken) {
    const hashed = hashToken(refreshToken);
    db.transaction(() => {
        const row = db.prepare("SELECT pair_id FROM guest_controller_tokens WHERE token = ? AND token_type = 'refresh'").get(hashed);
        if (row?.pair_id) {
            db.prepare('DELETE FROM guest_controller_tokens WHERE pair_id = ?').run(row.pair_id);
        }
        db.prepare('DELETE FROM guest_controller_tokens WHERE token = ?').run(hashed);
    })();
}

/**
 * Get a guest controller token
 * @param {string} token - The token value
 * @returns {object|null} { token, tokenType, swid, expiresAt } or null
 */
// A live token of the given type ('access' or 'refresh'), or null. The
// type matters: a refresh token must not work as an access token, nor the
// other way round.
function getGuestToken(token, type) {
    if (type !== 'access' && type !== 'refresh') throw new Error('getGuestToken needs a token type');
    const row = db.prepare(`
        SELECT * FROM guest_controller_tokens 
        WHERE token = ? AND token_type = ? AND datetime(expires_at) > datetime('now')
    `).get(hashToken(token), type);
    
    if (!row) return null;
    
    return {
        token: token,
        tokenType: row.token_type,
        swid: row.swid,
        expiresAt: row.expires_at
    };
}

/**
 * Delete a guest controller token
 * @param {string} token - The token value
 */
function deleteGuestToken(token) {
    db.prepare('DELETE FROM guest_controller_tokens WHERE token = ?').run(hashToken(token));
}

/**
 * Delete all tokens for a SWID
 * @param {string} swid - The player's SWID
 */
function deleteGuestTokensBySwid(swid) {
    db.prepare('DELETE FROM guest_controller_tokens WHERE swid = ?').run(swid);
}

/**
 * Clean up expired guest tokens
 */
function cleanupExpiredGuestTokens() {
    const result = db.prepare(`DELETE FROM guest_controller_tokens WHERE datetime(expires_at) <= datetime('now')`).run();
    if (result.changes > 0) {
        console.log(`[DATABASE] Cleaned up ${result.changes} expired guest tokens`);
    }
}

/**
 * Store a guest controller API key
 * @param {string} apiKey - The API key
 * @param {number} ttlSeconds - Time to live in seconds
 */
function storeGuestApiKey(apiKey, ttlSeconds) {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    db.prepare(`
        INSERT INTO guest_controller_api_keys (api_key, expires_at)
        VALUES (?, ?)
        ON CONFLICT(api_key) DO UPDATE SET expires_at = ?, request_count = 0
    `).run(apiKey, expiresAt, expiresAt);
}

/**
 * Get a guest controller API key
 * @param {string} apiKey - The API key
 * @returns {object|null} { apiKey, requestCount, expiresAt } or null
 */
function getGuestApiKey(apiKey) {
    const row = db.prepare(`
        SELECT * FROM guest_controller_api_keys 
        WHERE api_key = ? AND datetime(expires_at) > datetime('now')
    `).get(apiKey);
    
    if (!row) return null;
    
    return {
        apiKey: row.api_key,
        requestCount: row.request_count,
        expiresAt: row.expires_at,
        swid: row.swid ?? null
    };
}

/** Records the account that logged in or registered with this API key. */
function bindGuestApiKey(apiKey, swid) {
    db.prepare('UPDATE guest_controller_api_keys SET swid = ? WHERE api_key = ?').run(swid, apiKey);
}

/**
 * Increment API key request count
 * @param {string} apiKey - The API key
 */
function incrementApiKeyRequestCount(apiKey) {
    db.prepare(`
        UPDATE guest_controller_api_keys 
        SET request_count = request_count + 1 
        WHERE api_key = ?
    `).run(apiKey);
}

/**
 * Clean up expired API keys
 */
function cleanupExpiredApiKeys() {
    const result = db.prepare(`DELETE FROM guest_controller_api_keys WHERE datetime(expires_at) <= datetime('now')`).run();
    if (result.changes > 0) {
        console.log(`[DATABASE] Cleaned up ${result.changes} expired API keys`);
    }
}

// ========== MIX API OPERATIONS ==========

// At most two Mix sessions per account: one for Club Penguin Island and one
// for the Mix app. A new session replaces the same app's previous one; past
// the cap, the least recently started session is dropped.
const MAX_MIX_SESSIONS_PER_SWID = 2;

/**
 * Store a Mix user session
 * @param {string} swid - The player's SWID
 * @param {number} sessionId - The session ID
 * @param {string} hashedUserId - The hashed user ID
 * @param {Buffer} symmetricKey - The symmetric key
 * @param {string|null} clientToken - The app's X-Mix-ClientToken header
 */
function storeMixSession(swid, sessionId, hashedUserId, symmetricKey, clientToken = null) {
    const clientKey = clientToken ? createHash('sha256').update(String(clientToken)).digest('hex').slice(0, 16) : null;
    db.transaction(() => {
        if (clientKey) {
            db.prepare('DELETE FROM mix_user_sessions WHERE swid = ? AND client_key = ? AND session_id != ?').run(swid, clientKey, sessionId);
        }
        const seq = db.prepare('SELECT COALESCE(MAX(started_seq), 0) + 1 AS n FROM mix_user_sessions').get().n;
        db.prepare(`
            INSERT INTO mix_user_sessions (session_id, swid, hashed_user_id, symmetric_key, client_key, started_seq)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET
                swid = excluded.swid,
                hashed_user_id = excluded.hashed_user_id,
                symmetric_key = excluded.symmetric_key,
                client_key = excluded.client_key,
                started_seq = excluded.started_seq,
                last_activity = CURRENT_TIMESTAMP
        `).run(sessionId, swid, hashedUserId, symmetricKey, clientKey, seq);
        db.prepare(`
            DELETE FROM mix_user_sessions
            WHERE swid = ? AND session_id NOT IN (
                SELECT session_id FROM mix_user_sessions WHERE swid = ?
                ORDER BY started_seq DESC LIMIT ?
            )
        `).run(swid, swid, MAX_MIX_SESSIONS_PER_SWID);
    })();
}

/**
 * Get a Mix user session
 * @param {string} swid - The player's SWID
 * @returns {object|null} { sessionId, hashedUserId, symmetricKey } or null
 */
function getMixSession(swid) {
    const row = db.prepare('SELECT * FROM mix_user_sessions WHERE swid = ? ORDER BY started_seq DESC LIMIT 1').get(swid);
    if (!row) return null;
    
    return {
        sessionId: row.session_id,
        hashedUserId: row.hashed_user_id,
        symmetricKey: row.symmetric_key
    };
}

/**
 * Get Mix session by session ID
 * @param {number} sessionId - The session ID
 * @returns {object|null} { swid, sessionId, hashedUserId, symmetricKey } or null
 */
function getMixSessionById(sessionId) {
    const row = db.prepare('SELECT * FROM mix_user_sessions WHERE session_id = ?').get(sessionId);
    if (!row) return null;
    
    return {
        swid: row.swid,
        sessionId: row.session_id,
        hashedUserId: row.hashed_user_id,
        symmetricKey: row.symmetric_key
    };
}

/**
 * Delete a Mix user session
 * @param {string} swid - The player's SWID
 */
function deleteMixSession(swid) {
    db.prepare('DELETE FROM mix_user_sessions WHERE swid = ?').run(swid);
}

/**
 * Delete one Mix session, leaving the account's other sessions alone
 * @param {number} sessionId - The session ID
 */
function deleteMixSessionById(sessionId) {
    db.prepare('DELETE FROM mix_user_sessions WHERE session_id = ?').run(sessionId);
}

/**
 * Number of Mix sessions an account has open
 * @param {string} swid - The player's SWID
 */
function countMixSessions(swid) {
    return db.prepare('SELECT COUNT(*) AS n FROM mix_user_sessions WHERE swid = ?').get(swid).n;
}

/**
 * Update Mix session activity timestamp
 * @param {string} swid - The player's SWID
 */
function updateMixSessionActivity(swid) {
    db.prepare('UPDATE mix_user_sessions SET last_activity = CURRENT_TIMESTAMP WHERE swid = ?').run(swid);
}

/**
 * Get all Mix friendships for a user
 * @param {string} swid - The player's SWID
 * @returns {Array} Array of { friendUserId, isTrusted }
 */
function getMixFriendships(swid) {
    const rows = db.prepare('SELECT * FROM mix_friendships WHERE swid = ?').all(swid);
    return rows.map(row => ({
        friendUserId: row.friend_user_id,
        isTrusted: row.is_trusted === 1
    }));
}

/**
 * Add a Mix friendship
 * @param {string} swid - The player's SWID
 * @param {string} friendUserId - The friend's user ID
 * @param {boolean} isTrusted - Whether this is a trusted friendship
 */
function addMixFriendship(swid, friendUserId, isTrusted = false) {
    db.prepare(`
        INSERT INTO mix_friendships (swid, friend_user_id, is_trusted)
        VALUES (?, ?, ?)
        ON CONFLICT(swid, friend_user_id) DO UPDATE SET is_trusted = ?
    `).run(swid, friendUserId, isTrusted ? 1 : 0, isTrusted ? 1 : 0);
}

/**
 * Remove a Mix friendship
 * @param {string} swid - The player's SWID
 * @param {string} friendUserId - The friend's user ID
 */
function removeMixFriendship(swid, friendUserId) {
    db.prepare('DELETE FROM mix_friendships WHERE swid = ? AND friend_user_id = ?').run(swid, friendUserId);
}

/**
 * Get all Mix friendship invitations for a user
 * @param {string} swid - The player's SWID
 * @returns {Array} Array of { invitationId, friendDisplayName, isInviter, isTrusted }
 */
function getMixAvatar(swid) {
    const row = db.prepare('SELECT avatar FROM mix_avatars WHERE swid = ?').get(swid);
    return row ? JSON.parse(row.avatar) : null;
}

function setMixAvatar(swid, avatar) {
    db.prepare(`
        INSERT INTO mix_avatars (swid, avatar) VALUES (?, ?)
        ON CONFLICT(swid) DO UPDATE SET avatar = excluded.avatar, updated_at = CURRENT_TIMESTAMP
    `).run(swid, JSON.stringify(avatar));
}

function getMixFriendshipInvitations(swid) {
    const rows = db.prepare('SELECT * FROM mix_friendship_invitations WHERE swid = ?').all(swid);
    return rows.map(row => ({
        invitationId: row.invitation_id,
        friendDisplayName: row.friend_display_name,
        isInviter: row.is_inviter === 1,
        isTrusted: row.is_trusted === 1,
        friendSwid: row.friend_swid ?? null
    }));
}

/**
 * Add a Mix friendship invitation
 * @param {number} invitationId - The invitation ID
 * @param {string} swid - The player's SWID
 * @param {string} friendDisplayName - The friend's display name
 * @param {boolean} isInviter - Whether this user is the inviter
 * @param {boolean} isTrusted - Whether this is a trusted invitation
 * @param {string} friendSwid - The other side's SWID
 */
function addMixFriendshipInvitation(invitationId, swid, friendDisplayName, isInviter = false, isTrusted = false, friendSwid = null) {
    db.prepare(`
        INSERT INTO mix_friendship_invitations (invitation_id, swid, friend_display_name, is_inviter, is_trusted, friend_swid)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(invitationId, swid, friendDisplayName, isInviter ? 1 : 0, isTrusted ? 1 : 0, friendSwid);
}

/**
 * Remove a Mix friendship invitation
 * @param {number} invitationId - The invitation ID
 */
function removeMixFriendshipInvitation(invitationId) {
    db.prepare('DELETE FROM mix_friendship_invitations WHERE invitation_id = ?').run(invitationId);
}

/**
 * Get all Mix alerts for a user
 * @param {string} swid - The player's SWID
 * @returns {Array} Array of { alertId, level, text, timestamp }
 */
function getMixAlerts(swid) {
    const rows = db.prepare('SELECT * FROM mix_alerts WHERE swid = ? ORDER BY timestamp DESC').all(swid);
    return rows.map(row => ({
        alertId: row.alert_id,
        level: row.level,
        text: row.text,
        timestamp: row.timestamp
    }));
}

/**
 * Add a Mix alert
 * @param {string} swid - The player's SWID
 * @param {string} level - The alert level
 * @param {string} text - The alert text
 * @param {number} timestamp - The alert timestamp
 * @returns {number} The alert ID
 */
function addMixAlert(swid, level, text, timestamp) {
    const result = db.prepare(`
        INSERT INTO mix_alerts (swid, level, text, timestamp)
        VALUES (?, ?, ?, ?)
    `).run(swid, level, text, timestamp);
    return result.lastInsertRowid;
}

/**
 * Remove a Mix alert
 * @param {number} alertId - The alert ID
 */
function removeMixAlert(alertId) {
    db.prepare('DELETE FROM mix_alerts WHERE alert_id = ?').run(alertId);
}

/**
 * Clear all Mix alerts for a user
 * @param {string} swid - The player's SWID
 */
function clearMixAlerts(swid) {
    db.prepare('DELETE FROM mix_alerts WHERE swid = ?').run(swid);
}

/**
 * Get Mix presence state
 * @param {string} swid - The player's SWID
 * @returns {string|null} The presence state or null
 */
function getMixPresenceState(swid) {
    const row = db.prepare('SELECT state FROM mix_presence_state WHERE swid = ?').get(swid);
    return row ? row.state : null;
}

/**
 * Set Mix presence state
 * @param {string} swid - The player's SWID
 * @param {string} state - The presence state
 */
function setMixPresenceState(swid, state) {
    db.prepare(`
        INSERT INTO mix_presence_state (swid, state)
        VALUES (?, ?)
        ON CONFLICT(swid) DO UPDATE SET state = ?, updated_at = CURRENT_TIMESTAMP
    `).run(swid, state, state);
}

/**
 * Delete Mix presence state
 * @param {string} swid - The player's SWID
 */
function deleteMixPresenceState(swid) {
    db.prepare('DELETE FROM mix_presence_state WHERE swid = ?').run(swid);
}

/**
 * Get pending Mix notifications for a user
 * @param {string} swid - The player's SWID
 * @param {number} sinceSequence - Get notifications after this sequence number
 * @returns {Array} Array of { id, type, data, sequence }
 */
function getMixPendingNotifications(swid, sinceSequence = 0) {
    const rows = db.prepare(`
        SELECT * FROM mix_pending_notifications 
        WHERE swid = ? AND sequence > ?
        ORDER BY sequence ASC
    `).all(swid, sinceSequence);
    
    return rows.map(row => ({
        id: row.id,
        type: row.type,
        data: parseJson(row.data),
        sequence: row.sequence
    }));
}

/**
 * Add a pending Mix notification
 * @param {string} swid - The player's SWID
 * @param {string} type - The notification type
 * @param {object} data - The notification data
 * @returns {number} The notification sequence number
 */
function getMixNotificationSequence(swid) {
    const row = db.prepare('SELECT last_sequence FROM mix_notification_counters WHERE swid = ?').get(swid);
    return row ? row.last_sequence : 0;
}

function nextMixNotificationSequence(swid) {
    const row = db.prepare(`
        INSERT INTO mix_notification_counters (swid, last_sequence) VALUES (?, 1)
        ON CONFLICT(swid) DO UPDATE SET last_sequence = last_sequence + 1
        RETURNING last_sequence
    `).get(swid);
    return row.last_sequence;
}

// Stores a notification for one user with that user's next sequence
// number, which is also written into data.SequenceNumber. Returns it.
function addMixPendingNotification(swid, type, data) {
    const sequence = nextMixNotificationSequence(swid);
    data.SequenceNumber = sequence;
    
    db.prepare(`
        INSERT INTO mix_pending_notifications (swid, type, data, sequence)
        VALUES (?, ?, ?, ?)
    `).run(swid, type, stringifyJson(data), sequence);
    
    return sequence;
}

/**
 * Clear old Mix notifications for a user
 * @param {string} swid - The player's SWID
 * @param {number} maxAge - Maximum age in seconds (default 1 hour)
 */
function cleanupOldMixNotifications(swid, maxAgeSeconds = 3600) {
    // created_at is SQLite CURRENT_TIMESTAMP text; compare with datetime().
    db.prepare(`
        DELETE FROM mix_pending_notifications 
        WHERE swid = ? AND created_at < datetime('now', ?)
    `).run(swid, `-${Math.floor(maxAgeSeconds)} seconds`);
}

// ========== FULL PLAYER DATA RETRIEVAL ==========

/**
 * Get complete player progress (equivalent to the old JSON structure)
 * This is used for API responses that need the full player data
 */
function getFullPlayerData(username) {
    // Check if username is valid
    if (!username) {
        console.error(`[DATABASE] getFullPlayerData called with invalid username: ${username}`);
        return null;
    }
    
    const player = getOrCreatePlayer(username);
    
    // Extra safety check
    if (!player) {
        console.error(`[DATABASE] Failed to get or create player: ${username}`);
        return null;
    }
    
    return {
        quests: getQuests(username),
        dailyTaskProgress: getDailyTasks(username),
        tutorialData: getTutorialData(username),
        breadcrumbs: getBreadcrumbs(username),
        outfit: { parts: getOutfit(username) },
        profile: {
            colour: savedColour(player.profile_colour),
            daysOld: accountDaysOld(player)
        },
        mascotXP: getMascotXP(username),
        assets: getPlayerAssets(username),
        equipment: getEquipment(username),
        claimedWelcomeKit: player.claimed_welcome_kit === 1,
        dailySpinData: getDailySpinData(username),
        catalogSubmissions: getPlayerCatalogSubmissions(username),
        claimedRewardIds: getClaimedRewards(username),
        consumableInventory: getConsumableInventory(username),
        iglooData: getIglooData(username),
        iglooLayouts: getIglooLayouts(username),
        decorationInventory: getDecorationInventory(username)
    };
}

// ========== DATABASE UTILITIES ==========

/**
 * Close database connection
 */
function closeDatabase() {
    db.close();
}

/**
 * Check if a player exists
 */
function playerExists(username) {
    const row = db.prepare('SELECT 1 FROM players WHERE username = ?').get(username);
    return !!row;
}

// Initialize database on module load
initializeDatabase();

// Export all functions
function getSetting(key: string): string | null {
    const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
    return row ? row.value : null;
}

function setSetting(key: string, value: string): void {
    db.run(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
        [key, value],
    );
}

export {
    getSetting,
    setSetting,
    inTransaction,
    getPlayerIdentityAndRole,
    setPlayerRole,
    findUsernameNoCase,
    usernameTakenNoCase,
    db,
    initializeDatabase,
    closeDatabase,
    
    // Player operations
    getOrCreatePlayer,
    getProgressionLevel,
    updatePlayerProfile,
    setClaimedWelcomeKit,
    getPlayerProfile,
    playerExists,
    
    // Player identity operations
    getPlayerBySwid,
    getPlayerByDisplayName,
    getPlayerBySessionId,
    getPlayersBySwids,
    getPlayersByDisplayNames,
    createPlayerFromSwid,
    setPlayerDisplayName,
    isDisplayNameTaken,
    setPlayerPassword,
    getPlayerPassword,
    setPlayerEmails,
    getPlayerByRecoveryLookup,
    createPasswordResetToken,
    getPasswordResetToken,
    consumePasswordResetToken,
    cleanupExpiredPasswordResetTokens,
    registerPlayerSession,
    getOnlinePlayerSwids,
    cleanupExpiredSessions,
    deleteSession,
    confirmSession,
    touchConfirmedSessions,
    clearAllSessions,
    getSession,
    getActiveSessionBySwid,
    updateSessionLocation,
    getRoomPopulationsForWorld,
    getRoomPopulationAcrossWorlds,
    getActiveSessionsByRoom,
    getActiveSessionsByWorldAndRoom,
    countRoomOccupants,
    getPublicRoomOccupancy,
    playerIdentityExists,
    getAllPlayers,
    
    // Assets operations
    getPlayerAssets,
    updatePlayerCoins,
    addPlayerCoins,
    getPlayerCoins,
    getSavedOutfits,
    saveSavedOutfit,
    deleteSavedOutfit,
    getCFCContribution,
    addCFCContribution,
    getCFCTotal,
    clearCFCDonations,
    getCFCSummary,
    getCFCLog,
    hasEmotePack,
    
    // Mascot XP
    getMascotXP,
    setMascotXP,
    addMascotXP,
    grantProgressionEquipment,
    
    // Owned items
    addEquipmentTemplate,
    addDurable,
    addEmotePack,
    addColourPack,
    addDecal,
    addFabric,
    addSizzleClip,
    addTube,
    addMusicTrack,
    addDecorationPurchaseRight,
    addStructurePurchaseRight,
    setEquippedTube,
    getEquippedTube,
    addCollectibleCurrency,
    
    // Quests
    getQuests,
    getOrCreateQuest,
    updateQuestStatus,
    addQuestObjective,
    clearQuestObjectives,
    suspendOtherQuests,
    
    // Daily tasks
    getDailyTasks,
    currentTaskDay,
    setDailyTaskCounter,
    getTodaysDailyTask,
    claimTodaysDailyTask,
    getCommunityTaskCounter,
    setCommunityTaskCounter,
    getOrCreateDailyTask,
    updateDailyTask,
    
    // Tutorial
    getTutorialData,
    setTutorialData,
    completeTutorial,
    
    // Breadcrumbs
    getBreadcrumbs,
    addBreadcrumb,
    removeBreadcrumbs,
    
    // Outfit
    getOutfit,
    setOutfit,
    
    // Equipment
    getEquipment,
    getEquipmentById,
    saveEquipment,
    addEquipmentInstance,
    deleteEquipment,
    
    // Claimed rewards
    claimDaily,
    getRoomCollectedAt,
    getRoomCollected,
    setRoomCollectedAt,
    getClaimedRewards,
    addClaimedReward,
    
    // Daily spin
    getDailySpinData,
    hasHadFirstSpin,
    markFirstSpinDone,
    saveDailySpinData,
    
    // Catalog
    getCatalogSubmissions,
    getPlayerCatalogSubmissions,
    addCatalogSubmission,
    recordCatalogPurchase,
    getCatalogPurchases,
    
    // Consumables
    getConsumableInventory,
    updateConsumable,
    addConsumable,
    
    // Igloo
    getIglooData,
    saveIglooData,
    getIglooLayouts,
    getIglooLayout,
    saveIglooLayout,
    deleteIglooLayout,
    getDecorationInventory,
    addDecoration,
    deleteDecoration,
    getFriendsIgloos,
    getPopularIgloos,
    getIglooPopulations,
    
    // Referrals
    getReferralData,
    setPlayerReferral,
    clearReferralReward,
    hasReferralReward,
    
    // Encryption keys
    storeEncryptionKey,
    getEncryptionKey,
    deleteEncryptionKey,
    cleanupExpiredEncryptionKeys,
    
    // Guest controller tokens
    storeGuestToken,
    storeGuestTokenPair,
    deleteGuestTokenPair,
    getGuestToken,
    deleteGuestToken,
    deleteGuestTokensBySwid,
    cleanupExpiredGuestTokens,
    storeGuestApiKey,
    getGuestApiKey,
    bindGuestApiKey,
    incrementApiKeyRequestCount,
    cleanupExpiredApiKeys,
    
    // Mix API
    storeMixSession,
    getMixSession,
    getMixSessionById,
    deleteMixSession,
    deleteMixSessionById,
    countMixSessions,
    updateMixSessionActivity,
    getMixFriendships,
    getMixAvatar,
    setMixAvatar,
    addMixFriendship,
    removeMixFriendship,
    getMixFriendshipInvitations,
    addMixFriendshipInvitation,
    removeMixFriendshipInvitation,
    getMixAlerts,
    addMixAlert,
    removeMixAlert,
    clearMixAlerts,
    getMixPresenceState,
    setMixPresenceState,
    deleteMixPresenceState,
    getMixPendingNotifications,
    addMixPendingNotification,
    getMixNotificationSequence,
    cleanupOldMixNotifications,
    
    // Full data
    getFullPlayerData
};
