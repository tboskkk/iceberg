// Seats the already sitting players for someone who just joined.
//
// A late joiner is given "loc" Sitting (shown-state.ts), but the client only
// acts on it in AvatarLocomotionStateSetter, whose Start looks for an
// AvatarView that AvatarOutfitCombineManager's Start adds. When the lookup
// runs first it finds nothing and the penguin stands. Players who were in the
// room saw the l.a Interact on the seat instead, so the joiner is sent that.
//
// The joiner's scene, its decorations and the avatars load at their own pace
// and an Interact for something not loaded yet is lost, so it's sent at
// once and again a few times. A seat's FilterTriggerAction ignores a penguin
// who is already sitting. Each one also drops the avatar to the ground when
// the client acts on it (LocomotionReceiver.InterpolationDelay, 600 ms), so a
// SnapToPosition puts it back on the seat right after, and once more when the
// sit animation has played (the animation sets the position meanwhile).

import { SFSObjectWriter, encodePacket, type OutgoingPacket } from "./sfs-wire.ts";
import { getByRoomExcluding, isRegistered } from "./session-registry.ts";
import { STATE_SITTING } from "./shown-state.ts";
import type { HandlerContext } from "./handlers/context.ts";
import type { Session } from "./session.ts";

const ACTION_INTERACT = 2;
const ACTION_SNAP_TO_POSITION = 11;
const REPLAY_AT_MS = [250, 1200, 2500, 5000, 9000];
const SNAP_AFTER_MS = [750, 3500];
// Only once they're on the seat: until then the joiner sees them live.
const SEATED_MS = 2500;

function locomotion(session: Session, position: number[], action: number, object?: string): OutgoingPacket {
  const p = new SFSObjectWriter()
    .putFloatArray("p", position)
    .putByte("a", action)
    .putInt("senderId", session.userId)
    .putLong("t", BigInt(Date.now()));
  if (object !== undefined) p.putUtfString("o", object);
  return encodePacket(1, 13, new SFSObjectWriter().putUtfString("c", "l.a").putSFSObject("p", p));
}

function replay(ctx: HandlerContext): void {
  const { session } = ctx;
  if (!isRegistered(session)) return;
  for (const { session: other } of getByRoomExcluding(session.roomName, session.userId)) {
    const shown = other.shown;
    const position = other.lastPosition;
    if (shown?.state !== STATE_SITTING || !position || Date.now() - shown.since < SEATED_MS) continue;
    ctx.send(locomotion(other, position, ACTION_INTERACT, JSON.stringify({ type: 0, id: shown.path, tag: "" })));
    console.log(`[${new Date().toISOString()}] ${ctx.peer} <- seat replay (u=${other.userId} on ${shown.path.slice(-60)})`);
    for (const after of SNAP_AFTER_MS) setTimeout(() => {
      // Still on the same seat, and both still here.
      if (other.shown !== shown || !isRegistered(session) || !isRegistered(other)) return;
      ctx.send(locomotion(other, other.lastPosition ?? position, ACTION_SNAP_TO_POSITION));
    }, after);
  }
}

// Called with the joiner's first l.a: their scene is up.
export function replaySeatsTo(ctx: HandlerContext): void {
  for (const ms of REPLAY_AT_MS) setTimeout(() => replay(ctx), ms);
}
