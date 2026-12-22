/**
 * PlayerData.json -> SQLite script
 *
 * Turns a player export (the PlayerData.json shape: UserName, Assets,
 * Equipment, QuestStates, IglooLayouts, ...) into a .sql script for the
 * tables in main.sql. Pure: it reads nothing from the database and runs
 * nothing, it only builds text.
 *
 * The script replaces that one player's progress: it deletes their rows in
 * each table it fills, then inserts, all in one transaction. It never
 * deletes the players or player_identity row (that would cascade into
 * sessions and other tables); those two are upserted instead.
 *
 * Sections with no table here (Assets.decorations, structures, musicTracks,
 * lighting, lots, partySupplies, Playtime, the password) are left out and
 * named in `skipped`.
 */

export interface PlayerSqlResult {
    username: string;
    swid: string;
    sql: string;
    /** Rows written per table. */
    counts: Record<string, number>;
    /** JSON sections that were present but have no table to go to. */
    skipped: string[];
    /** Changes made on the way in (e.g. renumbered ids). */
    notes: string[];
}

export class PlayerDataError extends Error {}

const fail = (msg: string): never => { throw new PlayerDataError(msg); };

/**
 * JSON.parse, except integers past 2^53 come back as their exact digit
 * string instead of a rounded number. Exports carry 64-bit equipment ids
 * (22 of them in a typical file) that JSON.parse would silently change.
 */
export function parsePlayerDataJson(text: string): unknown {
    let out = "";
    for (let i = 0; i < text.length;) {
        const c = text[i];
        if (c === '"') {
            let j = i + 1;
            while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
            out += text.slice(i, j + 1);
            i = j + 1;
        } else if (c === "-" || (c >= "0" && c <= "9")) {
            const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 64));
            if (!m) { out += c; i++; continue; }
            out += !m[1] && !m[2] && !Number.isSafeInteger(Number(m[0])) ? `"${m[0]}"` : m[0];
            i += m[0].length;
        } else {
            out += c;
            i++;
        }
    }
    try { return JSON.parse(out); } catch (e) { return fail(`not valid JSON: ${(e as Error).message}`); }
}

const isBigIntText = (v: unknown): v is string => typeof v === "string" && /^-?\d+$/.test(v) && !Number.isSafeInteger(Number(v));

// ---------- SQL literals ----------

function lit(v: unknown): string {
    if (v === null || v === undefined) return "NULL";
    if (typeof v === "boolean") return v ? "1" : "0";
    if (typeof v === "number") {
        if (!Number.isFinite(v)) fail(`not a finite number: ${v}`);
        return String(v);
    }
    if (typeof v === "string") {
        if (v.includes("\0")) fail("text contains a NUL character");
        return "'" + v.replace(/'/g, "''") + "'";
    }
    return lit(JSON.stringify(v));
}

/** An id that must stay exact. JSON numbers past 2^53 have already lost digits. */
function int(v: unknown, what: string): number {
    const n = typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
    if (typeof n !== "number" || !Number.isSafeInteger(n)) fail(`${what} must be an integer (got ${JSON.stringify(v)})`);
    return n as number;
}

const optInt = (v: unknown, what: string, dflt: number) => (v === null || v === undefined ? dflt : int(v, what));

const obj = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : null);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** "MM/DD/YYYY HH:MM:SS" (the export's quest times) -> ISO, as quest.ts writes them. Year 0001 means unset. */
function questTime(v: unknown): string | null {
    if (typeof v !== "string" || v === "") return null;
    const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(v);
    if (!m) return v;
    const [, mo, d, y, h, mi, s] = m;
    if (Number(y) < 1970) return null;
    return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)).toISOString();
}

/** Epoch ms -> SQLite's CURRENT_TIMESTAMP format. */
const sqlTimestamp = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

// ---------- builder ----------

