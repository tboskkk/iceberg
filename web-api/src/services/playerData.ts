import * as db from "../database.ts";
import { parseJson, stringifyJson, isLong } from "../lib/bigJson.ts";
import config from "../config.ts";
import { getPlaytimeSeconds, setPlaytimeSeconds } from "./playtime.ts";

db.db.exec(`
    CREATE TABLE IF NOT EXISTS player_data_extras (
        username TEXT NOT NULL,
        section TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (username, section)
    )
`);

const ZONE_ALIASES: Record<string, string> = { IslandIgloo: "IglooIsland" };

function zoneName(zone: string | null): string | null {
    return zone !== null && Object.hasOwn(ZONE_ALIASES, zone) ? ZONE_ALIASES[zone]! : zone;
}

db.db.transaction(() => {
    for (const [from, to] of Object.entries(ZONE_ALIASES)) {
        db.db.prepare("UPDATE igloo_layouts SET zone_id = ? WHERE zone_id = ?").run(to, from);
        const rows = db.db.prepare("SELECT username, items_json FROM player_asset_lists WHERE list_name = 'lots' AND items_json LIKE ?").all(`%"${from}"%`) as { username: string; items_json: string }[];
        for (const row of rows) {
            const items = (JSON.parse(row.items_json) as unknown[]).map((v) => (v === from ? to : v));
            db.db.prepare("UPDATE player_asset_lists SET items_json = ? WHERE username = ? AND list_name = 'lots'").run(JSON.stringify([...new Set(items)]), row.username);
        }
    }
})();

const DAY_MS = 86_400_000;
const MAX_LIST = 20_000;
const MAX_TEXT = 256;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

export class PlayerDataError extends Error {}

type Json = any;

function fail(path: string, problem: string): never {
    throw new PlayerDataError(`${path}: ${problem}`);
}

function obj(value: Json, path: string, optional = false): Record<string, Json> | null {
    if (value === null || value === undefined) {
        if (optional) return null;
        fail(path, "missing");
    }
    if (typeof value !== "object" || Array.isArray(value)) fail(path, "must be an object");
    return value;
}

function list(value: Json, path: string, max = MAX_LIST): Json[] {
    if (value === null || value === undefined) return [];
    if (!Array.isArray(value)) fail(path, "must be a list");
    if (value.length > max) fail(path, `has more than ${max} entries`);
    return value;
}

function int(value: Json, path: string, min = -(2 ** 53 - 1)): number {
    if (typeof value === "bigint") fail(path, "is too large");
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) fail(path, "must be a whole number" + (min === 0 ? " of 0 or more" : ""));
    return value;
}

function optInt(value: Json, path: string, fallback: number, min?: number): number {
    return value === null || value === undefined ? fallback : int(value, path, min);
}

function long(value: Json, path: string): number | bigint {
    if (!isLong(value)) fail(path, "must be a 64-bit whole number");
    return value as number | bigint;
}

function num(value: Json, path: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "must be a number");
    return value;
}

function text(value: Json, path: string, max = MAX_TEXT): string {
    if (typeof value !== "string" || value.length === 0 || value.length > max) fail(path, `must be text of 1 to ${max} characters`);
    return value;
}

function optText(value: Json, path: string, max = MAX_TEXT): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string" || value.length > max) fail(path, `must be text of at most ${max} characters`);
    return value;
}

function json(value: Json, path: string, maxBytes = MAX_JSON_BYTES): string {
    const out = stringifyJson(value ?? null);
    if (out.length > maxBytes) fail(path, "is too large");
    return out;
}

function key(value: number | bigint): string {
    return String(value);
}

function getExtra(username: string, section: string): Json {
    const row = db.db.prepare("SELECT data_json FROM player_data_extras WHERE username = ? AND section = ?").get(username, section) as { data_json: string } | null;
    if (!row) return null;
    try {
        return parseJson(row.data_json);
    } catch {
        return null;
    }
}

export function getPlayerPlaytimeSeconds(username: string): number {
    return getPlaytimeSeconds(username) ?? getExtra(username, "Playtime")?.TotalSeconds ?? 0;
}

function setExtra(username: string, section: string, value: Json) {
    if (value === null || value === undefined) {
        db.db.prepare("DELETE FROM player_data_extras WHERE username = ? AND section = ?").run(username, section);
        return;
    }
    db.db
        .prepare("INSERT INTO player_data_extras (username, section, data_json) VALUES (?, ?, ?) ON CONFLICT(username, section) DO UPDATE SET data_json = excluded.data_json")
        .run(username, section, json(value, section));
}

