// Clients of every version share rooms: the content identifier in the signed
// room name always starts with "1", as the client's own room identifiers do,
// and the game server keys rooms by that full name. The caller's
// X-CP-Client-Version is only stored with the session. The date is the
// content date: the game's 332-day schedule on a loop.
import { Database } from "bun:sqlite";
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { startGameServer, GameClient, sleep } from "./lib/sfs-client.ts";
import { createPlayer } from "./lib/mix-client.ts";
import { buildContentIdentifier, contentDate, todayUtc } from "../web-api/src/utils/contentIdentifier.ts";

const { check, finish } = makeChecker();
const KEY = "test-join-key-" + Math.random().toString(36).slice(2);
process.env.JOIN_SIGNING_KEY = KEY;
const api = await startWebApi({ env: { ALLOW_SWID_AUTH: "1", JOIN_SIGNING_KEY: KEY } });
const sfs = await startGameServer(api, KEY);
const BASE = api.base;
const DEFAULT = "1.13.0";
const SHARED = "1";

const headers = (swid: string, version?: string): Record<string, string> => ({
  Authorization: "Basic " + btoa(`${swid}:x`), "Content-Type": "application/json",
  ...(version !== undefined ? { "X-CP-Client-Version": version } : {}),
});
const versionOf = (contentIdentifier: string | undefined) => contentIdentifier?.split(";")[0];
const roomVersion = (room: string | undefined) => versionOf(room?.split(":")[4]);
const joinRoom = async (swid: string, version?: string, room = "Town") => {
  const r = await fetch(`${BASE}/game/v1/worlds/Alpine/language/en/rooms/${room}/players`, { method: "POST", headers: headers(swid, version), body: "{}" });
  return ((await r.json()) as any).data;
};

// ---- the content date is the schedule day today plays ----
check(todayUtc(new Date("2026-11-09T23:59:59Z")) === "2026-11-09", "todayUtc just before midnight");
check(todayUtc(new Date("2026-11-10T00:00:00Z")) === "2026-11-10", "todayUtc at midnight");
for (const [now, plays] of [["2018-03-06", "2018-03-06"], ["2019-01-31", "2019-01-31"], ["2019-02-01", "2018-03-06"], ["2026-11-22", "2018-09-17"]]) {
  check(contentDate(new Date(`${now}T12:00:00Z`)) === plays, `${now} plays ${plays} (${contentDate(new Date(`${now}T12:00:00Z`))})`);
}
check(buildContentIdentifier(new Date("2026-11-22T12:00:00Z")) === "1;live;2018-09-17;NONE", "content identifier: 1, content version, date, test group");
const dateOf = (id: string | undefined) => id?.split(";")[2];
const todayish = (id: string | undefined) => dateOf(id) === contentDate() || dateOf(id) === contentDate(new Date(Date.now() - 2000));

