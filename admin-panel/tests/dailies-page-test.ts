// Dailies page: who sees what, the month grid with today marked, editing
// one day (owners only), stale edits refused, odd shapes saved with a
// warning, escaping, and the audit row.
import { Database } from "bun:sqlite";
import { makeChecker } from "../../tools/lib/harness.ts";
import { openStore } from "../src/store.ts";
import { queryAudit } from "../src/audit.ts";
import { startStack } from "./lib/panel.ts";
import seed from "../../web-api/data/daily-schedule.json" with { type: "json" };

const { check, finish } = makeChecker();
const s = await startStack(["boss@x.com"]);
const store = openStore(s.dbPath, ["boss@x.com"]);
store.upsertStaff("boss@x.com", { email: "adm@x.com", role: "admin", extras: [], linkedSwid: null });
store.upsertStaff("boss@x.com", { email: "mod@x.com", role: "moderator", extras: [], linkedSwid: null });
const expectOf = (page: string) => page.match(/name="expect" value="([^"]*)"/)?.[1]?.replace(/&quot;/g, '"').replace(/&amp;/g, "&") ?? "";
const stored = () => {
  const d = new Database(s.servers.api.dbPath, { readonly: true });
  const row = d.query("SELECT value FROM settings WHERE key = 'daily_schedule'").get() as { value: string } | null;
  d.close();
  return row ? JSON.parse(row.value) : null;
};
const todayKey = new Date().toISOString().slice(5, 10);

try {
  let r = await s.get("/dailies", "mod@x.com");
  check(r.status === 403, "a moderator can't open /dailies");
  check(!(await (await s.get("/me", "mod@x.com")).text()).includes('href="/dailies"'), "a moderator sees no Dailies link");

  r = await s.get("/dailies?month=03", "adm@x.com");
  let page = await r.text();
  check(r.status === 200 && (page.match(/class="day[ "]/g) ?? []).length === 31, `an admin sees March's 31 days (${(page.match(/class="day[ "]/g) ?? []).length})`);
  check(page.includes(seed.days["03-06"][0]!) && page.includes('href="/dailies/day?key=03-06"'), "cells show their tasks and link to the day");
  r = await s.get("/dailies", "adm@x.com");
  page = await r.text();
  check(page.includes(`class="day today"`) && page.includes(`key=${todayKey}"`), "with no month given, the current month shows with today marked");

  r = await s.get("/dailies/day?key=03-06", "adm@x.com");
  page = await r.text();
  check(r.status === 200 && (page.match(/<select name="ids"/g) ?? []).length === 6 && !page.includes("<button"), "an admin sees the day's 6 pickers but no Save");
  check(page.includes("WorldHeart10000 · community"), "picker options name the group");

  r = await s.get("/dailies/day?key=03-06", "boss@x.com");
  page = await r.text();
  const expect = expectOf(page);
  check(page.includes("<button") && expect === JSON.stringify(seed.days["03-06"]), `the owner gets Save and the day's current list (${expect})`);

  const changed = [...seed.days["03-06"]];
  changed[0] = "AllTrampolines";
  check((await s.post("/dailies/day", "adm@x.com", { key: "03-06", ids: changed, expect })).status === 403, "an admin can't save");
  r = await s.post("/dailies/day", "boss@x.com", { key: "03-06", ids: changed, expect });
  page = await r.text();
  check(r.status === 200 && page.includes("Saved") && page.includes('<option value="AllTrampolines" selected'), "the owner saves a day");
  check(JSON.stringify(stored()?.days?.["03-06"]) === JSON.stringify(changed), "the web API stored it");
  const audits = queryAudit(store, { action: "dailies.edit", result: "ok", limit: 5 });
  check(audits.length === 1 && audits[0]!.target === "daily_schedule:03-06" && JSON.stringify(audits[0]!.params).includes(seed.days["03-06"][0]!), "one audit row with before and after");

  r = await s.post("/dailies/day", "boss@x.com", { key: "03-06", ids: seed.days["03-06"], expect });
  page = await r.text();
  check(r.status === 409 && page.includes("changed since you opened"), "a save from a stale page is refused");
  check(JSON.stringify(stored()?.days?.["03-06"]) === JSON.stringify(changed), "and nothing changed");

  r = await s.post("/dailies/day", "boss@x.com", { key: "03-06", ids: [...changed.slice(0, 5), ""], expect: JSON.stringify(changed) });
  page = await r.text();
  check(r.status === 200 && page.includes("has 5 tasks, expected 6"), "a day with 5 tasks saves, with a warning (blank pickers are dropped)");

  r = await s.post("/dailies/day", "boss@x.com", { key: "03-07", ids: ["<script>x</script>"], expect: JSON.stringify(seed.days["03-07"]) });
  page = await r.text();
  check(r.status === 200 && page.includes("unknown task &lt;script&gt;") && !page.includes("<script>x"), "an unknown id is saved, warned about and shown escaped");

  r = await s.post("/dailies/day", "boss@x.com", { key: "02-30", ids: [], expect: "[]" });
  check(r.status === 400, "an impossible day is refused");
} finally {
  await s.stop();
}
finish(s.logs());