function createdAtMs(username: string): number {
    const row = db.db.prepare("SELECT created_at FROM players WHERE username = ?").get(username) as { created_at?: string } | null;
    const parsed = Date.parse(`${String(row?.created_at ?? "").replace(" ", "T")}Z`);
    return Number.isFinite(parsed) ? parsed : Date.now();
}

function sqliteTimestamp(ms: number): string {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function exactDateCreated(username: string): number {
    const stored = createdAtMs(username);
    const exact = getExtra(username, "ProfileDateCreated");
    return Number.isSafeInteger(exact) && Math.floor(exact / 1000) === Math.floor(stored / 1000) ? exact : stored;
}

function exactMaxLayouts(username: string, stored: number): number {
    const exact = getExtra(username, "IglooMaxLayouts");
    return Number.isSafeInteger(exact) && (exact || 3) === stored ? exact : stored;
}

export function exportPlayerData(username: string): string {
    const player = db.getOrCreatePlayer(username) as any;
    const identity = db.db.prepare("SELECT username, display_name, parent_email FROM player_identity WHERE username = ?").get(username) as any;
    const assets = db.getPlayerAssets(username) as any;
    const igloo = db.getIglooData(username) as any;
    const equipment = db.getEquipment(username);
    const byId = new Map(equipment.map((e: any) => [key(e.equipmentId), e]));

    const breadcrumbTypes = (getExtra(username, "BreadcrumbTypes") ?? {}) as Record<string, number>;
    const breadcrumbs = db.getBreadcrumbs(username).map((id: any) => ({
        breadcrumbType: Number.isSafeInteger(breadcrumbTypes[String(id)]) ? breadcrumbTypes[String(id)] : 0,
        id: String(id)
    }));

    const purchaseTimes = (getExtra(username, "ConsumablePurchaseTimes") ?? {}) as Record<string, number>;
    const inventory: Record<string, Json> = {};
    for (const [type, stock] of Object.entries((db.getConsumableInventory(username) as any).inventoryMap)) {
        inventory[type] = {
            itemCount: (stock as any).itemCount,
            partialCount: (stock as any).partialCount,
            lastPurchaseTimestamp: Number.isSafeInteger(purchaseTimes[type]) ? purchaseTimes[type] : 0
        };
    }

    const spin = db.getDailySpinData(username) as any;
    const spinExtra = getExtra(username, "DailySpinExtra") ?? {};

    const rooms = new Map<string, Record<string, number>>();
    for (const row of db.db.prepare("SELECT room, path, collected_at FROM room_collectibles WHERE username = ?").all(username) as any[]) {
        if (!rooms.has(row.room)) rooms.set(row.room, {});
        rooms.get(row.room)![row.path] = row.collected_at;
    }

    const decorations: Record<string, number> = {};
    for (const item of (db.getDecorationInventory(username) as any).items) {
        const id = item.decorationId;
        decorations[`${id.definitionId}:${id.type}${id.customId !== null && id.customId !== undefined ? `:${id.customId}` : ""}`] = item.count;
    }

    const day = db.currentTaskDay();
    const tasks = (db.db.prepare("SELECT task_id, counter, day, claimed FROM daily_tasks WHERE username = ? AND day = ?").all(username, day) as any[]).map((t) => ({
        taskId: t.task_id,
        counter: t.counter,
        day: t.day * DAY_MS,
        claimed: t.claimed === 1
    }));

    const fishing = getExtra(username, "FishingDailyLimit") ?? {};
    const registration = getExtra(username, "RegistrationExtra") ?? {};

    const out: Record<string, Json> = {
        UserName: username,
        BreadCrumbs: { breadcrumbs },
        ClaimableRewards: { ClimedRewards: db.getClaimedRewards(username) },
        ConsumableInventory: { Inventory: inventory },
        Equipment: { Equipment: equipment },
        SavedOutfits: { Outfits: db.getSavedOutfits(username) },
        DailySpinData: {
            EarnedRepeatableRewardIds: Array.isArray(spinExtra.EarnedRepeatableRewardIds) ? spinExtra.EarnedRepeatableRewardIds : [],
            EarnedNonRepeatableRewardIds: Array.isArray(spinExtra.EarnedNonRepeatableRewardIds) ? spinExtra.EarnedNonRepeatableRewardIds : [],
            NumSpinsSinceReceivedChest: spin.numSpinsSinceReceivedChest,
            NumSpinsSinceReceivedExtraSpin: Number.isSafeInteger(spinExtra.NumSpinsSinceReceivedExtraSpin) ? spinExtra.NumSpinsSinceReceivedExtraSpin : 0,
            TimeOfLastSpinInMilliseconds: spin.timeOfLastSpinInMilliseconds,
            CurrentChestId: spin.currentChestId,
            NumPunchesOnCurrentChest: spin.numPunchesOnCurrentChest,
            NumChestsReceivedOfCurrentChestId: spin.numChestsReceivedOfCurrentChestId
        },
        IglooData: {
            Data: {
                maxIglooLayouts: exactMaxLayouts(username, igloo.maxIglooLayouts),
                activeLayout: igloo.activeLayout,
                visibility: igloo.visibility,
                activeLayoutId: igloo.activeLayoutId
            }
        },
        RoomRewards: { Collected: [...rooms].map(([Room, Collected]) => ({ Room, Collected })) },
        Assets: {
            Assets: { ...assets, colourPacks: (assets.colourPacks ?? []).map(String) },
            IglooSlots: getExtra(username, "IglooSlots") ?? 0
        },
        Outfit: { Parts: db.getOutfit(username).map((id: any) => byId.get(key(id))).filter(Boolean) },
        Profile: { Colour: player.profile_colour, DateCreated: exactDateCreated(username) },
        QuestStates: { Quests: db.getQuests(username) },
        RegistrationProfile: {
            firstName: registration.firstName ?? null,
            userName: username,
            displayName: identity?.display_name || username,
            parentEmail: identity?.parent_email ?? null,
            password: null
        },
        IglooLayouts: { Layouts: db.getIglooLayouts(username) },
        DecorationInventory: { inventory: decorations },
        Tube: { EquippedTubeId: db.getEquippedTube(username) },
        Tutorials: { Bytes: db.getTutorialData(username) },
        Playtime: { TotalSeconds: getPlayerPlaytimeSeconds(username) },
        DailyTaskProgress: { Day: day * DAY_MS, Tasks: tasks },
        ClothingCatalog: getExtra(username, "ClothingCatalog") ?? emptyClothingCatalog(),
        FishingDailyLimitDay: Number.isSafeInteger(fishing.Day) ? fishing.Day : 0,
        FishingDailyLimitPlayCount: Number.isSafeInteger(fishing.Count) ? fishing.Count : 0,
        JetpackReboot: getExtra(username, "JetpackReboot") ?? emptyJetpackReboot(),
        SavedLocalOutfits: getExtra(username, "SavedLocalOutfits")
    };
    return JSON.stringify(parseJson(stringifyJson(out)), null, 2);
}

function emptyClothingCatalog() {
    return {
        Token: null,
        SchemaVersion: 0,
        MarketplaceItems: null,
        SubmittedItemByChallenge: null,
        ScheduledThemeChallengeIdByCatalogItemId: null,
        UserCurrentSubmissionByChallenge: null,
        NextCatalogItemId: 0,
        SubmissionRewardCoins: 0,
        TotalItemsSold: 0,
        TotalItemsPurchased: 0,
        CurrentDayStamp: 0,
        CurrentScheduledThemeChallengeId: 0
    };
}

function emptyJetpackReboot() {
    return {
        HasData: false,
        BestDistance: 0,
        MostCoins: 0,
        GoalLevels: new Array(14).fill(0),
        GoalProgress: new Array(14).fill(0),
        ActiveGoalDurations: [0, 0, 0],
        ActiveGoalTypes: [0, 0, 0]
    };
}

function newLayoutId(): number {
    for (;;) {
        const id = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
        if (id > 0 && !db.db.prepare("SELECT 1 FROM igloo_layouts WHERE layout_id = ?").get(id)) return id;
    }
}

const ASSET_TABLES: [string, string, string, "int" | "text"][] = [
    ["equipmentTemplates", "owned_equipment_templates", "template_id", "int"],
    ["durables", "owned_durables", "durable_id", "int"],
    ["emotePacks", "owned_emote_packs", "emote_pack_id", "text"],
    ["colourPacks", "owned_colour_packs", "colour_pack_id", "int"],
    ["decals", "owned_decals", "decal_id", "int"],
    ["fabrics", "owned_fabrics", "fabric_id", "int"],
    ["sizzleClips", "owned_sizzle_clips", "sizzle_clip_id", "int"],
    ["tubes", "owned_tubes", "tube_id", "int"],
    ["musicTracks", "owned_music_tracks", "track_id", "int"],
    ["decorations", "owned_decoration_purchase_rights", "right_id", "int"],
    ["structures", "owned_structure_purchase_rights", "right_id", "int"]
];

const ASSET_LISTS = ["lots", "lighting", "partySupplies"];

const CLEARED_TABLES = [
    "equipment", "outfit", "saved_outfits", "mascot_xp", "collectible_currencies", "quests", "quest_objectives",
    "tutorial_progress", "breadcrumbs", "room_collectibles", "claimed_rewards", "daily_spin_data", "consumable_inventory",
    "igloo_data", "igloo_layouts", "decoration_inventory", "daily_tasks", "progression_equipment_grants",
    "player_asset_lists", "player_data_extras", ...ASSET_TABLES.map((t) => t[1])
];

export interface ImportSummary {
    equipment: number;
    quests: number;
    iglooLayouts: number;
}

export function importPlayerData(username: string, raw: string): ImportSummary {
    let data: Json;
    try {
        data = parseJson(raw.replace(/^﻿/, ""));
    } catch {
        throw new PlayerDataError("The file is not valid JSON.");
    }
    obj(data, "file");

    const assetsWrap = obj(data.Assets, "Assets");
    const assets = obj(assetsWrap!.Assets, "Assets.Assets");
    const profile = obj(data.Profile, "Profile");

    const equipmentIn = list(obj(data.Equipment, "Equipment")!.Equipment, "Equipment.Equipment", 10_000);
    const outfitIn = list(obj(data.Outfit, "Outfit", true)?.Parts, "Outfit.Parts", 64);
    const savedOutfitsIn = list(obj(data.SavedOutfits, "SavedOutfits", true)?.Outfits, "SavedOutfits.Outfits", 200);
    const questsIn = list(obj(data.QuestStates, "QuestStates", true)?.Quests, "QuestStates.Quests", 5_000);
    const breadcrumbsIn = list(obj(data.BreadCrumbs, "BreadCrumbs", true)?.breadcrumbs, "BreadCrumbs.breadcrumbs", 5_000);
    const claimedIn = list(obj(data.ClaimableRewards, "ClaimableRewards", true)?.ClimedRewards, "ClaimableRewards.ClimedRewards");
    const roomsIn = list(obj(data.RoomRewards, "RoomRewards", true)?.Collected, "RoomRewards.Collected", 2_000);
    const consumablesIn = obj(obj(data.ConsumableInventory, "ConsumableInventory", true)?.Inventory, "ConsumableInventory.Inventory", true) ?? {};
    const spinIn = obj(data.DailySpinData, "DailySpinData", true);
    const iglooIn = obj(obj(data.IglooData, "IglooData", true)?.Data, "IglooData.Data", true);
    const layoutsIn = list(obj(data.IglooLayouts, "IglooLayouts", true)?.Layouts, "IglooLayouts.Layouts", 200);
    const decorationsIn = obj(obj(data.DecorationInventory, "DecorationInventory", true)?.inventory, "DecorationInventory.inventory", true) ?? {};
    const tutorialsIn = list(obj(data.Tutorials, "Tutorials", true)?.Bytes, "Tutorials.Bytes", 1_024);
    const tasksIn = obj(data.DailyTaskProgress, "DailyTaskProgress", true);
    const registrationIn = obj(data.RegistrationProfile, "RegistrationProfile", true);

    const equipment = equipmentIn.map((e, i) => {
        const p = `Equipment.Equipment[${i}]`;
        obj(e, p);
        return {
            oldId: key(long(e.equipmentId, `${p}.equipmentId`)),
            dateTimeCreated: optInt(e.dateTimeCreated, `${p}.dateTimeCreated`, Date.now(), 0),
            definitionId: int(e.definitionId, `${p}.definitionId`),
            partsJson: json(list(e.parts, `${p}.parts`, 64), `${p}.parts`, 128 * 1024)
        };
    });
    const outfitExtra = outfitIn.map((e, i) => {
        const p = `Outfit.Parts[${i}]`;
        obj(e, p);
        return {
            oldId: key(long(e.equipmentId, `${p}.equipmentId`)),
            dateTimeCreated: optInt(e.dateTimeCreated, `${p}.dateTimeCreated`, Date.now(), 0),
            definitionId: int(e.definitionId, `${p}.definitionId`),
            partsJson: json(list(e.parts, `${p}.parts`, 64), `${p}.parts`, 128 * 1024)
        };
    });

    const assetRows = ASSET_TABLES.map(([field, table, column, kind]) => ({
        table,
        column,
        values: [...new Set(list(assets![field], `Assets.Assets.${field}`).map((v, i) => {
            const p = `Assets.Assets.${field}[${i}]`;
            if (kind === "text") return text(v, p);
            return typeof v === "string" && /^-?\d+$/.test(v) ? int(Number(v), p) : int(v, p);
        }))]
    }));
    const assetLists = ASSET_LISTS.map((field) => {
        const items = list(assets![field], `Assets.Assets.${field}`);
        const fixed = field === "lots" ? [...new Set(items.map((v) => (typeof v === "string" ? zoneName(v) : v)))] as Json[] : items;
        return { field, json: json(fixed, `Assets.Assets.${field}`) };
    });

    const mascotXP = Object.entries(obj(assets!.mascotXP, "Assets.Assets.mascotXP", true) ?? {}).map(([name, xp]) => [text(name, `Assets.Assets.mascotXP key`, 64), int(xp, `Assets.Assets.mascotXP.${name}`, 0)] as const);
    const currencies = Object.entries(obj(assets!.collectibleCurrencies, "Assets.Assets.collectibleCurrencies", true) ?? {}).map(([name, amount]) => [text(name, "Assets.Assets.collectibleCurrencies key", 64), int(amount, `Assets.Assets.collectibleCurrencies.${name}`, 0)] as const);
    const coins = int(assets!.coins ?? 0, "Assets.Assets.coins", 0);
    const savedOutfitSlots = optInt(assets!.savedOutfitSlots, "Assets.Assets.savedOutfitSlots", 0, 0);
    const iglooSlots = optInt(assetsWrap!.IglooSlots, "Assets.IglooSlots", 0, 0);

    const colour = int(profile!.Colour, "Profile.Colour", 0);
    const dateCreated = profile!.DateCreated === undefined || profile!.DateCreated === null ? null : int(profile!.DateCreated, "Profile.DateCreated", 0);

    const savedOutfits = savedOutfitsIn.map((o, i) => {
        const p = `SavedOutfits.Outfits[${i}]`;
        obj(o, p);
        return {
            slot: int(o.outfitSlot, `${p}.outfitSlot`, 0),
            parts: list(o.parts, `${p}.parts`, 64).map((v, j) => key(long(v, `${p}.parts[${j}]`))),
            colour: o.hasColour ? int(o.colour, `${p}.colour`, 0) : null
        };
    });

    const quests = questsIn.map((q, i) => {
        const p = `QuestStates.Quests[${i}]`;
        obj(q, p);
        return {
            id: text(q.questId, `${p}.questId`),
            status: optInt(q.status, `${p}.status`, 0),
            times: optInt(q.timesCompleted, `${p}.timesCompleted`, 0, 0),
            unlock: optText(q.unlockTime, `${p}.unlockTime`, 64),
            completed: optText(q.completedTime, `${p}.completedTime`, 64),
            objectives: [...new Set(list(q.completedObjectives, `${p}.completedObjectives`, 500).map((o, j) => text(o, `${p}.completedObjectives[${j}]`)))]
        };
    });

    const breadcrumbTypes: Record<string, number> = {};
    const breadcrumbs = [...new Set(breadcrumbsIn.map((b, i) => {
        const p = `BreadCrumbs.breadcrumbs[${i}]`;
        obj(b, p);
        const id = typeof b.id === "string" ? text(b.id, `${p}.id`, 128) : String(int(b.id, `${p}.id`));
        breadcrumbTypes[id] = optInt(b.breadcrumbType, `${p}.breadcrumbType`, 0);
        return id;
    }))];

    const claimed = [...new Set(claimedIn.map((v, i) => int(v, `ClaimableRewards.ClimedRewards[${i}]`)))];

    const roomRows: [string, string, number][] = [];
    roomsIn.forEach((r, i) => {
        const p = `RoomRewards.Collected[${i}]`;
        obj(r, p);
        const room = text(r.Room, `${p}.Room`);
        const collected = obj(r.Collected, `${p}.Collected`, true) ?? {};
        const entries = Object.entries(collected);
        if (entries.length > 20_000) fail(`${p}.Collected`, "has too many entries");
        for (const [path, at] of entries) roomRows.push([room, text(path, `${p}.Collected key`, 1_024), int(at, `${p}.Collected.${path}`, 0)]);
    });

    const consumables: [string, number, number][] = [];
    const purchaseTimes: Record<string, number> = {};
    const consumableEntries = Object.entries(consumablesIn);
    if (consumableEntries.length > 2_000) fail("ConsumableInventory.Inventory", "has too many entries");
    for (const [type, stock] of consumableEntries) {
        const p = `ConsumableInventory.Inventory.${type}`;
        text(type, "ConsumableInventory.Inventory key");
        obj(stock, p);
        consumables.push([type, optInt(stock.itemCount, `${p}.itemCount`, 0, 0), optInt(stock.partialCount, `${p}.partialCount`, 0, 0)]);
        if (stock.lastPurchaseTimestamp !== undefined && stock.lastPurchaseTimestamp !== null) purchaseTimes[type] = int(stock.lastPurchaseTimestamp, `${p}.lastPurchaseTimestamp`, 0);
    }

    const spin = spinIn
        ? {
            currentChestId: optInt(spinIn.CurrentChestId, "DailySpinData.CurrentChestId", 0, 0),
            numChestsReceivedOfCurrentChestId: optInt(spinIn.NumChestsReceivedOfCurrentChestId, "DailySpinData.NumChestsReceivedOfCurrentChestId", 0, 0),
            numPunchesOnCurrentChest: optInt(spinIn.NumPunchesOnCurrentChest, "DailySpinData.NumPunchesOnCurrentChest", 0, 0),
            timeOfLastSpinInMilliseconds: optInt(spinIn.TimeOfLastSpinInMilliseconds, "DailySpinData.TimeOfLastSpinInMilliseconds", 0, 0),
            numSpinsSinceReceivedChest: optInt(spinIn.NumSpinsSinceReceivedChest, "DailySpinData.NumSpinsSinceReceivedChest", 0, 0)
        }
        : null;
    const spinExtra = spinIn
        ? {
            EarnedRepeatableRewardIds: list(spinIn.EarnedRepeatableRewardIds, "DailySpinData.EarnedRepeatableRewardIds").map((v, i) => int(v, `DailySpinData.EarnedRepeatableRewardIds[${i}]`)),
            EarnedNonRepeatableRewardIds: list(spinIn.EarnedNonRepeatableRewardIds, "DailySpinData.EarnedNonRepeatableRewardIds").map((v, i) => int(v, `DailySpinData.EarnedNonRepeatableRewardIds[${i}]`)),
            NumSpinsSinceReceivedExtraSpin: optInt(spinIn.NumSpinsSinceReceivedExtraSpin, "DailySpinData.NumSpinsSinceReceivedExtraSpin", 0, 0)
        }
        : null;

    const readLayout = (l: Json, p: string) => {
        obj(l, p);
        return {
            oldId: l.layoutId === null || l.layoutId === undefined ? null : key(long(l.layoutId, `${p}.layoutId`)),
            name: optText(l.name, `${p}.name`),
            zoneId: zoneName(optText(l.zoneId, `${p}.zoneId`)),
            lightingId: optInt(l.lightingId, `${p}.lightingId`, 0),
            musicId: optInt(l.musicId, `${p}.musicId`, 0),
            extraInfo: json(l.extraInfo ?? {}, `${p}.extraInfo`, 1024 * 1024),
            decorations: json(list(l.decorationsLayout, `${p}.decorationsLayout`, 5_000), `${p}.decorationsLayout`),
            created: optInt(l.createdDate, `${p}.createdDate`, Date.now(), 0),
            modified: optInt(l.lastModifiedDate, `${p}.lastModifiedDate`, Date.now(), 0),
            memberOnly: l.memberOnly !== false
        };
    };
    const layouts = layoutsIn.map((l, i) => readLayout(l, `IglooLayouts.Layouts[${i}]`));
    const activeLayout = iglooIn?.activeLayout ? readLayout(iglooIn.activeLayout, "IglooData.Data.activeLayout") : null;
    const activeLayoutId = iglooIn?.activeLayoutId === null || iglooIn?.activeLayoutId === undefined ? activeLayout?.oldId ?? null : key(long(iglooIn.activeLayoutId, "IglooData.Data.activeLayoutId"));
    if (activeLayout && activeLayout.oldId !== null && !layouts.some((l) => l.oldId === activeLayout.oldId)) layouts.push(activeLayout);
    const visibility = optInt(iglooIn?.visibility, "IglooData.Data.visibility", 2, 0);
    const maxIglooLayouts = optInt(iglooIn?.maxIglooLayouts, "IglooData.Data.maxIglooLayouts", 3, 0);

    const decorationEntries = Object.entries(decorationsIn);
    if (decorationEntries.length > 10_000) fail("DecorationInventory.inventory", "has too many entries");
    const decorations = decorationEntries.map(([id, count]) => {
        const parts = text(id, "DecorationInventory.inventory key", 64).split(":");
        if (parts.length < 2 || parts.length > 3 || !parts.every((s) => /^-?\d+$/.test(s))) fail(`DecorationInventory.inventory.${id}`, "is not a decoration id");
        const customId = parts.length > 2 ? parseJson(parts[2]) : null;
        if (customId !== null) long(customId, `DecorationInventory.inventory.${id}`);
        return [int(Number(parts[0]), `DecorationInventory.inventory.${id}`), int(Number(parts[1]), `DecorationInventory.inventory.${id}`), customId, int(count, `DecorationInventory.inventory.${id}`, 0)] as const;
    });

    const tutorials = tutorialsIn.map((v, i) => int(v, `Tutorials.Bytes[${i}]`));

    const taskDay = tasksIn && tasksIn.Day !== undefined && tasksIn.Day !== null ? Math.floor(int(tasksIn.Day, "DailyTaskProgress.Day", 0) / DAY_MS) : null;
    const tasks = list(tasksIn?.Tasks, "DailyTaskProgress.Tasks", 500).map((t, i) => {
        const p = `DailyTaskProgress.Tasks[${i}]`;
        obj(t, p);
        return { id: text(t.taskId, `${p}.taskId`), counter: optInt(t.counter, `${p}.counter`, 0, 0), claimed: t.claimed === true };
    });

    const equippedTube = optInt(obj(data.Tube, "Tube", true)?.EquippedTubeId, "Tube.EquippedTubeId", 0, 0);
    const fishingDay = optInt(data.FishingDailyLimitDay, "FishingDailyLimitDay", 0, 0);
    const fishingCount = optInt(data.FishingDailyLimitPlayCount, "FishingDailyLimitPlayCount", 0, 0);
    const savedLocalOutfits = optText(data.SavedLocalOutfits, "SavedLocalOutfits", MAX_JSON_BYTES);
    const playtimeIn = obj(data.Playtime, "Playtime", true);
    const playtimeSeconds = playtimeIn ? optInt(playtimeIn.TotalSeconds, "Playtime.TotalSeconds", 0, 0) : 0;
    const firstName = optText(registrationIn?.firstName, "RegistrationProfile.firstName");

    const summary: ImportSummary = { equipment: 0, quests: quests.length, iglooLayouts: layouts.length };

    db.inTransaction(() => {
        db.getOrCreatePlayer(username);
        for (const table of CLEARED_TABLES) {
            db.db.prepare(`DELETE FROM "${table}" WHERE username = ?`).run(username);
        }

        db.db.prepare("UPDATE players SET profile_colour = ?, equipped_tube = ?, updated_at = CURRENT_TIMESTAMP WHERE username = ?").run(colour, equippedTube, username);
        if (dateCreated !== null && dateCreated > 0) {
            db.db.prepare("UPDATE players SET created_at = ? WHERE username = ?").run(sqliteTimestamp(dateCreated), username);
        }
        db.db.prepare("INSERT OR IGNORE INTO player_assets (username) VALUES (?)").run(username);
        db.db.prepare("UPDATE player_assets SET coins = ?, saved_outfit_slots = ? WHERE username = ?").run(coins, savedOutfitSlots, username);

        const insertEquipment = db.db.prepare("INSERT INTO equipment (username, date_time_created, definition_id, parts_json) VALUES (?, ?, ?, ?)");
        const newIds = new Map<string, number>();
        for (const e of [...equipment, ...outfitExtra]) {
            if (newIds.has(e.oldId)) continue;
            const result = insertEquipment.run(username, e.dateTimeCreated, e.definitionId, e.partsJson);
            newIds.set(e.oldId, Number(result.lastInsertRowid));
        }
        summary.equipment = newIds.size;

        const insertOutfit = db.db.prepare("INSERT INTO outfit (username, equipment_id) VALUES (?, ?)");
        for (const e of outfitExtra) insertOutfit.run(username, newIds.get(e.oldId)!);

        const insertSaved = db.db.prepare("INSERT INTO saved_outfits (username, outfit_slot, parts, colour) VALUES (?, ?, ?, ?) ON CONFLICT(username, outfit_slot) DO UPDATE SET parts = excluded.parts, colour = excluded.colour");
        for (const o of savedOutfits) {
            insertSaved.run(username, o.slot, JSON.stringify(o.parts.map((id) => newIds.get(id)).filter((id) => id !== undefined)), o.colour);
        }

        for (const { table, column, values } of assetRows) {
            const insert = db.db.prepare(`INSERT OR IGNORE INTO "${table}" (username, ${column}) VALUES (?, ?)`);
            for (const value of values) insert.run(username, value);
        }
        const insertList = db.db.prepare("INSERT INTO player_asset_lists (username, list_name, items_json) VALUES (?, ?, ?)");
        for (const { field, json: items } of assetLists) insertList.run(username, field, items);

        const insertXP = db.db.prepare("INSERT INTO mascot_xp (username, mascot_name, xp_amount) VALUES (?, ?, ?)");
        for (const [name, xp] of mascotXP) insertXP.run(username, name, xp);
        const level = db.getProgressionLevel(username);
        const insertGrant = db.db.prepare("INSERT OR IGNORE INTO progression_equipment_grants (username, level) VALUES (?, ?)");
        for (const unlock of config.progressionUnlockEquipment) if (unlock.Level <= level) insertGrant.run(username, unlock.Level);

        const insertCurrency = db.db.prepare("INSERT INTO collectible_currencies (username, currency_type, amount) VALUES (?, ?, ?)");
        for (const [name, amount] of currencies) insertCurrency.run(username, name, amount);

        const insertQuest = db.db.prepare("INSERT INTO quests (username, quest_id, status, times_completed, unlock_time, completed_time) VALUES (?, ?, ?, ?, ?, ?)");
        const insertObjective = db.db.prepare("INSERT OR IGNORE INTO quest_objectives (username, quest_id, objective_id) VALUES (?, ?, ?)");
        const seenQuests = new Set<string>();
        for (const q of quests) {
            if (seenQuests.has(q.id)) continue;
            seenQuests.add(q.id);
            insertQuest.run(username, q.id, q.status, q.times, q.unlock, q.completed);
            for (const o of q.objectives) insertObjective.run(username, q.id, o);
        }

        db.db.prepare("INSERT INTO tutorial_progress (username, tutorial_data) VALUES (?, ?)").run(username, JSON.stringify(tutorials.length > 0 ? tutorials : new Array(16).fill(-1)));

        const insertBreadcrumb = db.db.prepare("INSERT OR IGNORE INTO breadcrumbs (username, breadcrumb_id) VALUES (?, ?)");
        for (const id of breadcrumbs) insertBreadcrumb.run(username, id);
        setExtra(username, "BreadcrumbTypes", breadcrumbTypes);

        const insertRoom = db.db.prepare("INSERT INTO room_collectibles (username, room, path, collected_at) VALUES (?, ?, ?, ?) ON CONFLICT(username, room, path) DO UPDATE SET collected_at = excluded.collected_at");
        for (const [room, path, at] of roomRows) insertRoom.run(username, room, path, at);

        const insertClaimed = db.db.prepare("INSERT OR IGNORE INTO claimed_rewards (username, reward_id) VALUES (?, ?)");
        for (const id of claimed) insertClaimed.run(username, id);

        if (spin) db.saveDailySpinData(username, spin);
        setExtra(username, "DailySpinExtra", spinExtra);

        const insertConsumable = db.db.prepare("INSERT INTO consumable_inventory (username, consumable_type, item_count, partial_count) VALUES (?, ?, ?, ?)");
        for (const [type, count, partial] of consumables) insertConsumable.run(username, type, count, partial);
        setExtra(username, "ConsumablePurchaseTimes", purchaseTimes);

        const layoutIds = new Map<string, number>();
        const insertLayout = db.db.prepare(`INSERT INTO igloo_layouts (layout_id, username, name, zone_id, lighting_id, music_id, extra_info_json, decorations_layout_json, created_date, last_modified_date, member_only)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const l of layouts) {
            if (l.oldId !== null && layoutIds.has(l.oldId)) continue;
            const id = newLayoutId();
            if (l.oldId !== null) layoutIds.set(l.oldId, id);
            insertLayout.run(id, username, l.name, l.zoneId, l.lightingId, l.musicId, l.extraInfo, l.decorations, l.created, l.modified, l.memberOnly ? 1 : 0);
        }
        db.db.prepare("INSERT INTO igloo_data (username, visibility, active_layout_id, max_igloo_layouts) VALUES (?, ?, ?, ?)")
            .run(username, visibility, activeLayoutId !== null ? layoutIds.get(activeLayoutId) ?? null : null, maxIglooLayouts || 3);
        setExtra(username, "IglooSlots", iglooSlots);
        setExtra(username, "IglooMaxLayouts", maxIglooLayouts);
        setExtra(username, "ProfileDateCreated", dateCreated);

        const insertDecoration = db.db.prepare("INSERT INTO decoration_inventory (username, definition_id, type, custom_id, count) VALUES (?, ?, ?, ?, ?)");
        const seenDecorations = new Set<string>();
        for (const [definitionId, type, customId, count] of decorations) {
            const k = `${definitionId}:${type}:${customId ?? ""}`;
            if (seenDecorations.has(k)) continue;
            seenDecorations.add(k);
            insertDecoration.run(username, definitionId, type, customId, count);
        }

        if (taskDay !== null && taskDay === db.currentTaskDay()) {
            const insertTask = db.db.prepare("INSERT INTO daily_tasks (username, task_id, counter, day, claimed) VALUES (?, ?, ?, ?, ?) ON CONFLICT(username, task_id) DO UPDATE SET counter = excluded.counter, day = excluded.day, claimed = excluded.claimed");
            for (const t of tasks) insertTask.run(username, t.id, t.counter, taskDay, t.claimed ? 1 : 0);
        }

        setExtra(username, "Playtime", null);
        setPlaytimeSeconds(username, playtimeSeconds);
        setExtra(username, "JetpackReboot", data.JetpackReboot ?? null);
        setExtra(username, "ClothingCatalog", data.ClothingCatalog ?? null);
        setExtra(username, "SavedLocalOutfits", savedLocalOutfits);
        setExtra(username, "FishingDailyLimit", fishingDay > 0 ? { Day: fishingDay, Count: fishingCount } : null);
        setExtra(username, "RegistrationExtra", firstName ? { firstName } : null);
    });

    return summary;
}