try {
  const A = "{A1A1A1A1-0000-0000-0000-000000000001}";
  const B = "{B2B2B2B2-0000-0000-0000-000000000002}";
  const C = "{C3C3C3C3-0000-0000-0000-000000000003}";
  await createPlayer(BASE, api.dbPath, A, "VerA");
  await createPlayer(BASE, api.dbPath, B, "VerB");
  await createPlayer(BASE, api.dbPath, C, "VerC");

  // ---- signed room name ----
  check(roomVersion((await joinRoom(A, "1.16.1.1"))?.room) === SHARED, "join with 1.16.1.1 -> the shared room");
  check(roomVersion((await joinRoom(A))?.room) === SHARED, "join without a version -> the shared room");
  const storedVersion = (sessionId: unknown) => {
    const d = new Database(api.dbPath, { readonly: true });
    try { return (d.query("SELECT client_version v FROM player_sessions WHERE session_id = ?").get(Number(sessionId)) as any)?.v; } finally { d.close(); }
  };
  const plain = storedVersion((await joinRoom(A))?.sessionId);
  check(plain === DEFAULT, `the session of a join without a version stores ${DEFAULT} (${plain})`);
  for (const bad of ["1.16;evil", "1.16:x", "abc", "1.2.3.4.5", "1".repeat(40), ""]) {
    const joined = await joinRoom(A, bad);
    check(roomVersion(joined?.room) === SHARED && storedVersion(joined?.sessionId) === DEFAULT, `malformed version ${JSON.stringify(bad.slice(0, 12))} -> the shared room, stored as the default`);
  }
  const newer = await joinRoom(A, "1.16.1.1");
  const fullRoom = newer?.room as string;
  check(storedVersion(newer?.sessionId) === "1.16.1.1", `the session stores the client's version (${storedVersion(newer?.sessionId)})`);
  // The client splits the name on ":" and the content on ";" (RoomIdentifier, ContentIdentifier).
  check(fullRoom.split(":")[4]!.split(";").length === 4, "the content identifier has the 4 parts the client reads");
  check(fullRoom.split(":").length === 5 && fullRoom.startsWith("Alpine:en:Town::"), `room name keeps its shape (${fullRoom})`);

  // Igloos too.
  const igloo = await fetch(`${BASE}/game/v1/igloos/language/en/players`, {
    method: "POST", headers: headers(A, "1.16.1.1"), body: JSON.stringify({ name: Object.keys(await import("../web-api/data/lots.json")).find((k) => k !== "default")!, instanceId: A }),
  });
  const iglooRoom = ((await igloo.json()) as any)?.data?.room as string | undefined;
  check(igloo.ok && roomVersion(iglooRoom) === SHARED, `igloo join gets the shared igloo (${igloo.status} ${iglooRoom})`);

  check(todayish(fullRoom.split(":")[4]), `signed room name carries today's content date (${fullRoom.split(":")[4]})`);
  check(todayish(iglooRoom?.split(":")[4]), `igloo room name carries today's content date (${iglooRoom})`);

  // ---- room list ----
  const list = async (version?: string) => (await (await fetch(`${BASE}/game/v1/rooms?language=en&rooms=Town&limit=1`, { headers: headers(A, version) })).json()) as any[];
  check(versionOf((await list("1.16.1.1"))[0]?.contentIdentifier) === SHARED, "room list for a 1.16 client names the shared rooms");
  check(versionOf((await list())[0]?.contentIdentifier) === SHARED, "and so does one without a version");
  check(todayish((await list())[0]?.contentIdentifier), "room list carries today's content date");

  // ---- populations count every version ----
  // Fresh sessions: B (default version) alone in Beach.
  const db = new Database(api.dbPath);
  db.run("DELETE FROM player_sessions");
  db.close();
  await joinRoom(B, undefined, "Beach");
  const population = async (version?: string) => {
    const r = (await (await fetch(`${BASE}/game/v1/roomPopulation/Alpine?language=en`, { headers: headers(C, version) })).json()) as any;
    return r.roomPopulations.find((p: any) => p.identifier.zoneId.name === "Beach");
  };
  const same = await population();
  const other = await population("1.16.1.1");
  check(same?.populationScaled !== undefined && same.populationScaled !== 0, `same-version viewer sees Beach occupied (${same?.populationScaled})`);
  check(other?.populationScaled === same?.populationScaled, `other-version viewer sees the same (${other?.populationScaled})`);
  check(versionOf(other?.identifier?.contentIdentifier) === SHARED, "population identifiers name the shared rooms");

  // ---- a player card matches the viewer's own room list on any version ----
  const card = (await (await fetch(`${BASE}/player/v1/id/${encodeURIComponent(B)}`, { headers: headers(C, "1.16.1.1") })).json()) as any;
  const loc = card.onlineLocation ?? card.data?.onlineLocation;
  check(!!loc?.contentIdentifier && loc.contentIdentifier === (await list("1.16.1.1"))[0]?.contentIdentifier, `card of a ${DEFAULT} player viewed by 1.16 is reachable (${loc?.contentIdentifier})`);

  // ---- game server: different versions share a room ----
  const a = new GameClient(api, sfs.port, A, "VerA"); a.clientVersion = "1.16.1.1";
  const b = new GameClient(api, sfs.port, B, "VerB");
  const c = new GameClient(api, sfs.port, C, "VerC"); c.clientVersion = "1.16.1.1";
  await a.connect(); await sleep(150);
  await b.connect(); await sleep(150);
  await c.connect(); await sleep(300);
  const pushes = sfs.logs().split("\n").filter((l) => l.includes("join room push"));
  const users = pushes.map((l) => l.match(/ul=(\d+)\)/)?.[1]);
  check(pushes.length === 3 && pushes.every((l) => l.includes("Town::1;")), `all three joins go to the same Town (${pushes.length} pushes)`);
  check(users.join() === "0,1,2", `each player finds the ones before them (${users})`);
  const cardA = (await (await fetch(`${BASE}/player/v1/id/${encodeURIComponent(A)}`, { headers: headers(B) })).json()) as any;
  const locA = cardA.onlineLocation ?? cardA.data?.onlineLocation;
  check(!!locA?.contentIdentifier && locA.contentIdentifier === (await list())[0]?.contentIdentifier, `card of a 1.16 player viewed by ${DEFAULT} is reachable (${locA?.contentIdentifier})`);
  a.sock.destroy(); b.sock.destroy(); c.sock.destroy();
} finally {
  sfs.stop();
  api.stop();
}
finish();
