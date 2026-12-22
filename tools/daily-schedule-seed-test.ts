// The original daily schedule (tools/gen-daily-schedule.ts): 366 month-days of
// Disney's 6-entry shape, built from the client's dated schedule assets,
// with the missing days filled the same way every time. And the default
// lists for 2026 and 2027 (daily-schedule.json) are that schedule's
// 2018-03-06..2019-01-31 played on a loop.
import { existsSync, readFileSync } from "node:fs";
import { makeChecker } from "./lib/harness.ts";
import { buildSchedule, DEFAULT_ASSET_DIR } from "./gen-daily-schedule.ts";
import data from "../smartfox-server/data/daily-tasks.json" with { type: "json" };

const { check, finish } = makeChecker();
const TASKS = data.tasks as Record<string, any>;
const committed = JSON.parse(readFileSync(new URL("../web-api/data/daily-schedule.original.json", import.meta.url), "utf8"));

if (!existsSync(DEFAULT_ASSET_DIR)) {
  console.log(`no client checkout at ${DEFAULT_ASSET_DIR}; checking only the committed seed's shape`);
}
const built = existsSync(DEFAULT_ASSET_DIR) ? buildSchedule(DEFAULT_ASSET_DIR, TASKS) : committed;
const days: Record<string, string[]> = built.days;
const keys = Object.keys(days);

check(built.version === 1, "version 1");
check(keys.length === 366 && "02-29" in days && "12-31" in days && "01-01" in days, `366 month-days incl. 02-29 (${keys.length})`);
const bad = keys.filter((k) => {
  const d = days[k]!;
  return d.length !== 6 || new Set(d).size !== 6 || !d.includes("ClothingCatalogSubmission") || !d.includes("TaskCompletion_5");
});
check(bad.length === 0, `every day is 6 distinct ids incl. catalog + TaskCompletion_5 (bad: ${bad.slice(0, 5)})`);
const unknown = keys.flatMap((k) => days[k]!.filter((id) => !(id in TASKS)));
check(unknown.length === 0, `every id is a daily-tasks.json key in its exact case (unknown: ${unknown.slice(0, 5)})`);
check(JSON.stringify(days["03-06"]) === JSON.stringify(["MultipleGeysers", "DivingThroneRoom", "ChairliftRide", "WorldHeart10000", "ClothingCatalogSubmission", "TaskCompletion_5"]),
  `03-06 is the asset's list in asset order (${days["03-06"]})`);

const mascot = (id: string) => { const m = Object.keys(TASKS[id].reward.mascotXP ?? {}); return m.length === 1 ? m[0]! : null; };
const filled = ["02-29", ...Array.from({ length: 29 }, (_, i) => `02-${String(i + 1).padStart(2, "0")}`).filter((k) => k !== "02-29"),
  ...["03-01", "03-02", "03-03", "03-04", "03-05"]];
const order = keys.slice().sort();
for (const k of filled) {
  const d = days[k]!;
  const prev = days[order[(order.indexOf(k) + order.length - 1) % order.length]!]!;
  const counts = new Map<string, number>();
  for (const id of d) { const m = mascot(id); if (m) counts.set(m, (counts.get(m) ?? 0) + 1); }
  const ok = !d.some((id) => prev.includes(id) && id !== "ClothingCatalogSubmission" && id !== "TaskCompletion_5")
    && [...counts.values()].every((n) => n <= 2)
    && d.filter((id) => TASKS[id].group === 2).length <= 1;
  if (!ok) check(false, `filled day ${k} keeps the rules: ${d} (prev ${prev})`);
}
check(true, `checked ${filled.length} filled days against the rules`);

const seed = JSON.parse(readFileSync(new URL("../web-api/data/daily-schedule.json", import.meta.url), "utf8")).days as Record<string, string[]>;
const DAY = 86400000, START = Date.UTC(2018, 2, 6);
const off: string[] = [];
for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1); t += DAY) {
  const date = new Date(t).toISOString().slice(0, 10);
  const played = new Date(START + (((t - START) / DAY) % 332) * DAY).toISOString().slice(5, 10);
  const key = date.startsWith("2026") ? date.slice(5) : date;
  if (JSON.stringify(seed[key]) !== JSON.stringify(committed.days[played])) off.push(date);
}
check(off.join() === "2026-11-21", `2026 and 2027 follow the loop, except the day corrected by hand (${off})`);

if (existsSync(DEFAULT_ASSET_DIR)) {
  check(JSON.stringify(buildSchedule(DEFAULT_ASSET_DIR, TASKS)) === JSON.stringify(built), "two builds are identical");
  check(JSON.stringify(committed) === JSON.stringify(built), "the committed seed matches a fresh build");
}
finish();
