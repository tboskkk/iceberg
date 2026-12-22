// The daily schedule service (web-api/src/services/dailySchedule.ts):
// month-day keys, the seed fallback, the settings override, id clean-up
// (case, unknown, duplicate) and the panel's warnings. Runs against a
// throwaway database.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChecker } from "./lib/harness.ts";
import original from "../web-api/data/daily-schedule.original.json" with { type: "json" };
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

// ---- past the dated lists, the 332-day schedule plays on a loop ----
const orig = original.days as Record<string, string[]>;
check(eq(S.loopTaskIds(dayOf(2018, 3, 6)), orig["03-06"]) && eq(S.loopTaskIds(dayOf(2019, 1, 31)), orig["01-31"]) && eq(S.loopTaskIds(dayOf(2019, 2, 1)), orig["03-06"]), "the loop runs 2018-03-06..2019-01-31 and starts over");
check(eq(S.loopTaskIds(dayOf(2026, 11, 22)), orig["09-17"]), "2026-11-22 plays 09-17, as seen in the client");
check(eq(S.activeTaskIds(dayOf(2026, 11, 21)), seed.days["11-21"]), "2026 keeps its hand-corrected day");
check(eq(S.activeTaskIds(dayOf(2027, 3, 6)), (seed.days as any)["2027-03-06"]), "2027 uses its dated lists");
// 2028-01-01 is loop position 268 (docs/services/dailyschedule.md): 2018-11-29.
check(eq(S.activeTaskIds(dayOf(2028, 1, 1)), orig["11-29"]), "2028-01-01 plays 11-29");
check(!eq(S.activeTaskIds(dayOf(2028, 1, 1)), seed.days["01-01"]), "and not the 2026 list");
let empty = 0;
for (let d = dayOf(2028, 1, 1); d < dayOf(2032, 1, 1); d++) if (S.activeTaskIds(d).length !== 6) empty++;
check(empty === 0, `every day of 2028 to 2031 has 6 tasks (${empty} don't)`);

// ---- days edited in the panel win, every year ----
const custom = ["AllTrampolines", "ClothingCatalogSubmission"];
S.setDailyDay("01-01", custom);
check([2026, 2027, 2028].every((y) => eq(S.activeTaskIds(dayOf(y, 1, 1)), custom)), "an edited month-day wins in 2026, 2027 and 2028");
check(eq(S.activeTaskIds(dayOf(2028, 1, 2)), orig["11-30"]), "the day after it still follows the loop");
S.setDailyDay("2028-01-01", ["WorldHeart10000"]);
check(eq(S.activeTaskIds(dayOf(2028, 1, 1)), ["WorldHeart10000"]) && eq(S.activeTaskIds(dayOf(2029, 1, 1)), custom), "an edited exact date beats the edited month-day, that year only");
S.setDailyDay("01-05", seed.days["01-05"]);
check(eq(S.activeTaskIds(dayOf(2028, 1, 5)), seed.days["01-05"]), "saving a day unchanged pins it too");
// Copies saved before edits were recorded: a changed day is told apart by comparing.
setSetting(S.DAILY_SCHEDULE_KEY, JSON.stringify({ version: 1, days: { ...seed.days, "01-01": custom } }));
check(eq(S.activeTaskIds(dayOf(2028, 1, 1)), custom) && eq(S.activeTaskIds(dayOf(2028, 1, 2)), orig["11-30"]), "an older saved copy keeps its edits and loops otherwise");
setSetting(S.DAILY_SCHEDULE_KEY, JSON.stringify({ version: 1, days: { ...orig, "01-01": custom } }));
check(eq(S.activeTaskIds(dayOf(2026, 1, 1)), custom) && eq(S.activeTaskIds(dayOf(2026, 1, 2)), seed.days["01-02"]), "so does a copy saved from the old calendar schedule");

const pool = S.taskPool();
check(pool.length === 432 && pool.find((t) => t.id === "WorldHeart10000")?.group === 2, "the pool has all 432 tasks with their group");
check(pool.find((t) => t.id === "AllTrampolines")?.mascot === "Rookie", "the pool names the mascot");
finish();
