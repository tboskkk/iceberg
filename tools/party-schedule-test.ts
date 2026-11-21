// Party schedule resolver: yearly defaults + this-year edits -> exact UTC windows.
import { makeChecker } from "./lib/harness.ts";
import { resolveSchedule, activeWindows, mainOverlaps, type CatalogParty, type PartyEdit, type PartyDefaults } from "../web-api/src/services/partySchedule.ts";

const { check, finish } = makeChecker();
const d = (s: string) => new Date(s);
const ph = (id: number, name: string, label: string, defaultDay: number) => ({ id, name, label, defaultDay });

const catalog: CatalogParty[] = [
  { id: 0, name: "holidayevent", displayName: "Holiday", kind: "main", defaultStart: "12-01", defaultEnd: "01-04", packs: [],
    phases: [ph(36, "holidaydecember6", "Dec 6", 6), ph(37, "holidaydecember9", "Dec 9", 9)] },
  { id: 22, name: "halloween2018", displayName: "Halloween 2018", kind: "main", defaultStart: "10-01", defaultEnd: "10-24", packs: [],
    phases: [ph(52, "halloweencutscene2", "Cutscene 2", 8)] },
  { id: 54, name: "minifireworks", displayName: "Mini Fireworks", kind: "side", defaultStart: "07-03", defaultEnd: "07-06", packs: [], phases: [] },
  { id: 20, name: "summer", displayName: "Summer", kind: "main", defaultStart: "07-04", defaultEnd: "08-09", packs: [], phases: [] },
];
const edit = (e: Partial<PartyEdit> & Pick<PartyEdit, "partyId" | "action">): PartyEdit =>
  ({ year: 2026, setBy: "t", setAt: "2026-01-01T00:00:00Z", ...e });
const win = (r: ReturnType<typeof resolveSchedule>, id: number) => r.windows.find((w) => w.dateId === id);
const T = (s: string) => `${s}T00:00:00.000Z`;

