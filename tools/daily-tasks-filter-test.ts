// The game server's daily task filter (smartfox-server/src/daily-tasks.ts):
// it only reports tasks on today's list, read once per UTC day from the web
// API. If the list can't be read it lets increments through (the web API
// gates them anyway) and tries again after 30 s, not on every event.
import { makeChecker } from "./lib/harness.ts";
import { isListedToday, setDailyTaskIdsFetcher, resetDailyTaskIdsCache } from "../smartfox-server/src/daily-tasks.ts";

const { check, finish } = makeChecker();
console.log = ((orig) => (...a: unknown[]) => { if (!String(a[0]).includes("daily task list")) orig(...a); })(console.log);
const today = Math.floor(Date.now() / 86400000);
const now = today * 86400000 + 12 * 3600000; // midday, so the minute steps below stay in one UTC day

let calls = 0;
let answer: { day: number; ids: string[] } | null = { day: today, ids: ["A"] };
setDailyTaskIdsFetcher(async () => { calls++; return answer; });

check(await isListedToday("A", now) === true, "a listed task is counted");
check(await isListedToday("B", now) === false, "an unlisted task is skipped");
check(calls === 1, `one fetch serves the whole day (${calls})`);

answer = { day: today, ids: ["A", "B"] };
check(await isListedToday("B", now + 4 * 60000) === false && calls === 1, "within 5 minutes the cached list is used");
check(await isListedToday("B", now + 6 * 60000) === true && calls === 2, "after 5 minutes a panel edit to today is picked up");
calls = 1;
answer = { day: today + 1, ids: ["B"] };
check(await isListedToday("B", now + 86400000) === true && calls === 2, "a new UTC day fetches the new list");

resetDailyTaskIdsCache();
answer = null;
calls = 0;
check(await isListedToday("B", now) === true, "with no list, increments go through");
check(await isListedToday("C", now + 1000) === true && calls === 1, "and it doesn't ask again within 30 s");
answer = { day: today, ids: ["A"] };
check(await isListedToday("C", now + 31000) === false && calls === 2, "after 30 s it asks again and filters");
finish();
