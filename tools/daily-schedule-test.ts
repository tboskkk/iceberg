// The daily schedule service (web-api/src/services/dailySchedule.ts):
// month-day keys, the seed fallback, the settings override, id clean-up
// (case, unknown, duplicate) and the panel's warnings. Runs against a
// throwaway database.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChecker } from "./lib/harness.ts";
import seed from "../web-api/data/daily-schedule.json" with { type: "json" };

process.env.ICEBERG_DB_PATH = join(mkdtempSync(join(tmpdir(), "iceberg-dailies-")), "test.db");
const S = await import("../web-api/src/services/dailySchedule.ts");
const { setSetting } = await import("../web-api/src/database.ts");

const { check, finish } = makeChecker();
const quiet = console.log;
console.log = (...a: unknown[]) => { if (!(typeof a[0] === "string" && a[0].includes("[DAILIES]"))) quiet(...a); };
const dayOf = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 86400000;
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const warningsFor = (key: string) => S.validateDailySchedule(S.getDailySchedule()).filter((w) => w.key === key).map((w) => w.warning);

check(S.monthDayKey(0) === "01-01", "day 0 is 01-01");
check(S.monthDayKey(dayOf(2024, 2, 29)) === "02-29", "a leap day is 02-29");
check(S.monthDayKey(dayOf(2026, 12, 31)) === "12-31", "the year's last day is 12-31");

const mar6 = dayOf(2026, 3, 6);
check(eq(S.activeTaskIds(mar6), seed.days["03-06"]), "with no settings row, the seed's day is used");
check(S.validateDailySchedule(S.getDailySchedule()).length === 0, "the seed has no warnings");

S.setDailyDay("03-06", [" worldheart10000 ", "Nope", "ClothingCatalogSubmission", "ClothingCatalogSubmission"]);
check(eq(S.activeTaskIds(mar6), ["WorldHeart10000", "ClothingCatalogSubmission"]), `ids are canonicalised, unknown dropped, deduped (${S.activeTaskIds(mar6)})`);
const w = warningsFor("03-06");
check(w.includes("unknown task Nope") && w.includes("ClothingCatalogSubmission listed twice") && w.includes("has 4 tasks, expected 6") && w.includes("missing TaskCompletion_5"),
  `03-06 warnings (${w.join("; ")})`);
check(eq(S.activeTaskIds(dayOf(2026, 3, 7)), seed.days["03-07"]), "other days keep the seed");

let threw = 0;
for (const key of ["02-30", "3-6", "13-01", "00-10"]) { try { S.setDailyDay(key, []); } catch { threw++; } }
check(threw === 4, "impossible or malformed keys are refused");
try { S.setDailyDay("03-08", [5 as unknown as string]); check(false, "a non-string id is refused"); } catch { check(true, "a non-string id is refused"); }

S.setDailyDay("07-04", []);
check(eq(S.activeTaskIds(dayOf(2026, 7, 4)), []), "an empty day lists nothing");
check(warningsFor("07-04").includes("has 0 tasks, expected 6"), "an empty day warns");

setSetting(S.DAILY_SCHEDULE_KEY, "{");
check(eq(S.activeTaskIds(mar6), seed.days["03-06"]), "a garbage settings row falls back to the seed");

const pool = S.taskPool();
check(pool.length === 432 && pool.find((t) => t.id === "WorldHeart10000")?.group === 2, "the pool has all 432 tasks with their group");
check(pool.find((t) => t.id === "AllTrampolines")?.mascot === "Rookie", "the pool names the mascot");
finish();