{
  const r = resolveSchedule(catalog, {}, [], false, d("2026-10-05T12:00:00Z"));
  check(win(r, 22)?.start === T("2026-10-01") && win(r, 22)?.end === T("2026-10-24"), "default window: party 22");
  check(win(r, 52)?.start === T("2026-10-08") && win(r, 52)?.end === T("2026-10-24"), "default window: phase 52 day 8 -> party end");
  check(win(r, 52)?.kind === "phase" && win(r, 22)?.kind === "party", "kinds");
}
{
  const r = resolveSchedule(catalog, {}, [], false, d("2027-01-02T12:00:00Z"));
  const o = r.occurrences.find((x) => x.partyId === 0)!;
  check(o.year === 2026 && o.start === "2026-12-01" && o.end === "2027-01-04", "wrap viewed in January: one occurrence keyed to 2026");
  check(r.occurrences.filter((x) => x.partyId === 0 && x.year === 2026).length === 1 && !r.occurrences.some((x) => x.partyId === 0 && x.year === 2027 && x.start.startsWith("2027-01")), "wrap viewed in January: one occurrence for 2026, no second one starting in January");
  check(activeWindows(r, d("2027-01-02T12:00:00Z")).some((w) => w.dateId === 36), "wrap viewed in January: phase 36 active");
}
{
  const defs: PartyDefaults = { "22": { inRotation: true, start: "10-01", end: "10-24", phaseDays: { "52": 3 } } };
  const r = resolveSchedule(catalog, defs, [], false, d("2026-10-05T12:00:00Z"));
  check(win(r, 52)?.start === T("2026-10-03"), "phaseDays default override");
}
{
  const r = resolveSchedule(catalog, {}, [edit({ partyId: 22, action: "move", start: "2026-10-10", end: "2026-10-30" })], false, d("2026-10-05T12:00:00Z"));
  check(win(r, 22)?.start === T("2026-10-10") && win(r, 22)?.end === T("2026-10-30"), "move: party window");
  check(win(r, 52)?.start === T("2026-10-17"), "move: phase follows");
  check(r.occurrences.find((o) => o.partyId === 22)?.source === "moved", "move: source moved");
}
{
  const r = resolveSchedule(catalog, {}, [edit({ partyId: 22, action: "move", start: "2026-10-10", end: "2026-10-14" })], false, d("2026-10-05T12:00:00Z"));
  check(!r.windows.some((w) => w.dateId === 52 && w.start.startsWith("2026")), "phase past end after move: no 2026 window");
  check(r.warnings.filter((w) => w.includes("52")).length === 1, "phase past end after move: one warning naming 52");
  check(r.windows.some((w) => w.dateId === 22 && w.start.startsWith("2026-10-10")), "phase past end after move: party still there");
}
{
  const r = resolveSchedule(catalog, {}, [edit({ partyId: 22, action: "skip" })], false, d("2026-10-05T12:00:00Z"));
  const o26 = r.occurrences.find((o) => o.partyId === 22 && o.year === 2026)!;
  const o27 = r.occurrences.find((o) => o.partyId === 22 && o.year === 2027);
  check(o26.skipped, "skip: 2026 skipped");
  check(o27 !== undefined && !o27.skipped, "skip: 2027 occurrence present and not skipped");
  check(!r.windows.some((w) => w.dateId === 22 && w.start.startsWith("2026")), "skip: nothing in 2026");
}
{
  const now = d("2026-11-21T10:00:00Z");
  const r = resolveSchedule(catalog, {}, [edit({ partyId: 22, action: "run", start: "2026-11-21", end: "2026-12-01" })], false, now);
  check(activeWindows(r, now).some((w) => w.dateId === 22), "run now: party active");
  check(r.occurrences.find((o) => o.partyId === 22 && o.year === 2026)?.source === "run", "run now: source run");
}
{
  const defs: PartyDefaults = { "22": { inRotation: false, start: "10-01", end: "10-24", phaseDays: {} } };
  const now = d("2026-09-25T12:00:00Z");
  check(!resolveSchedule(catalog, defs, [], false, now).occurrences.some((o) => o.partyId === 22), "not in rotation: no default occurrence");
  const r = resolveSchedule(catalog, defs, [edit({ partyId: 22, action: "run", start: "2026-09-25", end: "2026-10-05" })], false, now);
  check(r.occurrences.some((o) => o.partyId === 22) && win(r, 22) !== undefined, "not in rotation: run still produces one");
}
{
  const r = resolveSchedule(catalog, {}, [], true, d("2026-10-05T12:00:00Z"));
  check(r.windows.length === 0, "all off: no windows");
  check(r.occurrences.length > 0, "all off: occurrences still listed");
}
{
  const now = d("2026-07-04T12:00:00Z");
  const r = resolveSchedule(catalog, {}, [], false, now);
  const ids = activeWindows(r, now).map((w) => w.dateId);
  check(ids.includes(20) && ids.includes(54), "side inside main: both active");
  check(mainOverlaps(r).length === 0, "side inside main: no main overlap");
}
{
  const now = d("2026-07-01T12:00:00Z");
  const r = resolveSchedule(catalog, {}, [edit({ partyId: 22, action: "move", start: "2026-07-20", end: "2026-08-02" })], false, now);
  check(mainOverlaps(r).length === 1, "stored main overlap: reported");
  check(win(r, 20) !== undefined && win(r, 22) === undefined, "stored main overlap: earlier-starting party kept");
  check(r.warnings.some((w) => w.includes("Summer") && w.includes("Halloween 2018")), "stored main overlap: warning names both");
}
{
  const r = resolveSchedule([{ ...catalog[1]!, defaultStart: "10-24", defaultEnd: "10-24" }], {}, [], false, d("2026-10-05T12:00:00Z"));
  check(r.windows.length === 0, "empty default range: no windows, no crash");
}
finish();
