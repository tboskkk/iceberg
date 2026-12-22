import type { SFSObjectData } from "./sfs-wire.ts";
import type { Session } from "./session.ts";
import type { HandlerContext } from "./handlers/context.ts";
import { activePartyNames } from "./parties.ts";
import { withAccount } from "./account.ts";
import { grantReward } from "./webapi-client.ts";
import { sendRewardPush } from "./reward-push.ts";

const ACTION_LAUNCH_THROW = 4;
const HIT_COINS = 5;
const THROW_WINDOW_MS = 4000;
const MAX_PENDING_THROWS = 8;

const holidayPartyActive = () => activePartyNames().some((name) => name.startsWith("holidayparty"));

export function onHolidayTargetThrow(session: Session, action: number): void {
  if (action !== ACTION_LAUNCH_THROW || !holidayPartyActive()) return;
  const now = Date.now();
  const throws = session.holidayTargetThrows.filter((at) => now - at < THROW_WINDOW_MS);
  throws.push(now);
  session.holidayTargetThrows = throws.slice(-MAX_PENDING_THROWS);
}

export function handleHolidayTargetHit(_params: SFSObjectData, ctx: HandlerContext): void {
  const { session } = ctx;
  if (!holidayPartyActive()) return;
  const now = Date.now();
  const throws = session.holidayTargetThrows.filter((at) => now - at < THROW_WINDOW_MS);
  if (throws.length === 0) {
    session.holidayTargetThrows = throws;
    return;
  }
  throws.shift();
  session.holidayTargetThrows = throws;
  withAccount(session, "holiday target hit", (account) =>
    grantReward(account, { coins: HIT_COINS }).then((granted) => {
      if (granted) sendRewardPush(ctx, { coins: HIT_COINS }, "holiday target hit");
    })
  );
}
