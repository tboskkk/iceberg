// Daily task gating: only the tasks on today's schedule count, show and pay.
//  - claiming a complete task that isn't on today's list pays nothing (the
//    exploit: the server used to count and pay all 432 tasks);
//  - the game server's increments of unlisted tasks change nothing;
//  - a task that was listed earlier today but isn't any more stops paying;
//  - joinRoomData carries today's list (dailyTaskIds) and only listed progress;
//  - the game server can read the list (internal endpoint, secret required).
import { Database } from "bun:sqlite";
import { startWebApi, makeChecker } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const api = await startWebApi({ env: { ALLOW_SWID_AUTH: "1" } });
const SWID = "{DAILIES-GATE-1}";
const auth = { Authorization: "Basic " + btoa(`${SWID}:x`) };
const today = Math.floor(Date.now() / 86400000);
const key = new Date(today * 86400000).toISOString().slice(5, 10);
const LIST = ["AllTrampolines", "ClothingCatalogSubmission", "TaskCompletion_5", "WorldHeart10000", "AnchorPartyBlaster", "AprilRoom"];

const db = () => new Database(api.dbPath);
const setToday = (ids: string[]) => {
  const d = db();
  d.run("INSERT INTO settings (key, value) VALUES ('daily_schedule', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [JSON.stringify({ version: 1, days: { [key]: ids } })]);
  d.close();
};
const internal = (path: string, init: RequestInit = {}) =>
  fetch(`${api.base}${path}`, { ...init, headers: { ...api.internalHeaders(), "Content-Type": "application/json", ...(init.headers ?? {}) } });
const increment = async (taskId: string) =>
  (await internal("/api/internal/task-increment", { method: "POST", body: JSON.stringify({ username, taskId, times: 1 }) })).json() as Promise<any>;
const claim = async (taskId: string) => {
  const r = await fetch(`${api.base}/task/v1/reward`, { method: "POST", headers: { ...auth, "Content-Type": "text/plain" }, body: taskId });
  return r.json() as Promise<any>;
};
const coins = () => { const d = db(); const c = (d.query("SELECT coins FROM player_assets WHERE username = ?").get(username) as any).coins as number; d.close(); return c; };
const row = (taskId: string) => { const d = db(); const r = d.query("SELECT * FROM daily_tasks WHERE username = ? AND task_id = ?").get(username, taskId); d.close(); return r; };
const putComplete = (taskId: string) => {
  const d = db();
  d.run("INSERT INTO daily_tasks (username, task_id, counter, day, claimed) VALUES (?, ?, 1, ?, 0) ON CONFLICT(username, task_id) DO UPDATE SET counter = 1, day = excluded.day, claimed = 0", [username, taskId, today]);
  d.close();
};
const join = async () => {
  const r = await fetch(`${api.base}/game/v1/worlds/Alpine/language/en/rooms/Town/players`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{}" });
  const j = await r.json() as any;
  return (j.data ?? j).playerRoomData;
};

let username = "";
try {
  await fetch(`${api.base}/player/v1`, { headers: auth });
  { const d = db(); username = (d.query("SELECT username FROM player_identity WHERE swid = ?").get(SWID) as any).username; d.close(); }
  setToday(LIST);

  // ---- counting ----
  const off = await increment("AprilBuy");
  check(off.changed === false && off.completed === false, `an unlisted task's increment changes nothing (${JSON.stringify(off)})`);
  check(row("AprilBuy") === null, "and saves no row");
  const on = await increment("ClothingCatalogSubmission");
  check(on.completed === true, "a listed task counts and completes");

  // ---- paying ----
  let before = coins();
  let r = await claim("ClothingCatalogSubmission");
  check(r.reward?.coins === 30 && coins() === before + 30, `a complete listed task pays its 30 coins (${JSON.stringify(r)})`);

  putComplete("AprilBuy");
  before = coins();
  r = await claim("AprilBuy");
  check(JSON.stringify(r.reward) === "{}" && coins() === before, "a complete task that isn't on today's list pays nothing (the exploit)");
  for (let i = 0; i < 100 && !api.logs().includes("not in today's list"); i++) await Bun.sleep(20); // the log arrives asynchronously
  check(api.logs().includes("not in today's list"), "the refusal is logged");

  putComplete("AnchorPartyBlaster"); // threshold 1, so a counter of 1 is complete
  setToday(LIST.filter((id) => id !== "AnchorPartyBlaster"));
  before = coins();
  r = await claim("AnchorPartyBlaster");
  check(JSON.stringify(r.reward) === "{}" && coins() === before, "a task taken off today's list stops paying, even if completed earlier today");
  setToday(LIST);

  // ---- the list for the game server ----
  let res = await internal("/api/internal/daily-task-ids");
  const body = await res.json() as any;
  check(res.status === 200 && body.day === today && JSON.stringify(body.ids) === JSON.stringify(LIST), `the game server reads today's list (${JSON.stringify(body)})`);
  res = await fetch(`${api.base}/api/internal/daily-task-ids`);
  check(res.status === 403, "not without the internal secret");

  // ---- joinRoomData ----
  let prd = await join();
  check(JSON.stringify(prd?.dailyTaskIds) === JSON.stringify(LIST), `joinRoomData carries dailyTaskIds (${JSON.stringify(prd?.dailyTaskIds)})`);
  const ids = (prd?.dailyTaskProgress ?? []).map((p: any) => p.taskId);
  check(!ids.includes("AprilBuy") && ids.includes("ClothingCatalogSubmission"), `dailyTaskProgress holds only listed tasks (${ids})`);

  setToday([...LIST.slice(0, 5), "Nope"]);
  prd = await join();
  check(JSON.stringify(prd?.dailyTaskIds) === JSON.stringify(LIST.slice(0, 5)), "an unknown id in the schedule is left out");

  // ---- TaskCompletion on a day with a community task ----
  // The client counts every complete task on its list toward it, community
  // ones included (TaskCompletionWatcher.recount), so the server must too.
  setToday(LIST);
  putComplete("AnchorPartyBlaster");
  putComplete("AprilRoom");
  { const d = db(); d.run("INSERT INTO daily_tasks (username, task_id, counter, day, claimed) VALUES (?, 'AllTrampolines', 14, ?, 0) ON CONFLICT(username, task_id) DO UPDATE SET counter = 14, day = excluded.day", [username, today]);
    d.run("INSERT INTO community_tasks (task_id, counter, day) VALUES ('WorldHeart10000', 10000, ?) ON CONFLICT(task_id) DO UPDATE SET counter = 10000, day = excluded.day", [today]); d.close(); }
  // Complete now: ClothingCatalogSubmission, AnchorPartyBlaster, AprilRoom, AllTrampolines and WorldHeart10000 (community).
  const tc = await increment("TaskCompletion_5");
  check(tc.counter === 5 && tc.completed === true, `TaskCompletion_5 counts the community task too (${JSON.stringify(tc)})`);
  prd = await join();
  const tcp = (prd?.dailyTaskProgress ?? []).find((p: any) => p.taskId === "TaskCompletion_5");
  check(tcp?.counter === 5, `joinRoomData shows TaskCompletion_5 at 5 (${JSON.stringify(tcp)})`);
  before = coins();
  r = await claim("TaskCompletion_5");
  check(r.reward?.coins === 50 && coins() === before + 50, `TaskCompletion_5 pays its 50 coins (${JSON.stringify(r)})`);

  // Complete tasks that aren't on the list don't count toward it.
  setToday(["ClothingCatalogSubmission", "TaskCompletion_4"]);
  await increment("TaskCompletion_4");
  const tc4 = await increment("TaskCompletion_4"); // two events, but only one listed task is complete
  check(tc4.counter === 1, `only listed tasks count toward TaskCompletion (${JSON.stringify(tc4)})`);
} finally {
  await api.stop();
}
finish(api.logs());
