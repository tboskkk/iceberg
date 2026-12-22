// Party schedule store: rev check, overlap + pack guards, undo, orphans, override migration.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "party-store-"));
process.env.ICEBERG_DB_PATH = join(root, "db.sqlite");
process.env.CDN_DB_PATH = join(root, "cdn.db");
process.env.CDN_RELEASES_DIR = join(root, "releases");
mkdirSync(process.env.CDN_RELEASES_DIR);
const { importBaseDir } = await import("../cdn-server/src/services/cdnConfig.ts");
const { getSchedule, applyChange, currentResolved } = await import("../web-api/src/services/partyStore.ts");
const { setOverride } = await import("../web-api/src/services/partyOverride.ts");
const { setSetting } = await import("../web-api/src/database.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const P = (id: number, name: string, displayName: string, kind: string, s: string, e: string, packs: string[] = [], phases: unknown[] = []) =>
  ({ id, name, displayName, kind, defaultStart: s, defaultEnd: e, packs, phases });
const parties = JSON.stringify({ version: 1, contentVersion: CV, parties: [
  P(20, "summer", "Summer", "main", "07-04", "08-09"),
  P(30, "fall", "Fall", "main", "09-01", "09-20"),
  P(22, "halloween2018", "Halloween 2018", "main", "10-01", "10-24", ["pack:event-halloween"], [{ id: 52, name: "cutscene2", label: "Cutscene 2", defaultDay: 8 }]),
  P(54, "minifireworks", "Mini Fireworks", "side", "07-03", "07-06"),
] });
function base(platform: string, packs: string[]): string {
  const dir = join(root, `src-${platform}`);
  put(dir, `${platform}/catalog_1.17.2.1.bin`, "C"); put(dir, `${platform}/catalog_1.17.2.1.hash`, HASH);
  put(dir, `${platform}/a.bundle`, "A"); put(dir, `${platform}/content_state.bin`, "S");
  put(dir, `${platform}/packs.json`, JSON.stringify({ contentVersion: CV, packs: packs.map((label) => ({ label, bytes: 1 })) }));
  put(dir, `${platform}/parties.json`, parties);
  return dir;
}
const NOW = new Date("2026-06-01T12:00:00Z");
const act = (c: any, rev?: number, o: { runAnyway?: boolean; now?: Date } = {}) => applyChange(c, rev ?? getSchedule().rev, "tyler@x", { runAnyway: false, now: NOW, ...o });
const ok = (r: any): r is { ok: true; schedule: any; resolved: any } => r.ok === true;

try {
  // Catalog: halloween's pack is on Linux but not on Android.
  importBaseDir(base("StandaloneLinux64", ["pack:event-halloween"]), "1.17.2.1");
  importBaseDir(base("Android", ["pack:other"]), "1.17.2.1");

  const s0 = getSchedule();
  check(s0.rev === 0 && s0.edits.length === 0 && s0.allOff === false, "fresh schedule: rev 0, no edits, not all-off");

  // stale rev
  let r: any = act({ op: "skip", partyId: 30, year: 2026 }, s0.rev);
  check(ok(r) && r.schedule.rev === s0.rev + 1, "change increments rev by 1");
  r = act({ op: "skip", partyId: 20, year: 2026 }, s0.rev);
  check(!r.ok && r.status === 409, "stale rev 409");
  check(getSchedule().edits.length === 1, "stale write changed nothing");
  r = act({ op: "unskip", partyId: 30, year: 2026 });
  check(ok(r) && r.schedule.edits.length === 0 && r.schedule.rev === s0.rev + 2, "unskip removes the skip, rev +1");

  // overlap
  r = act({ op: "move", partyId: 30, year: 2026, start: "2026-07-20", end: "2026-08-02" });
  check(!r.ok && r.status === 422 && /Fall/.test(r.error) && /Summer/.test(r.error) && /2026-07-20/.test(r.error) && /2026-07-04/.test(r.error), `overlap refused 422 naming both (${r.error})`);
  r = act({ op: "move", partyId: 54, year: 2026, start: "2026-07-10", end: "2026-07-12" });
  check(ok(r), "a side event may sit inside a main party");

  // end before start
  r = act({ op: "move", partyId: 30, year: 2026, start: "2026-09-10", end: "2026-09-10" });
  check(!r.ok && r.status === 400, "end before start 400");
  r = act({ op: "move", partyId: 30, year: 2026, start: "2026-09-1", end: "2026-09-12" });
  check(!r.ok && r.status === 400, "bad date format 400");
  r = act({ op: "move", partyId: 999, year: 2026, start: "2026-09-10", end: "2026-09-12" });
  check(!r.ok && r.status === 400, "unknown party 400");

  // pack guard
  r = act({ op: "run", partyId: 22 });
  check(!r.ok && r.status === 422 && /Not on the live release: upload it on Releases/.test(r.error), `pack guard 422 (${r.error})`);
  r = act({ op: "run", partyId: 22 }, undefined, { runAnyway: true });
  check(ok(r) && r.schedule.edits.some((e: any) => e.partyId === 22 && e.action === "run" && e.start === "2026-06-01"), "pack guard: runAnyway succeeds, run starts today");
  const run = r.schedule.edits.find((e: any) => e.action === "run");
  check(run.end === "2026-06-24", `run default length = default range length (${run.end})`);

  // endEarly of a running party
  r = act({ op: "endEarly", partyId: 22 }, undefined, { now: new Date("2026-06-01T09:00:00Z") });
  check(ok(r) && !r.schedule.edits.some((e: any) => e.partyId === 22 && e.action === "run"), "endEarly on a run that starts today removes the run");
  r = act({ op: "run", partyId: 20, end: "2026-06-10" });
  check(ok(r), "run summer until a picked date");
  r = act({ op: "endEarly", partyId: 20 }, undefined, { now: new Date("2026-06-05T09:00:00Z") });
  check(ok(r) && r.schedule.edits.find((e: any) => e.partyId === 20 && e.action === "run")?.end === "2026-06-05", "endEarly on a run that started earlier ends the run today");
  r = act({ op: "run", partyId: 20, end: "2026-06-10" });
  r = act({ op: "endEarly", partyId: 20 }, undefined, { now: NOW });
  check(ok(r) && !r.schedule.edits.some((e: any) => e.partyId === 20 && e.action === "run"), "endEarly on a run that starts today removes the run (party)");
  r = act({ op: "endEarly", partyId: 30 });
  check(!r.ok && r.status === 400, "endEarly on a party that isn't running: 400");
  r = act({ op: "endEarly", partyId: 20 }, undefined, { now: new Date("2026-07-10T09:00:00Z") });
  check(ok(r) && r.schedule.edits.some((e: any) => e.partyId === 20 && e.action === "move" && e.start === "2026-07-04" && e.end === "2026-07-10"), "endEarly on a default occurrence = move to end today");


  // phaseDay
  r = act({ op: "phaseDay", partyId: 22, phaseId: 52, day: 3, scope: "default" }, undefined, { runAnyway: true });
  check(ok(r) && r.schedule.defaults["22"]?.phaseDays["52"] === 3, "phaseDay default scope");
  r = act({ op: "phaseDay", partyId: 22, phaseId: 52, day: 5, scope: "year", year: 2026 });
  check(ok(r) && r.schedule.edits.some((e: any) => e.partyId === 22 && e.year === 2026 && e.phaseDays?.["52"] === 5), "phaseDay year scope stored on this year's edit");
  r = act({ op: "phaseDay", partyId: 22, phaseId: 99, day: 5, scope: "year", year: 2026 });
  check(!r.ok && r.status === 400, "phaseDay for a phase the party doesn't have: 400");

  // default + allOff
  r = act({ op: "default", partyId: 30, inRotation: true, start: "09-05", end: "09-25" });
  check(ok(r) && r.schedule.defaults["30"]?.start === "09-05", "default change stored");
  r = act({ op: "default", partyId: 30, inRotation: true, start: "13-05", end: "09-25" });
  check(!r.ok && r.status === 400, "default with bad month/day 400");
  r = act({ op: "allOff", on: true });
  check(ok(r) && r.schedule.allOff === true && r.resolved.windows.length === 0, "allOff on: no windows");
  r = act({ op: "allOff", on: false });
  check(ok(r) && r.schedule.allOff === false, "allOff off");

  // undo
  const before = JSON.stringify({ d: getSchedule().defaults, e: getSchedule().edits, a: getSchedule().allOff });
  const revBefore = getSchedule().rev;
  r = act({ op: "skip", partyId: 30, year: 2026 });
  check(ok(r) && r.schedule.undo?.what, "a change records an undo snapshot");
  r = act({ op: "undo" }, undefined, { now: new Date(NOW.getTime() + 5 * 60_000) });
  check(ok(r) && JSON.stringify({ d: r.schedule.defaults, e: r.schedule.edits, a: r.schedule.allOff }) === before && r.schedule.rev === revBefore + 2, "undo restores defaults+edits within 10 min, rev +1");
  check(r.schedule.undo === undefined, "undo clears the snapshot");
  act({ op: "skip", partyId: 30, year: 2026 });
  r = act({ op: "undo" }, undefined, { now: new Date(NOW.getTime() + 11 * 60_000) });
  check(!r.ok && r.status === 409, "undo refused after 10 minutes (409)");
  r = act({ op: "undo" }, getSchedule().rev - 1);
  check(!r.ok && r.status === 409, "undo is rev-checked");

  // orphans
  const cur = getSchedule();
  setSetting("party_schedule", JSON.stringify({ ...cur, edits: [...cur.edits, { partyId: 99, year: 2026, action: "skip", setBy: "x", setAt: "2026-01-01T00:00:00Z" }] }));
  const c = currentResolved(NOW);
  check(c.orphans.join() === "99" && !c.resolved.windows.some((w: any) => w.partyId === 99), "orphan edits: listed, no windows, nothing breaks");
  r = act({ op: "deleteOrphan", partyId: 22 });
  check(!r.ok && r.status === 400, "deleteOrphan refuses a party that is in the catalog");
  r = act({ op: "deleteOrphan", partyId: 99 });
  check(ok(r) && !r.schedule.edits.some((e: any) => e.partyId === 99) && currentResolved(NOW).orphans.length === 0, "deleteOrphan removes its edits");

  // migration from party_override
  setSetting("party_schedule", "");
  setOverride({ mode: "none" });
  check(getSchedule().allOff === true, "migration: mode none -> allOff");
  setSetting("party_schedule", "");
  setOverride({ mode: "party", party: "20|summer", setBy: "root" });
  const m = getSchedule(new Date("2026-06-01T12:00:00Z"));
  const me = m.edits.find((e: any) => e.action === "run");
  check(!m.allOff && me?.partyId === 20 && me.start === "2026-06-01" && me.end === "2026-07-07" && me.setBy === "root", `migration: mode party -> run edit from today, default length (${JSON.stringify(me)})`);
  check(getSchedule().edits.length === m.edits.length, "migration happens once");

  // a move after "run now" must take effect (the run edit would otherwise outrank it)
  r = act({ op: "move", partyId: 20, year: 2026, start: "2026-06-10", end: "2026-06-21" });
  const occ20 = currentResolved(NOW).resolved.occurrences.find((o: any) => o.partyId === 20 && o.year === 2026);
  check(ok(r) && !r.schedule.edits.some((e: any) => e.partyId === 20 && e.action === "run") && occ20?.source === "moved" && occ20.start === "2026-06-10", `move after run now replaces the run (${JSON.stringify(occ20)})`);
} catch (e) {
  check(false, `threw: ${(e as Error).stack}`);
} finally {
  finish();
}
