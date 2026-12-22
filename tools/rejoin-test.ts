// Joining a room again at once, as the client does after a minigame: the old
// connection is out of the room before the new one joins. The new one never
// hears about it (the client would mistake it for the player), and everyone
// else sees the player leave and then arrive, never the other way round.
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { startGameServer, GameClient, sleep } from "./lib/sfs-client.ts";
import { SFSObjectWriter, SFSDataType, type SFSValue } from "../smartfox-server/src/sfs-wire.ts";

const { check, finish } = makeChecker();
const KEY = "test-join-key-" + Math.random().toString(36).slice(2);
const api = await startWebApi({ env: { ALLOW_SWID_AUTH: "1", JOIN_SIGNING_KEY: KEY } });
const gs = await startGameServer(api, KEY);
const clients: GameClient[] = [];

/** Notes room arrivals and departures in the order they came in. */
class Watched extends GameClient {
  order: string[] = [];
  override onData(d: Buffer) {
    const added = this.added.length, removed = this.removed.length;
    super.onData(d);
    // One read may hold several packets, so ties are settled by the server's log below.
    for (const id of this.removed.slice(removed)) this.order.push(`left ${id}`);
    for (const { id } of this.added.slice(added)) this.order.push(`joined ${id}`);
  }
}
const join = async (swid: string, name: string) => { const c = new Watched(api, gs.port, swid, name); clients.push(c); await c.connect(); return c; };
const walk = (c: GameClient) => c.action(0);
const occupants = (c: GameClient) => {
  const ul = c.joinReplies.at(-1)?.ul;
  return ul?.type === SFSDataType.SFS_ARRAY ? (ul.value as SFSValue[]).map((u) => (u.value as SFSValue[])[0]!.value as number) : [];
};
const isOnline = async (asker: GameClient, swid: string) => {
  const list = await fetch(`${api.base}/player/v1/id/online`, { method: "POST", headers: asker.auth(), body: JSON.stringify([swid]) }).then((r) => r.json());
  return Array.isArray(list) && list.includes(swid);
};

async function rejoin(what: string, swid: string, name: string, logout: boolean, watcher: Watched) {
  const old = await join(swid, name);
  walk(old);
  await sleep(200);
  check(watcher.added.some((a) => a.id === old.myId), `${what}: the other player sees them first`);
  watcher.order = [];
  if (logout) {
    old.ext13("zone.logout", new SFSObjectWriter());
    await sleep(50);
    check(watcher.order.includes(`left ${old.myId}`), `${what}: logging out takes them out of the room at once`);
    check(!old.closed, `${what}: while the old connection is still open`);
  }
  const next = await join(swid, name);
  // The player's position comes right away, before the old connection has closed.
  walk(next);
  // The old connection says something more; the room must not hear it.
  if (!old.closed) walk(old);
  for (let i = 0; i < 30 && !old.closed; i++) await sleep(50);
  await sleep(300);

  check(old.closed && !next.closed, `${what}: the old connection is closed, the new one stays`);
  check(occupants(next).length > 0 && !occupants(next).includes(old.myId), `${what}: the join doesn't list the old connection (${occupants(next)})`);
  check(!next.added.some((a) => a.id === old.myId), `${what}: nor is it added as another player`);
  check(!next.removed.includes(old.myId), `${what}: nor does the new connection hear it left`);
  check(next.added.some((a) => a.id === watcher.myId), `${what}: the new connection sees the other player`);
  check(watcher.order.join() === `left ${old.myId},joined ${next.myId}`, `${what}: the other player sees them leave, then arrive (${watcher.order})`);
  const logs = gs.logs();
  const leftAt = logs.indexOf(`that user ${old.myId} left`), joinedAt = logs.indexOf(`that user ${next.myId} joined`);
  check(leftAt > 0 && leftAt < joinedAt, `${what}: the server sent them in that order`);
  check(logs.split(`that user ${old.myId} left`).length === 2, `${what}: and said they left only once`);
  check(await isOnline(watcher, swid), `${what}: the account is still shown online`);
  return next;
}

try {
  const watcher = await join("{rejoin-w}", "Watcher");
  walk(watcher);
  await rejoin("logging out first", "{rejoin-a}", "PlayerOne", true, watcher);
  const b = await rejoin("without logging out", "{rejoin-b}", "PlayerTwo", false, watcher);
  check(!watcher.closed && !b.closed, "nobody else is closed");

  // Logged out for good: nothing from it reaches the room, and it can't get back in.
  b.ext13("zone.logout", new SFSObjectWriter());
  await sleep(100);
  watcher.clear();
  walk(b);
  b.setCon(null);
  await sleep(200);
  check(watcher.ext.length === 0 && watcher.updates.length === 0 && watcher.added.length === 0, "a logged-out connection can't act in the room");
  check(!(await isOnline(watcher, "{rejoin-b}")), "and the account is offline");
} finally {
  for (const c of clients) c.sock?.destroy();
  gs.stop();
  await api.stop();
}
finish(api.logs() + gs.logs());
