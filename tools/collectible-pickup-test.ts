// Collectibles (shells, gems...): the client reports a pickup to the game
// server as "task.p" {id: path, t: type, p: position}. The game server
// answers "reward.room" with a SignedResponse<InRoomRewards> {room: zone
// name, collected: {path: time}}, and only then does the client post it to
// /reward/v1/room, which saves the currency. Before, task.p was only
// logged, so no pickup was ever saved and the exchange had nothing to pay.
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { startGameServer, GameClient, sleep } from "./lib/sfs-client.ts";
import { SFSObjectWriter } from "../smartfox-server/src/sfs-wire.ts";
import { getUtfString } from "../smartfox-server/src/wire-helpers.ts";

const { check, finish } = makeChecker();
const KEY = "test-join-key-" + Math.random().toString(36).slice(2);
const api = await startWebApi({ env: { ALLOW_SWID_AUTH: "1", JOIN_SIGNING_KEY: KEY } });
const gs = await startGameServer(api, KEY);
const SWID = "{pickup-1}";
const auth = { Authorization: "Basic " + btoa(`${SWID}:x`), "Content-Type": "application/json" };
const SHELL = "/Collectibles/Beach Exploration Collectible Container/AirBag Challenge/explorationCollectible_SeaShell (1)";
const pickup = (c: GameClient, id: string) =>
  c.ext13("task.p", new SFSObjectWriter().putUtfString("id", id).putUtfString("t", "Shell").putFloatArray("p", [6.86, 1.879, 12.41]));
const roomRewards = (c: GameClient) => c.ext.filter((e) => e.cmd === "reward.room").map((e) => JSON.parse(getUtfString(e.p, "reward") ?? "null"));
let client: GameClient | undefined;

try {
  client = new GameClient(api, gs.port, SWID, "Sheller", "Beach");
  await client.connect();
  await sleep(300);

  pickup(client, SHELL);
  await sleep(400);
  const got = roomRewards(client);
  check(got.length === 1, `a pickup gets one reward.room back (${got.length})`);
  const data = got[0]?.data;
  check(data?.room === "Beach" && typeof data?.collected?.[SHELL] === "number", `it names the zone and the picked-up path (${JSON.stringify(data)})`);

  // What the client does with it: post it to the web API, which saves the shell.
  let r = await fetch(`${api.base}/reward/v1/room`, { method: "POST", headers: auth, body: JSON.stringify(got[0]) });
  let body = await r.json() as any;
  check(r.ok && body.assets?.collectibleCurrencies?.Shell === 1, `posting it saves the shell (${JSON.stringify(body.assets?.collectibleCurrencies)})`);

  // And the exchange now has something to pay.
  const coinsBefore = body.assets.coins as number;
  r = await fetch(`${api.base}/reward/v1/exchangeall`, { method: "POST", headers: auth, body: "{}" });
  body = await r.json() as any;
  check(r.ok && body.assets.coins > coinsBefore && !body.assets.collectibleCurrencies?.Shell, `the exchange turns it into coins (${coinsBefore} -> ${body.assets?.coins})`);

  // Odd input doesn't break the connection.
  client.ext13("task.p", new SFSObjectWriter().putUtfString("t", "Shell"));
  client.ext13("task.p", new SFSObjectWriter().putUtfString("id", "x".repeat(5000)));
  await sleep(300);
  check(roomRewards(client).length === 1 && !client.closed, "a pickup with no id, or an absurd one, gets nothing and keeps the connection");
} finally {
  client?.sock?.destroy();
  gs.stop?.();
  await api.stop();
}
finish(api.logs());
