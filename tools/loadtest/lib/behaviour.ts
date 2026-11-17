// The realistic-player behaviour model: a pure state machine that says what a
// simulated player does next and when. No I/O, so its rates can be tested over
// hours of simulated time. Rates come from the client code and the box's real
// request mix (see the realistic-player benchmark spec):
//  - walking sends an `l.a` every 200 ms while moving (LocomotionBroadcaster
//    UpdatePeriodSec 0.2), in bursts of 2–8 s, ~30% of the time;
//  - chat, emotes, outfit changes, reward claims, room changes and logouts are
//    independent Poisson events, held until a walk burst ends.
// The two Mix notification pollers follow PollSchedule (NotificationPoller).

export interface BehaviourConfig {
  /** Fraction of time spent walking (0..1). */
  walkDuty: number;
  /** Walk burst length range, ms. */
  walkBurstMs: [number, number];
  /** Gap between `l.a` moves while walking, ms. */
  moveIntervalMs: number;
  chatPerMin: number;
  emotePerMin: number;
  outfitPerMin: number;
  rewardPerMin: number;
  /** Mean time between room changes, ms. */
  roomChangeMeanMs: number;
  churnPerMin: number;
  /** Room name → weight. The key "igloo" means an igloo visit. */
  roomWeights: Record<string, number>;
}

const OTHER_ROOMS = ["MtBlizzardSummit", "TownInterior", "DotsShop", "HerbertBase", "BoxDimension", "EventMedievalDungeon1", "EventPirateParty"];

export const DEFAULT_BEHAVIOUR: BehaviourConfig = {
  walkDuty: 0.30,
  walkBurstMs: [2000, 8000],
  moveIntervalMs: 200,
  chatPerMin: 0.5,
  emotePerMin: 1 / 3,
  outfitPerMin: 0.2,
  rewardPerMin: 0.2,
  roomChangeMeanMs: 240_000,
  churnPerMin: 0.02,
  roomWeights: {
    Town: 30, Beach: 20, MtBlizzard: 15, Boardwalk: 15, Diving: 10, igloo: 5,
    ...Object.fromEntries(OTHER_ROOMS.map((r) => [r, 5 / OTHER_ROOMS.length])),
  },
};

export type Action =
  | { kind: "walk-start" } | { kind: "move" } | { kind: "walk-stop" }
  | { kind: "chat" } | { kind: "emote" } | { kind: "outfit" } | { kind: "reward" }
  | { kind: "change-room"; room: string }
  | { kind: "logout" };

/** Small seeded PRNG so runs and tests are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pickRoom(weights: Record<string, number>, rng: () => number): string {
  const entries = Object.entries(weights).filter(([, w]) => w > 0);
  const total = entries.reduce((a, [, w]) => a + w, 0);
  let x = rng() * total;
  for (const [k, w] of entries) { x -= w; if (x < 0) return k; }
  return entries[entries.length - 1]![0];
}

type EventKind = "chat" | "emote" | "outfit" | "reward" | "change-room" | "logout";

export class Behaviour {
  private t = 0;
  private walking = false;
  private burstEnd = 0;
  private nextMove = 0;
  private nextWalk: number;
  private due: Record<EventKind, number>;

  constructor(private cfg: BehaviourConfig, private rng: () => number) {
    this.nextWalk = this.exp(this.idleMeanMs());
    this.due = {
      chat: this.exp(this.meanMs("chat")), emote: this.exp(this.meanMs("emote")),
      outfit: this.exp(this.meanMs("outfit")), reward: this.exp(this.meanMs("reward")),
      "change-room": this.exp(this.meanMs("change-room")), logout: this.exp(this.meanMs("logout")),
    };
  }

  /** The next action and how long after the previous one it happens. */
  next(): { delayMs: number; action: Action } {
    if (this.walking) {
      if (this.nextMove < this.burstEnd) {
        const at = this.nextMove;
        this.nextMove += this.cfg.moveIntervalMs;
        return this.emit(at, { kind: "move" });
      }
      this.walking = false;
      this.nextWalk = this.burstEnd + this.exp(this.idleMeanMs());
      return this.emit(this.burstEnd, { kind: "walk-stop" });
    }
    // Idle: the earliest of the next walk burst and the pending events.
    let kind: EventKind | null = null, at = this.nextWalk;
    for (const k of Object.keys(this.due) as EventKind[]) {
      if (this.due[k] < at) { at = this.due[k]; kind = k; }
    }
    if (kind === null) {
      const [lo, hi] = this.cfg.walkBurstMs;
      this.walking = true;
      this.burstEnd = at + lo + this.rng() * (hi - lo);
      this.nextMove = at + this.cfg.moveIntervalMs;
      return this.emit(at, { kind: "walk-start" });
    }
    // An event that fell due during a burst happens as the burst ends.
    at = Math.max(at, this.t);
    this.due[kind] = at + this.exp(this.meanMs(kind));
    const action: Action = kind === "change-room"
      ? { kind, room: pickRoom(this.cfg.roomWeights, this.rng) }
      : { kind };
    return this.emit(at, action);
  }

  private emit(at: number, action: Action): { delayMs: number; action: Action } {
    const delayMs = Math.max(0, at - this.t);
    this.t = Math.max(this.t, at);
    return { delayMs, action };
  }

  private idleMeanMs(): number {
    const [lo, hi] = this.cfg.walkBurstMs;
    const d = Math.min(Math.max(this.cfg.walkDuty, 1e-6), 0.999);
    return ((lo + hi) / 2) * (1 - d) / d;
  }

  private meanMs(k: EventKind): number {
    const perMin = { chat: this.cfg.chatPerMin, emote: this.cfg.emotePerMin, outfit: this.cfg.outfitPerMin, reward: this.cfg.rewardPerMin, logout: this.cfg.churnPerMin, "change-room": 60_000 / this.cfg.roomChangeMeanMs }[k];
    return perMin > 0 ? 60_000 / perMin : Number.POSITIVE_INFINITY;
  }

  /** An exponential duration with the given mean (ms). */
  private exp(meanMs: number): number {
    return Number.isFinite(meanMs) ? -Math.log(1 - this.rng()) * meanMs : Number.POSITIVE_INFINITY;
  }
}

/**
 * Notification poll timing as the Mix SDK does it: intervals step up one on
 * every empty poll and reset to the first on any notification, with jitter.
 */
export class PollSchedule {
  private index = -1;
  constructor(private intervalsS: number[] = [2, 5, 10], private jitter = 0.1, private rng: () => number = Math.random) {}

  nextDelayMs(gotNotification: boolean): number {
    this.index = gotNotification || this.index < 0 ? 0 : Math.min(this.intervalsS.length - 1, this.index + 1);
    const base = this.intervalsS[this.index]! * 1000;
    return base * (1 + (this.rng() * 2 - 1) * this.jitter);
  }
}
