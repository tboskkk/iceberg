// Parties on the admin listener (signed, loopback) and the public schedule v2 they drive.
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { signHeaders, type Actor } from "../admin-panel/shared/signing.ts";
import { partiesRoutes, type PartiesStore } from "../web-api/src/admin/routes-parties.ts";
import { importBase } from "../cdn-server/src/services/cdnReleases.ts";

const { check, finish } = makeChecker();
const REPO = resolve(import.meta.dir, "..");
const SECRET = "e".repeat(64);
const PORT = 18491 + (process.pid % 300);
const owner: Actor = { email: "owner@x.com", role: "owner", extras: [] };
const admin: Actor = { email: "admin@x.com", role: "admin", extras: [] };
const mod: Actor = { email: "mod@x.com", role: "moderator", extras: [] };

// --- unit: the route table with a fake store ---
{
  const seen: any[] = [];
  const store: PartiesStore = {
    view: () => ({ schedule: { rev: 3, defaults: {}, edits: [], allOff: false }, resolved: { occurrences: [], windows: [], warnings: [] }, catalog: { source: "calendar", clientVersion: null, parties: [], packStatus: {}, olderVersionsMissing: {} }, orphans: [] }),
    change: (c, rev, actor, o) => { seen.push({ c, rev, actor, o }); return { ok: false, status: 422, error: "nope" }; },
  };
  const routes = partiesRoutes(store);
  check(routes["/parties"]?.method === "GET" && routes["/parties"].action === "parties.view", "GET /parties is parties.view");
  check(routes["/parties/change"]?.method === "POST" && routes["/parties/change"].action === "parties.edit", "POST /parties/change is parties.edit");
  const run = (body: any, a: Actor) => routes["/parties/change"]!.run(body, a);
  let r = run({ change: { op: "run", partyId: 22 }, expectRev: 3, runAnyway: true }, admin);
  check(r.status === 422 && seen[0].o.runAnyway === false, "runAnyway is ignored unless the actor is the owner");
  r = run({ change: { op: "run", partyId: 22 }, expectRev: 3, runAnyway: true }, owner);
  check(seen[1].o.runAnyway === true && seen[1].actor === "owner@x.com", "owner's runAnyway is passed on");
  check(run("x", owner).status === 400 && run({ change: 5, expectRev: 1 }, owner).status === 400 && run({ change: { op: "run" }, expectRev: "1" }, owner).status === 400 && run({ change: {}, expectRev: 1 }, owner).status === 400, "malformed bodies are 400");
  check(seen.length === 2, "malformed bodies never reach the store");
  check((routes["/parties"]!.run(undefined, admin).json as any).now !== undefined, "GET carries the server time");
}

// --- integration: a throwaway web API with a real release catalog ---
const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const scratch = mkdtempSync(join(tmpdir(), "party-admin-"));
const releases = join(scratch, "releases");
mkdirSync(releases);
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
// Out of rotation, so a manual run never collides with a default window whatever day the test runs.
const P = (id: number, name: string, displayName: string, kind: string, s: string, e: string, packs: string[] = [], phases: unknown[] = []) => ({ id, name, displayName, kind, defaultStart: s, defaultEnd: e, packs, phases, inRotation: kind === "side" });
const parties = JSON.stringify({ version: 1, contentVersion: CV, parties: [
  P(0, "holidayevent", "Holiday", "main", "12-01", "01-04", [], [{ id: 36, name: "holidaydecember6", label: "Dec 6", defaultDay: 6 }]),
  P(22, "halloween2018", "Halloween 2018", "main", "10-01", "10-24", ["pack:event-halloween"]),
  P(54, "minifireworks", "Mini Fireworks", "side", "07-03", "07-06"),
] });
for (const [plat, packs] of [["StandaloneLinux64", ["pack:event-halloween"]], ["Android", ["pack:other"]]] as const) {
  const dir = join(scratch, `src-${plat}`);
  put(dir, `${plat}/catalog_1.17.2.1.bin`, "C"); put(dir, `${plat}/catalog_1.17.2.1.hash`, HASH);
  put(dir, `${plat}/a.bundle`, "A"); put(dir, `${plat}/content_state.bin`, "S");
  put(dir, `${plat}/packs.json`, JSON.stringify({ contentVersion: CV, packs: packs.map((label) => ({ label, bytes: 1 })) }));
  put(dir, `${plat}/parties.json`, parties);
  importBase(dir, releases, "1.17.2.1");
}
const cfg = { enabled: true, entries: ["standalonelinux64", "android"].map((platform) => ({ client: "1.17.2.1", platform, contentVersion: CV, mode: "online" })) };
const cdnDbPath = join(scratch, "cdn.db");
{ const db = new Database(cdnDbPath, { create: true }); db.run("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)"); db.run("INSERT INTO settings (key, value) VALUES ('cdn_config', ?)", [JSON.stringify(cfg)]); db.close(); }
const api = await startWebApi({
  env: { CDN_DB_PATH: cdnDbPath, CDN_RELEASES_DIR: releases, ALLOW_SWID_AUTH: "1", BUN_OPTIONS: `--preload=${REPO}/web-api/src/admin/index.ts`, ADMIN_PANEL_SECRET: SECRET, WEBAPI_ADMIN_PORT: String(PORT) },
});
const call = async (method: "GET" | "POST", path: string, body: unknown, actor: Actor, action: string) => {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const headers = { "Content-Type": "application/json", ...signHeaders(SECRET, method, path, raw, actor, action) };
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers, body: method === "POST" ? raw : undefined });
      let json: any = null; try { json = await res.json(); } catch {}
      return { status: res.status, json };
    } catch { await Bun.sleep(100); }
  }
  throw new Error("admin listener never came up");
};
const view = () => call("GET", "/parties", undefined, admin, "parties.view");
const change = (c: unknown, rev: number, extra: object = {}, actor = owner) => call("POST", "/parties/change", { change: c, expectRev: rev, ...extra }, actor, "parties.edit");
const pub = async () => (await fetch(api.base + "/cdn/party-schedule.json")).json() as Promise<any>;
const internal = async () => (await fetch(api.base + "/api/internal/party", { headers: api.internalHeaders() })).json() as Promise<any>;

