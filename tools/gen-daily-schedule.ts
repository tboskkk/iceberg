// Builds web-api/data/daily-schedule.original.json, the game's own daily
// challenge schedule: one list of task ids per month-day ("MM-DD", all 366).
// services/dailySchedule.ts plays its 332 dated days on a loop. The lists for
// 2026 and 2027 (daily-schedule.json) were worked out from it the same way.
//
// The source is the client's dated schedule assets (Malcolm's re-dating of
// Disney's 2018 schedule, 2018-03-06..2019-01-31). Each day is Disney's 6
// entries: 4 tasks, ClothingCatalogSubmission and TaskCompletion_5. The
// month-days they don't cover (Feb 1..Mar 5 and Feb 29) are filled the same
// way every run: catalog + TaskCompletion_5 + 4 tasks picked from the ones
// Disney scheduled, none from the day before, at most 2 per mascot and at
// most 1 community task.
//
//   bun tools/gen-daily-schedule.ts [--assets <dir>]
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_ASSET_DIR = join(homedir(), "src/CPI-Project/CPI Project/Assets/Generated/Resources/Definitions/Challenges/Daily/Schedule");
const OUT = new URL("../web-api/data/daily-schedule.original.json", import.meta.url);

const CATALOG = "ClothingCatalogSubmission";
const COMPLETION = "TaskCompletion_5";
const GROUP_COMMUNITY = 2;

interface TaskDef { group: number; reward: { mascotXP?: Record<string, number> } }
export interface DailySchedule { version: 1; days: Record<string, string[]> }

/** Every month-day of a leap year, "01-01".."12-31". */
export function allMonthDays(): string[] {
  const out: string[] = [];
  for (let t = Date.UTC(2024, 0, 1); t < Date.UTC(2025, 0, 1); t += 86400000) out.push(new Date(t).toISOString().slice(5, 10));
  return out;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mascotOf = (def: TaskDef): string | null => {
  const m = Object.keys(def.reward.mascotXP ?? {});
  return m.length === 1 ? m[0]! : null;
};

export function buildSchedule(assetDir: string, tasks: Record<string, TaskDef>): DailySchedule {
  const canonical = new Map(Object.keys(tasks).map((id) => [id.toLowerCase(), id]));
  const days: Record<string, string[]> = {};
  for (const file of readdirSync(assetDir).filter((f) => /^\d{4}-\d\d-\d\d_schedule\.asset$/.test(f)).sort()) {
    const ids = [...readFileSync(join(assetDir, file), "utf8").matchAll(/Key: (\S+)/g)].map((m) => {
      const name = m[1]!.split("/").pop()!.toLowerCase().replace(/^challenge_/, "");
      const id = canonical.get(name);
      if (!id) throw new Error(`${file}: no task "${name}" in daily-tasks.json`);
      return id;
    });
    days[file.slice(5, 10)] = ids;
  }

  const pool = [...new Set(Object.values(days).flat())].filter((id) => id !== CATALOG && id !== COMPLETION).sort();
  const order = allMonthDays();
  for (let i = 0; i < order.length; i++) {
    const key = order[i]!;
    if (days[key]) continue;
    const prev = new Set(days[order[(i + order.length - 1) % order.length]!] ?? []);
    const rand = mulberry32(fnv1a(key));
    const shuffled = pool.slice();
    for (let j = shuffled.length - 1; j > 0; j--) {
      const k = Math.floor(rand() * (j + 1));
      [shuffled[j], shuffled[k]] = [shuffled[k]!, shuffled[j]!];
    }
    const picks: string[] = [];
    const perMascot = new Map<string, number>();
    let community = 0;
    for (const id of shuffled) {
      if (picks.length === 4) break;
      const def = tasks[id]!;
      const mascot = mascotOf(def);
      if (prev.has(id) || (mascot && (perMascot.get(mascot) ?? 0) >= 2) || (def.group === GROUP_COMMUNITY && community >= 1)) continue;
      picks.push(id);
      if (mascot) perMascot.set(mascot, (perMascot.get(mascot) ?? 0) + 1);
      if (def.group === GROUP_COMMUNITY) community++;
    }
    if (picks.length < 4) throw new Error(`${key}: only ${picks.length} tasks fit the rules`);
    days[key] = [...picks, CATALOG, COMPLETION];
  }

  const sorted: Record<string, string[]> = {};
  for (const key of order) sorted[key] = days[key]!;
  return { version: 1, days: sorted };
}

if (import.meta.main) {
  const at = process.argv.indexOf("--assets");
  const dir = at > 0 ? process.argv[at + 1]! : DEFAULT_ASSET_DIR;
  const data = (await import("../smartfox-server/data/daily-tasks.json", { with: { type: "json" } })).default;
  const schedule = buildSchedule(dir, data.tasks as Record<string, TaskDef>);
  writeFileSync(OUT, JSON.stringify(schedule, null, 2) + "\n");
  console.log(`wrote ${Object.keys(schedule.days).length} days to ${OUT.pathname}`);
}
