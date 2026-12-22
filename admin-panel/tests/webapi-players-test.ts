// web-api admin listener: player search, profile, history and stats
// (players.view / dashboard.view). Player text comes back as stored;
// escaping it is the panel's job.
import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { startWebApi, makeChecker } from "../../tools/lib/harness.ts";
import { createPlayer } from "../../tools/lib/mix-client.ts";
import { signHeaders, type Actor } from "../shared/signing.ts";

const { check, finish } = makeChecker();
const REPO = resolve(import.meta.dir, "../..");
const SECRET = "d".repeat(64);
const PORT = 18491 + (process.pid % 300);
const env = { ALLOW_SWID_AUTH: "1", BUN_OPTIONS: `--preload=${REPO}/web-api/src/admin/index.ts`, ADMIN_PANEL_SECRET: SECRET, WEBAPI_ADMIN_PORT: String(PORT) };
const mod: Actor = { email: "mod@x.com", role: "moderator", extras: [] };

const api = await startWebApi({ env });
const admin = async (method: "GET" | "POST", path: string, body: unknown, action: string, actor = mod) => {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const headers = { "Content-Type": "application/json", ...signHeaders(SECRET, method, path, raw, actor, action) };
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers, body: method === "POST" ? raw : undefined });
      return { status: res.status, json: await res.json().catch(() => null) as any };
    } catch { await Bun.sleep(100); }
  }
  throw new Error("admin listener never came up");
};
const sql = (q: string, ...args: any[]) => { const d = new Database(api.dbPath); d.query(q).run(...args); d.close(); };