try {
  let r = await view();
  check(r.status === 200 && r.json.schedule.rev === 0 && r.json.catalog.source === "release" && r.json.catalog.parties.length === 3 && r.json.orphans.length === 0, `GET /parties: schedule, release catalog (${JSON.stringify(r.json).slice(0, 100)})`);
  check(r.json.catalog.packStatus["pack:event-halloween"].android === false && r.json.catalog.packStatus["pack:event-halloween"].standalonelinux64 === true, "pack status per platform");
  check((await call("GET", "/parties", undefined, mod, "parties.view")).status === 403, "moderators can't view");
  check((await call("POST", "/parties/change", { change: { op: "allOff", on: true }, expectRev: 0 }, admin, "parties.edit")).status === 403, "admins can't edit");
  check((await call("POST", "/parties/change", { change: { op: "allOff", on: true }, expectRev: 0 }, owner, "parties.view")).status === 403, "an action signed for another route is refused");

  // public v2 before any change
  let j = await pub();
  check(j.version === 1 && j.mode === "auto" && j.party === null && typeof j.rev === "number" && Array.isArray(j.dates) && Array.isArray(j.calendar) && typeof j.serverTime === "number", "public schedule stays version 1 (old clients keep working) and adds rev + dates");
  check(Object.keys(j.calendar[0]).sort().join() === "calendar,end,id,name,start", "calendar entries keep their v1 fields");

  r = await change({ op: "skip", partyId: 54, year: 2026 }, 0);
  check(r.status === 200 && r.json.schedule.rev === 1, "owner change: 200, rev 1");
  r = await change({ op: "skip", partyId: 54, year: 2027 }, 0);
  check(r.status === 409, "stale rev 409");
  check((await pub()).rev === 1, "public rev follows the change at once");

  // pack guard + runAnyway
  r = await change({ op: "run", partyId: 22 }, 1);
  check(r.status === 422 && /Not on the live release/.test(r.json.error), "run with a missing pack: 422");
  r = await change({ op: "run", partyId: 22 }, 1, { runAnyway: true });
  check(r.status === 200, "owner runAnyway: 200");
  r = await change({ op: "endEarly", partyId: 22 }, 2);
  check(r.status === 200 && !r.json.schedule.edits.some((e: any) => e.action === "run"), "end the run the same day: removed");

  // The in-game :admin-party route doesn't get "run anyway": a missing pack is refused and nothing changes.
  const rev = (await view()).json.schedule.rev;
  const ov = await fetch(api.base + "/api/internal/party-override", { method: "POST", headers: api.internalHeaders(), body: JSON.stringify({ mode: "party", party: "halloween2018", setBy: "someadmin" }) });
  check(ov.status === 422 && /Not on the live release/.test(((await ov.json()) as any).error) && (await view()).json.schedule.rev === rev, "internal override: pack guard applies, nothing changed");

  // run Holiday; phase 36 on day 1 shows up in the public dates
  r = await change({ op: "run", partyId: 0, end: new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10) }, 3);
  check(r.status === 200, `run Holiday (${JSON.stringify(r.json).slice(0, 100)})`);
  const run = r.json.schedule.edits.find((e: any) => e.action === "run");
  r = await change({ op: "phaseDay", partyId: 0, phaseId: 36, day: 1, scope: "year", year: run.year }, 4);
  check(r.status === 200, "phase 36 on day 1 this year");
  j = await pub();
  const ids = j.dates.map((w: any) => w.dateId).sort((a: number, b: number) => a - b);
  check(ids.includes(0) && ids.includes(36), `public dates carry the Holiday party and phase 36 (${ids.join()})`);
  check(j.dates.every((w: any) => /^\d{4}-\d\d-\d\dT00:00:00\.000Z$/.test(w.start) && /^\d{4}-\d\d-\d\dT00:00:00\.000Z$/.test(w.end)), "windows are UTC midnights");
  check(j.mode === "party" && j.party === "0|holidayevent", `mode/party derived from the run (${j.mode} ${j.party})`);
  const st = await internal();
  check(st.mode === "party" && st.party === "0|holidayevent" && st.active.includes("0|holidayevent"), "internal state agrees");

  // all off
  r = await change({ op: "allOff", on: true }, 5);
  j = await pub();
  check(r.status === 200 && j.mode === "none" && j.dates.length === 0, "all off: mode none, no dates");
  r = await change({ op: "allOff", on: false }, 6);
  r = await change({ op: "undo" }, 7);
  check(r.status === 200, "undo through the listener");
} catch (e) {
  check(false, `threw: ${(e as Error).stack}`);
} finally {
  await api.stop();
}
finish(api.logs());
