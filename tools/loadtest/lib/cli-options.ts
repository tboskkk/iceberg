// CLI flags for the realistic scenario: every behaviour rate, room weight and
// threshold band is overridable, with the spec's defaults otherwise.
import { DEFAULT_BEHAVIOUR, type BehaviourConfig } from "./behaviour.ts";
import { DEFAULT_REALISTIC_THRESHOLDS, type RealisticThresholds } from "./verdict.ts";

type Args = Record<string, string | boolean | undefined>;

function number(args: Args, key: string, def: number, min = 0, max = Number.POSITIVE_INFINITY): number {
  const raw = args[key];
  if (raw === undefined || raw === true) return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`--${key} must be a number in ${min}..${max} (got ${raw})`);
  return n;
}

function band(args: Args, key: string, def: [number, number]): [number, number] {
  const raw = args[key];
  if (raw === undefined || raw === true) return def;
  const parts = String(raw).split(",").map(Number);
  if (parts.length !== 2 || !parts.every((n) => Number.isFinite(n) && n >= 0) || parts[0]! >= parts[1]!) {
    throw new Error(`--${key} must be "green,breach" with green < breach (got ${raw})`);
  }
  return [parts[0]!, parts[1]!];
}

/** "Town=30,Beach=20" → { Town: 30, Beach: 20 }. */
function weights(raw: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of raw.split(",")) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*([0-9.]+)\s*$/.exec(part);
    if (!m || !Number.isFinite(Number(m[2]))) throw new Error(`--room-weights must look like "Town=30,Beach=20" (bad part: ${part})`);
    out[m[1]!] = Number(m[2]);
  }
  if (!Object.values(out).some((w) => w > 0)) throw new Error("--room-weights needs at least one positive weight");
  return out;
}

export function behaviourFromArgs(args: Args): BehaviourConfig {
  const d = DEFAULT_BEHAVIOUR;
  return {
    walkDuty: number(args, "walk-duty", d.walkDuty, 0, 1),
    walkBurstMs: d.walkBurstMs,
    moveIntervalMs: number(args, "move-interval-ms", d.moveIntervalMs, 20),
    chatPerMin: number(args, "chat-per-min", d.chatPerMin),
    emotePerMin: number(args, "emote-per-min", d.emotePerMin),
    outfitPerMin: number(args, "outfit-per-min", d.outfitPerMin),
    rewardPerMin: number(args, "reward-per-min", d.rewardPerMin),
    roomChangeMeanMs: number(args, "room-change-mean-ms", d.roomChangeMeanMs, 1000),
    churnPerMin: number(args, "churn-per-min", d.churnPerMin, 0, 1),
    roomWeights: typeof args["room-weights"] === "string" ? weights(args["room-weights"]) : d.roomWeights,
  };
}

export function thresholdsFromArgs(args: Args): RealisticThresholds {
  const d = DEFAULT_REALISTIC_THRESHOLDS;
  return {
    joinMs: band(args, "join-ms", d.joinMs),
    moveLagMs: band(args, "move-lag-ms", d.moveLagMs),
    apiMs: band(args, "api-ms", d.apiMs),
    errorRate: band(args, "errors", d.errorRate),
  };
}