try {
  const HOSTILE = "<b>x</b>‮evil";
  await createPlayer(api.base, api.dbPath, "{wp-carol}", "WpCarol");
  await createPlayer(api.base, api.dbPath, "{wp-carl}", "WpCarl");
  await createPlayer(api.base, api.dbPath, "{wp-evil}", HOSTILE);
  for (let i = 0; i < 25; i++) await createPlayer(api.base, api.dbPath, `{wp-bulk${i}}`, `WpBulk${i}`);

  check((await admin("POST", "/player/search", { q: "WpCar" }, "dashboard.view")).status === 403, "search signed for another action → 403");
  let r = await admin("POST", "/player/search", { q: "{wp-carol}" }, "players.view");
  check(r.status === 200 && r.json?.players?.length === 1 && r.json.players[0].displayName === "WpCarol", `search by swid is exact (${JSON.stringify(r.json)})`);
  r = await admin("POST", "/player/search", { q: "wpcar" }, "players.view");
  check(r.json?.players?.map((p: any) => p.displayName).sort().join() === "WpCarl,WpCarol", `search by name prefix ignores case (${JSON.stringify(r.json)})`);
  r = await admin("POST", "/player/search", { q: "WpBulk" }, "players.view");
  check(r.json?.players?.length === 20, `search is capped at 20 (${r.json?.players?.length})`);
  r = await admin("POST", "/player/search", { q: "%" }, "players.view");
  check(r.status === 200 && r.json?.players?.length === 0, "LIKE wildcards in the query are literal");
  for (const q of ["", "x".repeat(65), 5, null]) {
    check((await admin("POST", "/player/search", { q }, "players.view")).status === 400, `search with ${JSON.stringify(q)?.slice(0, 20)} → 400`);
  }
  r = await admin("POST", "/player/search", { q: "<b>" }, "players.view");
  check(r.json?.players?.[0]?.displayName === HOSTILE, "a hostile display name comes back unchanged");

  // Profile + history after a few moderation events.
  sql("INSERT INTO mix_sanctions (swid, type, level, moderator, reason) VALUES ('{wp-carol}', 'TROLL', 1, 'panel:a@x', 'rude')");
  sql("INSERT INTO mix_bans (swid, kind, until, set_by, reason) VALUES ('{wp-carol}', 'ban', ?, 'panel:a@x', 'spam')", new Date(Date.now() + 3_600_000).toISOString());
  sql("INSERT INTO moderation_mutes (swid, until, set_by, set_by_rank, reason) VALUES ('{wp-carol}', ?, 'game:Boss', 'admin', 'loud')", new Date(Date.now() + 600_000).toISOString());
  sql("INSERT INTO mix_reports (reporter_swid, reported_swid, reason, source) VALUES ('{wp-carl}', '{wp-carol}', 'ChatSwearing', 'cpi')");
  sql("INSERT INTO mix_reports (reporter_swid, reported_swid, reason, source, status) VALUES ('{wp-carl}', '{wp-carol}', 'Spamming', 'mix', 'dismissed')");
  sql("INSERT INTO mix_reports (reporter_swid, reported_swid, reason, source) VALUES ('{wp-carol}', '{wp-carl}', 'Mean', 'cpi')");

  r = await admin("POST", "/player/profile", { swid: "{wp-carol}" }, "players.view");
  const p = r.json;
  check(r.status === 200 && p?.swid === "{wp-carol}" && p?.displayName === "WpCarol" && typeof p?.username === "string" && p?.role === "player", `profile identity (${JSON.stringify(p)})`);
  check(typeof p?.createdAt === "string", "profile has createdAt");
  check(p?.ban?.reason === "spam" && p?.mute?.reason === "loud", "profile has the active ban and mute");
  check(p?.counts?.reportsOpen === 1 && p?.counts?.reportsTotal === 2 && p?.counts?.sanctions === 1, `profile counts (${JSON.stringify(p?.counts)})`);
  check((await admin("POST", "/player/profile", { swid: "{nobody}" }, "players.view")).status === 404, "unknown swid → 404");
  check((await admin("POST", "/player/profile", { swid: "nobraces" }, "players.view")).status === 400, "a malformed swid → 400");

  r = await admin("POST", "/player/history", { swid: "{wp-carol}" }, "players.view");
  const h = r.json;
  check(h?.sanctions?.length === 1 && h.sanctions[0].reason === "rude", "history: sanctions");
  check(h?.bans?.length === 1 && h.bans[0].set_by === "panel:a@x", "history: bans with who");
  check(h?.mutes?.length === 1 && h.mutes[0].set_by === "game:Boss", "history: mutes with who");
  check(h?.reportsAgainst?.length === 2 && h.reportsAgainst[0].reason === "Spamming", `history: reports against, newest first (${JSON.stringify(h?.reportsAgainst)})`);
  check(h?.reportsBy?.length === 1 && h.reportsBy[0].reason === "Mean", "history: reports by");

  r = await admin("GET", "/stats", undefined, "dashboard.view");
  check(r.status === 200 && r.json?.openReports === 2 && r.json?.activeMutes === 1 && r.json?.activeBans === 1, `stats (${JSON.stringify(r.json)})`);

  // Directory: search, status filter, paging, row shape.
  r = await admin("POST", "/players/directory", { q: "WpCar" }, "players.view");
  check(r.status === 200 && r.json?.total === 2 && r.json.players.map((p: any) => p.displayName).sort().join() === "WpCarl,WpCarol", `directory search (${JSON.stringify(r.json)})`);
  const carolRow = r.json.players.find((p: any) => p.displayName === "WpCarol");
  check(typeof carolRow?.coins === "number" && typeof carolRow?.playtimeSeconds === "number" && "avatarThumbVersion" in carolRow && carolRow.banned === true, "directory rows carry coins, playtime, avatar versions and ban state");
  check((await admin("POST", "/players/directory", { q: "WpCar" }, "dashboard.view")).status === 403, "directory signed for another action → 403");
  r = await admin("POST", "/players/directory", { status: "banned" }, "players.view");
  check(r.json?.players?.some((p: any) => p.displayName === "WpCarol"), "directory status filter finds the banned player");
  r = await admin("POST", "/players/directory", { q: "%" }, "players.view");
  check(r.json?.total === 0, "directory LIKE wildcards in the query are literal");
  const page1 = await admin("POST", "/players/directory", { sort: "coins", dir: "asc", pageSize: 10, page: 1 }, "players.view");
  const page2 = await admin("POST", "/players/directory", { sort: "coins", dir: "asc", pageSize: 10, page: 2 }, "players.view");
  check(page1.json?.total >= 28 && page1.json.players.length === 10 && page2.json.players[0].swid !== page1.json.players[0].swid, "directory pages at the requested page size");

  // Sessions: a moderator never gets the Mix session id; an admin does.
  sql("INSERT INTO mix_user_sessions (session_id, swid, hashed_user_id, symmetric_key, created_at, last_activity) VALUES (991, '{wp-carol}', 'h', x'00', datetime('now'), datetime('now'))");
  const adm: Actor = { email: "adm@x.com", role: "admin", extras: [] };
  r = await admin("POST", "/players/sessions", {}, "players.view");
  const mixRow = r.json?.mix?.rows?.find((x: any) => x.swid === "{wp-carol}");
  check(r.status === 200 && Array.isArray(r.json?.cpi) && mixRow && !("sessionId" in mixRow), `sessions for a moderator omit the Mix session id (${JSON.stringify(r.json?.mix)})`);
  r = await admin("POST", "/players/sessions", {}, "players.view", adm);
  check(r.json?.mix?.rows?.find((x: any) => x.swid === "{wp-carol}")?.sessionId === "991", "sessions for an admin include the Mix session id");

  // Penguin pictures: 404/400 handling, then thumb and full come back as stored.
  check((await admin("POST", "/player/avatar", { swid: "{wp-carol}", thumb: true }, "players.view")).status === 404, "avatar with no picture yet → 404");
  check((await admin("POST", "/player/avatar", { swid: "{wp-nobody}", thumb: true }, "players.view")).status === 404, "avatar for an unknown player → 404");
  check((await admin("POST", "/player/avatar", { swid: "nobraces", thumb: true }, "players.view")).status === 400, "avatar with a malformed swid → 400");
  const carolDb = new Database(api.dbPath);
  const carolWho = carolDb.query("SELECT p.profile_colour AS colour FROM player_identity i LEFT JOIN players p ON p.username = i.username WHERE i.swid = ?").get("{wp-carol}") as { colour: number | null } | null;
  carolDb.close();
  const png = Buffer.alloc(2048, 7), thumb = Buffer.alloc(2048, 9);
  sql("INSERT INTO avatar_images (swid, png, thumb, colour, updated_at) VALUES (?, ?, ?, ?, ?)", "{wp-carol}", png, thumb, carolWho?.colour ?? 15, Date.now());
  r = await admin("POST", "/player/avatar", { swid: "{wp-carol}", thumb: true }, "players.view");
  check(r.status === 200 && Buffer.from(r.json.pngBase64, "base64").equals(thumb), "avatar thumb comes back as stored");
  r = await admin("POST", "/player/avatar", { swid: "{wp-carol}", thumb: false }, "players.view");
  check(r.status === 200 && Buffer.from(r.json.pngBase64, "base64").equals(png), "avatar full picture comes back as stored");
  r = await admin("POST", "/players/directory", { q: "WpCarol" }, "players.view");
  check(typeof r.json?.players?.[0]?.avatarThumbVersion === "number", "directory row reports the avatar version once a picture exists");
  r = await admin("POST", "/players/avatars", { swids: ["{wp-carol}", "{wp-carl}", "{wp-nobody}", "nobraces", 5] }, "players.view");
  check(r.status === 200 && typeof r.json?.avatars?.["{wp-carol}"]?.image === "number" && typeof r.json?.avatars?.["{wp-carol}"]?.thumb === "number" && !("{wp-carl}" in (r.json?.avatars ?? {})), `avatars batch answers per swid with a picture (${JSON.stringify(r.json)})`);
  check((await admin("POST", "/players/avatars", { swids: ["{wp-carol}"] }, "dashboard.view")).status === 403, "avatars signed for another action → 403");

  // Editor operations (players.edit) and the fallback-login verify route.
  r = await admin("POST", "/player/admin-payload", { swid: "{wp-carol}" }, "players.edit");
  check(r.status === 200 && r.json?.user?.identity?.displayName === "WpCarol" && typeof r.json.user.profile.colour === "number", `admin payload (${JSON.stringify(r.json?.user?.identity)})`);
  check((await admin("POST", "/player/admin-payload", { swid: "{wp-nobody}" }, "players.edit")).status === 404, "admin payload for an unknown player → 404");
  check((await admin("POST", "/player/admin-payload", { swid: "{wp-carol}" }, "dashboard.view")).status === 403, "admin payload signed for another action → 403");
  const carolName = r.json.user.identity.username as string;

  r = await admin("POST", "/player/edit", { swid: "{wp-carol}", changes: { displayName: "WpCarol2" } }, "players.edit");
  check(r.status === 200 && r.json?.username === carolName, "a moderator can change a basic field (display name)");
  r = await admin("POST", "/player/edit", { swid: "{wp-carol}", changes: { displayName: "WpCarol" } }, "players.edit");
  check(r.status === 200, "... and change it back");
  r = await admin("POST", "/player/edit", { swid: "{wp-carol}", changes: { username: "WpCarolNew" } }, "players.edit");
  check(r.status === 403, `a moderator can't rename players (${r.status})`);
  r = await admin("POST", "/player/edit", { swid: "{wp-carol}", changes: { mascotXP: { Rookie: 1000 } } }, "players.edit");
  check(r.status === 403, "a moderator can't set mascot XP");
  r = await admin("POST", "/player/role", { swid: "{wp-carol}", role: "moderator", actorSwid: null }, "players.edit");
  check(r.status === 403, "a moderator can't change roles (the route refuses)");
  r = await admin("POST", "/player/role", { swid: "{wp-carol}", role: "moderator", actorSwid: "{wp-adm}" }, "players.edit", adm);
  check(r.status === 200, `an admin can change the role (${JSON.stringify(r.json)})`);
  r = await admin("POST", "/player/admin-payload", { swid: "{wp-carol}" }, "players.edit");
  check(r.json?.user?.identity?.role === "moderator", "the role change landed");
  r = await admin("POST", "/player/role", { swid: "{wp-carol}", role: "player", actorSwid: "{wp-adm}" }, "players.edit", adm);
  check(r.status === 200, "an admin can change it back");

  r = await admin("POST", "/player/quest", { swid: "{wp-carol}", op: "complete", quest: "AAC001Q001Intro" }, "players.edit", adm);
  check(r.status === 200, "an admin can complete a quest");
  r = await admin("POST", "/player/admin-payload", { swid: "{wp-carol}" }, "players.edit");
  check(r.json?.user?.quests?.list?.some((q: any) => q.questId === "AAC001Q001Intro" && q.status === 3), "the completed quest is in the payload");
  check((await admin("POST", "/player/quest", { swid: "{wp-carol}", op: "remove", quest: "AAC001Q001Intro" }, "players.edit")).status === 403, "a moderator can't remove quests (the route refuses)");
  r = await admin("POST", "/player/quest", { swid: "{wp-carol}", op: "remove", quest: "AAC001Q001Intro" }, "players.edit", adm);
  check(r.status === 200, "an admin can remove it again");

  // Password reset, then fallback-login verify against the new password.
  sql("UPDATE players SET role = 'admin' WHERE username = (SELECT username FROM player_identity WHERE swid = '{wp-carol}')");
  check((await admin("POST", "/player/password", { swid: "{wp-carol}", password: "x" }, "players.edit", adm)).status === 400, "a too-short password is refused");
  check((await admin("POST", "/player/password", { swid: "{wp-carol}", password: "carol-new-pass" }, "players.edit")).status === 403, "a moderator can't reset passwords (the route refuses)");
  r = await admin("POST", "/player/password", { swid: "{wp-carol}", password: "carol-new-pass" }, "players.edit", adm);
  check(r.status === 200, "an admin can reset the password");
  r = await admin("POST", "/login/verify", { username: carolName, password: "carol-new-pass" }, "dashboard.view");
  check(r.status === 200 && r.json?.swid === "{wp-carol}" && r.json?.gameRole === "admin", `login verify accepts the new password (${JSON.stringify(r.json)})`);
  r = await admin("POST", "/login/verify", { username: carolName, password: "wrong-password" }, "dashboard.view");
  check(r.status === 401 && r.json?.error === "invalid username or password", "login verify refuses a wrong password");
  r = await admin("POST", "/login/verify", { username: "wp-nobody", password: "whatever-1" }, "dashboard.view");
  check(r.status === 401 && r.json?.error === "invalid username or password", "... and an unknown user, the same way");
  r = await admin("POST", "/player/password", { swid: "{wp-carl}", password: "carl-pass-123" }, "players.edit", adm);
  check(r.status === 200, "an admin can set Carl's password");
  const carlName = (await admin("POST", "/player/admin-payload", { swid: "{wp-carl}" }, "players.edit", adm)).json?.user?.identity?.username;
  r = await admin("POST", "/login/verify", { username: carlName, password: "carl-pass-123" }, "dashboard.view");
  check(r.status === 401, "login verify refuses a non-staff game account");

  // Export + import round trip.
  r = await admin("POST", "/player/export", { swid: "{wp-carol}" }, "players.edit", adm);
  check(r.status === 200 && typeof r.json?.content === "string" && r.json.content.length > 0, "an admin can export player data");
  const exported = r.json.content as string;
  check((await admin("POST", "/player/export", { swid: "{wp-carol}" }, "players.edit")).status === 403, "a moderator can't export (the route refuses)");
  check((await admin("POST", "/player/import", { swid: "{wp-carol}", content: exported }, "players.edit")).status === 403, "a moderator can't import (the route refuses)");
  r = await admin("POST", "/player/import", { swid: "{wp-carol}", content: exported }, "players.edit", adm);
  check(r.status === 200, `an admin can import the exported data back (${JSON.stringify(r.json)})`);

  // Client versions for the live Home cards (after the import, so the
  // active session row inserted here can't make Carol "in game" for it).
  sql("INSERT INTO player_sessions (swid, username, room_name, world, client_version, confirmed, created_at, last_activity) VALUES ('{wp-carol}', (SELECT username FROM player_identity WHERE swid = '{wp-carol}'), 'Town', 'Iceberg', '1.15.0', 1, datetime('now'), datetime('now'))");
  r = await admin("POST", "/players/versions", { swids: ["{wp-carol}", "{wp-carl}", "{wp-nobody}", "nobraces", 5] }, "players.view");
  check(r.status === 200 && r.json?.versions?.["{wp-carol}"] === "1.15.0" && !("{wp-carl}" in (r.json?.versions ?? {})) && !("{wp-nobody}" in (r.json?.versions ?? {})), `versions answers per known active swid (${JSON.stringify(r.json)})`);
  check((await admin("POST", "/players/versions", { swids: ["{wp-carol}"] }, "dashboard.view")).status === 403, "versions signed for another action → 403");
} finally {
  await api.stop();
}
finish(api.logs());