export function playerDataToSql(data: unknown, opts: { swid?: string; now?: number } = {}): PlayerSqlResult {
    const d = obj(data) ?? fail("body must be a PlayerData JSON object");
    const now = opts.now ?? Date.now();

    const username = d.UserName ?? d.RegistrationProfile?.userName;
    if (typeof username !== "string" || !/^[^\x00-\x1f]{1,64}$/.test(username)) fail("UserName must be 1-64 characters");
    const displayName = typeof d.RegistrationProfile?.displayName === "string" ? d.RegistrationProfile.displayName : username;

    const swid = opts.swid ?? "{" + crypto.randomUUID().toUpperCase() + "}";
    if (!/^\{[0-9A-Za-z-]{1,64}\}$/.test(swid)) fail("swid must look like {XXXXXXXX-...}");

    const out: string[] = [];
    const counts: Record<string, number> = {};
    const skipped: string[] = [];
    const notes: string[] = [];
    const u = lit(username);

    const insert = (table: string, cols: string[], values: unknown[], verb = "INSERT") => {
        out.push(`${verb} INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${values.map(lit).join(", ")});`);
        counts[table] = (counts[table] ?? 0) + 1;
    };
    const section = (title: string) => out.push("", `-- ${title}`);
    const clear = (...tables: string[]) => tables.forEach((t) => out.push(`DELETE FROM "${t}" WHERE "username" = ${u};`));

    out.push(
        `-- Player import for ${username.replace(/[\r\n]/g, " ")}`,
        `-- Generated ${new Date(now).toISOString()} from PlayerData.json`,
        `-- Replaces this player's progress. Run against cpi_data.db while the server is stopped:`,
        `--   sqlite3 -bail cpi_data.db < this-file.sql   (-bail stops at the first error, so COMMIT never runs on a half import)`,
        "",
        "PRAGMA foreign_keys = ON;",
        "BEGIN TRANSACTION;",
    );

    // ----- players / identity -----
    const profile = obj(d.Profile) ?? {};
    const assetsWrap = obj(d.Assets) ?? {};
    const assets = obj(assetsWrap.Assets) ?? {};
    const created = typeof profile.DateCreated === "number" && profile.DateCreated > 0 ? profile.DateCreated : now;
    const daysOld = Math.max(1, Math.floor((now - created) / 86_400_000));
    const equippedTube = optInt(obj(d.Tube)?.EquippedTubeId, "Tube.EquippedTubeId", 0);

    section("players (upsert: deleting this row would cascade into other tables)");
    out.push(
        `INSERT INTO "players" ("username", "profile_colour", "profile_days_old", "claimed_welcome_kit", "created_at", "updated_at", "equipped_tube")` +
        ` VALUES (${u}, ${lit(optInt(profile.Colour, "Profile.Colour", 3235500))}, ${daysOld}, 1, ${lit(sqlTimestamp(created))}, CURRENT_TIMESTAMP, ${equippedTube})` +
        ` ON CONFLICT("username") DO UPDATE SET profile_colour = excluded.profile_colour, profile_days_old = excluded.profile_days_old,` +
        ` claimed_welcome_kit = 1, created_at = excluded.created_at, updated_at = CURRENT_TIMESTAMP, equipped_tube = excluded.equipped_tube;`,
    );
    counts.players = 1;

    // Keeps an existing swid for this username (so the player's login still works); a new player gets this one.
    out.push(
        `INSERT INTO "player_identity" ("swid", "username", "display_name") VALUES (${lit(swid)}, ${u}, ${lit(displayName)})` +
        ` ON CONFLICT("username") DO UPDATE SET display_name = excluded.display_name;`,
    );
    counts.player_identity = 1;

    // ----- assets -----
    section("assets");
    clear("player_assets", "mascot_xp", "collectible_currencies", "owned_colour_packs", "owned_decals", "owned_fabrics",
        "owned_emote_packs", "owned_sizzle_clips", "owned_equipment_templates", "owned_durables", "owned_tubes");
    insert("player_assets", ["username", "coins", "saved_outfit_slots"],
        [username, optInt(assets.coins, "coins", 1000), optInt(assets.savedOutfitSlots ?? assetsWrap.IglooSlots, "savedOutfitSlots", 0)]);
    for (const [name, xp] of Object.entries(obj(assets.mascotXP) ?? {}))
        insert("mascot_xp", ["username", "mascot_name", "xp_amount"], [username, name, int(xp, `mascotXP.${name}`)]);
    for (const [type, amount] of Object.entries(obj(assets.collectibleCurrencies) ?? {}))
        insert("collectible_currencies", ["username", "currency_type", "amount"], [username, type, int(amount, `collectibleCurrencies.${type}`)]);

    // The export repeats some ids (tubes, breadcrumb 0); the tables are unique per player, so each id goes in once.
    const owned: [string, string, string, boolean][] = [
        ["colourPacks", "owned_colour_packs", "colour_pack_id", false],
        ["decals", "owned_decals", "decal_id", false],
        ["fabrics", "owned_fabrics", "fabric_id", false],
        ["emotePacks", "owned_emote_packs", "emote_pack_id", true],
        ["sizzleClips", "owned_sizzle_clips", "sizzle_clip_id", false],
        ["equipmentTemplates", "owned_equipment_templates", "template_id", false],
        ["durables", "owned_durables", "durable_id", false],
        ["tubes", "owned_tubes", "tube_id", false],
    ];
    for (const [key, table, col, text] of owned) {
        for (const id of new Set(arr(assets[key]))) {
            if (text && typeof id !== "string") fail(`${key} entries must be strings`);
            insert(table, ["username", col], [username, text ? id : int(id, key)]);
        }
    }
    for (const key of ["decorations", "structures", "musicTracks", "lighting", "lots", "partySupplies"])
        if (arr(assets[key]).length) skipped.push(`Assets.${key} (${arr(assets[key]).length})`);

    // ----- equipment + outfit -----
    section("equipment and outfit");
    clear("outfit", "equipment");
    // Ids past 2^53 can't round-trip through the server (bun:sqlite reads them
    // as rounded numbers), so those items get a new id from SQLite, as
    // addEquipmentInstance does. An outfit part that is one of them is linked
    // with last_insert_rowid() straight after its insert.
    const equipKey = (v: unknown) => (isBigIntText(v) ? v : String(int(v, "equipmentId")));
    const equipment = new Map<string, any>();
    for (const e of [...arr(obj(d.Equipment)?.Equipment), ...arr(obj(d.Outfit)?.Parts)]) {
        const key = equipKey(e?.equipmentId);
        if (!equipment.has(key)) equipment.set(key, e);
    }
    const outfitKeys = arr(obj(d.Outfit)?.Parts).map((p) => equipKey(p?.equipmentId));
    let renumbered = 0;
    for (const [key, e] of equipment) {
        const fresh = isBigIntText(key);
        insert("equipment", ["equipment_id", "username", "date_time_created", "definition_id", "parts_json"],
            [fresh ? null : Number(key), username, optInt(e.dateTimeCreated, "dateTimeCreated", now), int(e.definitionId, "definitionId"), JSON.stringify(arr(e.parts))]);
        if (!fresh) continue;
        renumbered++;
        for (const k of outfitKeys) if (k === key) {
            out.push(`INSERT INTO "outfit" ("username", "equipment_id") VALUES (${u}, last_insert_rowid());`);
            counts.outfit = (counts.outfit ?? 0) + 1;
        }
    }
    for (const k of outfitKeys) if (!isBigIntText(k)) insert("outfit", ["username", "equipment_id"], [username, Number(k)]);
    if (renumbered) notes.push(`${renumbered} equipment items had 64-bit ids and were given new ones`);

    // ----- breadcrumbs -----
    section("breadcrumbs");
    clear("breadcrumbs");
    const crumbs = new Set(arr(obj(d.BreadCrumbs)?.breadcrumbs).map((b) => String(b?.id ?? "")).filter((id) => id !== ""));
    for (const id of crumbs) insert("breadcrumbs", ["username", "breadcrumb_id"], [username, /^\d+$/.test(id) ? Number(id) : id]);

    // ----- claimed rewards -----
    section("claimed rewards");
    clear("claimed_rewards");
    const rewards = obj(d.ClaimableRewards) ?? {};
    for (const id of new Set(arr(rewards.ClimedRewards ?? rewards.ClaimedRewards)))
        insert("claimed_rewards", ["username", "reward_id"], [username, int(id, "ClaimedRewards")]);

    // ----- consumables -----
    section("consumables");
    clear("consumable_inventory");
    for (const [type, c] of Object.entries(obj(obj(d.ConsumableInventory)?.Inventory) ?? {}))
        insert("consumable_inventory", ["username", "consumable_type", "item_count", "partial_count"],
            [username, type, optInt(c?.itemCount, `${type}.itemCount`, 0), optInt(c?.partialCount, `${type}.partialCount`, 0)]);

    // ----- daily spin -----
    const spin = obj(d.DailySpinData);
    section("daily spin");
    clear("daily_spin_data");
    if (spin) {
        const last = optInt(spin.TimeOfLastSpinInMilliseconds, "TimeOfLastSpinInMilliseconds", 0);
        insert("daily_spin_data", ["username", "current_chest_id", "num_chests_received", "num_punches", "time_of_last_spin", "num_spins_since_chest", "first_spin_done"],
            [username, optInt(spin.CurrentChestId, "CurrentChestId", 0), optInt(spin.NumChestsReceivedOfCurrentChestId, "NumChestsReceivedOfCurrentChestId", 0),
                optInt(spin.NumPunchesOnCurrentChest, "NumPunchesOnCurrentChest", 0), last, optInt(spin.NumSpinsSinceReceivedChest, "NumSpinsSinceReceivedChest", 0), last > 0 ? 1 : 0]);
    }

    // ----- quests -----
    section("quests");
    clear("quest_objectives", "quests");
    for (const q of arr(obj(d.QuestStates)?.Quests)) {
        if (typeof q?.questId !== "string") fail("every quest needs a questId");
        insert("quests", ["username", "quest_id", "status", "times_completed", "unlock_time", "completed_time"],
            [username, q.questId, optInt(q.status, "quest status", 0), optInt(q.timesCompleted, "timesCompleted", 0), questTime(q.unlockTime), questTime(q.completedTime)]);
        for (const o of new Set(arr(q.completedObjectives).filter((o) => typeof o === "string")))
            insert("quest_objectives", ["username", "quest_id", "objective_id"], [username, q.questId, o]);
    }

    // ----- tutorials -----
    section("tutorials");
    clear("tutorial_progress");
    const bytes = arr(obj(d.Tutorials)?.Bytes);
    if (bytes.length) insert("tutorial_progress", ["username", "tutorial_data"], [username, JSON.stringify(bytes.map((b) => int(b, "Tutorials.Bytes")))]);

    // ----- room collectibles -----
    section("room collectibles");
    clear("room_collectibles");
    for (const r of arr(obj(d.RoomRewards)?.Collected)) {
        if (typeof r?.Room !== "string") continue;
        for (const [path, at] of Object.entries(obj(r.Collected) ?? {}))
            insert("room_collectibles", ["username", "room", "path", "collected_at"], [username, r.Room, path, int(at, "collected time")]);
    }

    // ----- igloo -----
    section("igloo (a layout id owned by another player makes the script fail rather than take it over)");
    clear("igloo_data", "igloo_layouts", "decoration_inventory");
    const iglooData = obj(obj(d.IglooData)?.Data);
    // Layout ids past 2^53 get a new random one below it, as generateLayoutId
    // in igloo.ts does; activeLayoutId follows the same mapping. (A clash with
    // an existing layout makes the plain INSERT fail rather than overwrite.)
    const newLayoutIds = new Map<string, number>();
    const layoutId = (v: unknown, what: string) => {
        if (!isBigIntText(v)) return int(v, what);
        if (!newLayoutIds.has(v)) {
            let id: number;
            do id = Number(crypto.getRandomValues(new BigUint64Array(1))[0] % BigInt(Number.MAX_SAFE_INTEGER));
            while ([...newLayoutIds.values()].includes(id));
            newLayoutIds.set(v, id);
        }
        return newLayoutIds.get(v)!;
    };
    const layouts = new Map<number, any>();
    for (const l of arr(obj(d.IglooLayouts)?.Layouts)) layouts.set(layoutId(l?.layoutId, "layoutId"), l);
    const activeId = iglooData?.activeLayoutId == null ? null : layoutId(iglooData.activeLayoutId, "activeLayoutId");
    if (activeId !== null && !layouts.has(activeId) && obj(iglooData!.activeLayout)) layouts.set(activeId, iglooData!.activeLayout);
    // Same defaults as saveIglooLayout / saveIglooData in database.ts.
    for (const [id, l] of layouts)
        insert("igloo_layouts", ["layout_id", "username", "name", "zone_id", "lighting_id", "music_id", "extra_info_json", "decorations_layout_json", "created_date", "last_modified_date", "member_only"],
            [id, username, l.name || "My Igloo", l.zoneId || "DefaultIgloo", optInt(l.lightingId, "lightingId", 0), optInt(l.musicId, "musicId", 0),
                JSON.stringify(obj(l.extraInfo) ?? {}), JSON.stringify(arr(l.decorationsLayout)), optInt(l.createdDate, "createdDate", now),
                optInt(l.lastModifiedDate, "lastModifiedDate", now), l.memberOnly !== false]);
    if (iglooData)
        insert("igloo_data", ["username", "visibility", "active_layout_id", "max_igloo_layouts"],
            [username, optInt(iglooData.visibility, "visibility", 1), activeId !== null && layouts.has(activeId) ? activeId : null, optInt(iglooData.maxIglooLayouts, "maxIglooLayouts", 0) || 3]);

    if (newLayoutIds.size) notes.push(`${newLayoutIds.size} igloo layouts had 64-bit ids and were given new ones`);

    const decoInv = obj(d.DecorationInventory)?.inventory;
    const decoItems = Array.isArray(decoInv) ? decoInv : arr(obj(decoInv)?.items);
    for (const item of decoItems) {
        const id = obj(item?.decorationId) ?? item;
        insert("decoration_inventory", ["username", "definition_id", "type", "custom_id", "count"],
            [username, int(id.definitionId, "decoration definitionId"), int(id.type, "decoration type"), id.customId == null ? null : int(id.customId, "customId"), optInt(item.count, "decoration count", 1)],
            "INSERT OR IGNORE");
    }

    if (d.Playtime) skipped.push("Playtime");
    if (d.RegistrationProfile?.password) skipped.push("RegistrationProfile.password");

    out.push("", "COMMIT;", "");

    return { username, swid, sql: out.join("\n"), counts, skipped, notes };
}
