// Room population cap (ROOM_CAP): population bars scaled to the cap, the
// join gate that refuses a full room or igloo with CP_ROOM_FULL, and the
// room-full retry routed to the first world with space. Each section runs
// its own throwaway web API, so one section's full rooms never leak into
// the next.
import { startWebApi, makeChecker, type WebApi } from "./lib/harness.ts";
import { createPlayer } from "./lib/mix-client.ts";
import { roomCap, populationScaleFor } from "../web-api/src/utils/roomCap.ts";

const { check, finish } = makeChecker();
const logs: string[] = [];

const basic = (swid: string) => ({ Authorization: "Basic " + btoa(`${swid}:x`), "Content-Type": "application/json" });
let playerNo = 0;
/** A new player on `api`; returns its swid. */
async function player(api: WebApi): Promise<string> {
  const swid = `{CAP-${process.pid}-${++playerNo}}`;
  await createPlayer(api.base, api.dbPath, swid, `Cap${playerNo}`);
  return swid;
}
function joinRoom(api: WebApi, swid: string, world = "Iceberg", room = "Town", headers: Record<string, string> = {}) {
  return fetch(`${api.base}/game/v1/worlds/${world}/language/en/rooms/${room}/players`, {
    method: "POST", headers: { ...basic(swid), ...headers }, body: "{}",
  });
}

// ---- Task 1: the cap setting and the population bars ----
{
  const at100 = [0, 1, 16, 17, 33, 34, 66, 67, 99, 100, 250].map((n) => populationScaleFor(n, 100));
  check(at100.join(",") === "0,1,1,2,2,3,3,4,4,5,5", `scale at cap 100 (${at100})`);
  check(populationScaleFor(29, 30) === 4 && populationScaleFor(30, 30) === 5, "FIVE exactly at cap 30");
  for (const bad of [undefined, "", "abc", "0", "-5", "2.5"]) {
    if (bad === undefined) delete process.env.ROOM_CAP; else process.env.ROOM_CAP = bad;
    check(roomCap() === 100, `ROOM_CAP=${JSON.stringify(bad)} falls back to 100`);
  }
  process.env.ROOM_CAP = "3";
  check(roomCap() === 3, "ROOM_CAP=3 is read");
  delete process.env.ROOM_CAP;

  const api = await startWebApi({ env: { ROOM_CAP: "3", ALLOW_SWID_AUTH: "1" } });
  try {
    const swids: string[] = [];
    for (let i = 0; i < 3; i++) { swids.push(await player(api)); await joinRoom(api, swids[i]!); }
    const pops: any = await (await fetch(`${api.base}/game/v1/roomPopulation/Iceberg`, { headers: basic(swids[0]!) })).json();
    const town = pops.roomPopulations.find((p: any) => p.identifier.zoneId.name === "Town");
    check(town?.populationScaled === 5, `3 players in Town at ROOM_CAP=3 shows FIVE (${town?.populationScaled})`);
  } finally {
    logs.push(api.logs());
    await api.stop();
  }
}

finish(logs.join("\n"));
