// Staff Add dropdown + remove/re-add cycle, against admin.db:
// - the dropdown lists game admins/moderators from the player DB who are
//   not already in admin.db, and excludes those who are;
// - synced game roles are never locked (in-game set-role keeps working);
// - Remove deletes only the admin.db row - the game account keeps its
//   game role, so it reappears in the dropdown and can be re-added.
import { Database } from "bun:sqlite";
import { makeChecker } from "../../tools/lib/harness.ts";
import { createPlayer } from "../../tools/lib/mix-client.ts";
import { openStore } from "../src/store.ts";
import { startStack } from "./lib/panel.ts";

const { check, finish } = makeChecker();
const s = await startStack(["boss@x.com"]);
const api = s.servers.api;
const store = openStore(s.dbPath, ["boss@x.com"]);

const usernameOf = (swid: string) => {
  const db = new Database(api.dbPath, { readonly: true });
  const r = db.query("SELECT username FROM player_identity WHERE swid = ?").get(swid) as { username: string };
  db.close();
  return r.username;
};
const roleOf = async (swid: string) => ((await (await fetch(`${api.base}/api/internal/identity`, { method: "POST", headers: api.internalHeaders(), body: JSON.stringify({ swid }) })).json()) as any).role;
const setGameRole = (username: string, role: string) => fetch(`${api.base}/api/internal/set-role`, { method: "POST", headers: api.internalHeaders(), body: JSON.stringify({ username, role }) });
const staffPage = async () => (await (await s.get("/staff")).text());
const confirmAndPost = async (path: string, fields: Record<string, string | string[]>, email = "boss@x.com") => {
  const first = await s.post(path, email, fields);
  const confirmPage = await first.text();
  const rev = confirmPage.match(/name="rev" value="([^"]*)"/)?.[1] ?? "";
  let second = await s.post(path, email, { ...fields, rev, confirm: "1" });
  if (second.status === 303) second = await s.get(second.headers.get("location")!, email);
  return { first, second, text: await second.text() };
};
const inDropdown = (page: string) => page.includes(`<option value="{readd}">`);

try {
  await createPlayer(api.base, api.dbPath, "{readd}", "Readd");
  const name = usernameOf("{readd}");
  const key = name.toLowerCase();
  await setGameRole(name, "admin");
  check((await roleOf("{readd}")) === "admin", "target starts as a game admin");

  // Game admin, not in admin.db: in the dropdown. No by-name input anywhere.
  let page = await staffPage();
  check(inDropdown(page) && !page.includes('placeholder="Username or {swid}'), "dropdown lists them; no by-name input");

  // Add via the dropdown value (swid) as moderator.
  let r = await s.post("/staff/add", "boss@x.com", { link: "{readd}", role: "moderator" });
  check(r.status === 303 && store.getStaff(key)?.role === "moderator" && store.getStaff(key)?.linkedSwid === "{readd}", `added from the dropdown, redirecting to /staff (${r.status} -> ${r.headers.get("location")})`);
  check((await roleOf("{readd}")) === "moderator", "add sync set the game role to moderator");

  // Synced roles are not locked: in-game set-role works both ways.
  check((await setGameRole(name, "admin")).ok && (await roleOf("{readd}")) === "admin", "synced account is not locked (set-role works)");
  await setGameRole(name, "moderator");

  // Now in admin.db: excluded from the dropdown.
  page = await staffPage();
  check(!inDropdown(page), "staff member is removed from the dropdown");

  // Remove: admin.db row gone; game role kept (moderator), still unlocked.
  const rm = await confirmAndPost("/staff/remove", { email: key });
  check(rm.second.status === 200 && store.getStaff(key) === null, "remove deletes the staff row");
  check((await roleOf("{readd}")) === "moderator", "remove does not demote the game account");
  check((await setGameRole(name, "admin")).ok && (await roleOf("{readd}")) === "admin", "removed account's role stays changeable (unlocked)");

  // Back in the dropdown, and re-addable from it as owner.
  page = await staffPage();
  check(inDropdown(page), "removed person reappears in the dropdown");
  r = await s.post("/staff/add", "boss@x.com", { link: "{readd}", role: "owner" });
  check(r.status === 303 && store.getStaff(key)?.role === "owner" && store.getStaff(key)?.linkedSwid === "{readd}", `re-added from the dropdown as owner (${r.status} -> ${r.headers.get("location")})`);
  check((await roleOf("{readd}")) === "admin", "re-add sync set the game role to admin (owner maps to game admin)");
  check((await setGameRole(name, "moderator")).ok, "re-added owner account is not locked either");
} finally {
  await s.stop();
}
finish();
