import { getUtfString } from "../wire-helpers.ts";
import { SFSObjectWriter, encodePacket, type SFSObjectData } from "../sfs-wire.ts";
import type { HandlerContext } from "./context.ts";
import { logSafe } from "../log-safe.ts";
import { zoneOfRoom } from "../scene-switches.ts";

// "task.p" - sent when a collectible (shell, gem...) is picked up. `id` =
// item path, `t` = collectible type, `p` = position (Vec3). The answer is
// "reward.room" with a SignedResponse<InRoomRewards> {room: zone name,
// collected: {path: time}}; the client posts that to the web API's
// /reward/v1/room, which saves the currency. Without it nothing is saved.
// The web API decides what pays (paths in its pickupables data, respawn
// times on its own clock), so this only relays what was picked up.
const MAX_ID_LENGTH = 512;

export function handlePickup(innerParams: SFSObjectData, ctx: HandlerContext): void {
  const id = getUtfString(innerParams, "id");
  const collectibleType = getUtfString(innerParams, "t");
  const room = zoneOfRoom(ctx.session.roomName);
  if (!id || id.length > MAX_ID_LENGTH || !room) {
    console.log(`[${new Date().toISOString()}] ${ctx.peer} - task.p pickup ignored (id=${logSafe((id ?? "?").slice(0, 80))}, room=${logSafe(room || "?")})`);
    return;
  }
  const reward = { goodUntil: 0, signature: "", swid: "", data: { room, collected: { [id]: Date.now() } } };
  const params = new SFSObjectWriter()
    .putUtfString("c", "reward.room")
    .putSFSObject("p", new SFSObjectWriter().putUtfString("reward", JSON.stringify(reward)));
  ctx.send(encodePacket(1, 13, params));
  console.log(`[${new Date().toISOString()}] ${ctx.peer} - task.p pickup in ${logSafe(room)} (id=${logSafe(id)}, type=${logSafe(collectibleType ?? "?")}) -> reward.room`);
}
