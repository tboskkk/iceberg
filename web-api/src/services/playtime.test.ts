import { afterAll, beforeAll, expect, test } from "bun:test";

let databaseModule: typeof import("../database.ts") | undefined;
let playtimeModule: typeof import("./playtime.ts") | undefined;

beforeAll(async () => {
    process.env.ICEBERG_DB_PATH = ":memory:";
    databaseModule = await import("../database.ts");
    playtimeModule = await import("./playtime.ts");
});

afterAll(() => {
    databaseModule?.closeDatabase();
});

test("includes uncredited time from a live session", () => {
    if (!databaseModule || !playtimeModule) throw new Error("Playtime test database was not initialized");

    const username = "playtime-live-session";
    const creditedAt = Date.now() - 5_000;
    databaseModule.db.prepare("INSERT INTO player_playtime (username, total_ms, credited_until) VALUES (?, ?, ?)")
        .run(username, 120_000, creditedAt);
    databaseModule.db.prepare("INSERT INTO playtime_sessions (session_id, username, credited_at) VALUES (?, ?, ?)")
        .run(9001, username, creditedAt);

    const seconds = playtimeModule.getPlaytimeSeconds(username);
    expect(seconds).toBeGreaterThanOrEqual(124);
    expect(seconds).toBeLessThanOrEqual(126);
});

test("does not count stale sessions as live playtime", () => {
    if (!databaseModule || !playtimeModule) throw new Error("Playtime test database was not initialized");

    const username = "playtime-stale-session";
    databaseModule.db.prepare("INSERT INTO playtime_sessions (session_id, username, credited_at) VALUES (?, ?, ?)")
        .run(9002, username, Date.now() - 86_400_001);

    expect(playtimeModule.getPlaytimeSeconds(username)).toBeNull();
});
