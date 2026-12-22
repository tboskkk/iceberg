// Parties page: now strip, timeline, party card, forms for owners only,
// stale/overlap/pack-guard answers, audit rows, game refresh, undo.
// Stubs the two clients and calls route.run(ctx) directly.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChecker } from "../../tools/lib/harness.ts";
import { openStore } from "../src/store.ts";
import { queryAudit } from "../src/audit.ts";
import { partiesRoutes } from "../src/pages/parties.ts";
import { SafeHtml } from "../src/web.ts";
import type { Clients } from "../src/clients.ts";

const { check, finish } = makeChecker();
const store = openStore(join(mkdtempSync(join(tmpdir(), "parties-")), "admin.db"), ["boss@x.com"]);
const NOW = "2026-10-09T12:00:00.000Z";
const mk = (email: string, role: any) => ({ email, role, extras: [] as string[], linkedSwid: null, disabled: false, addedBy: "", addedAt: 0, updatedAt: 0 });
const owner = mk("boss@x.com", "owner");
const admin = mk("adm@x.com", "admin");

const ph = (id: number, name: string, label: string, defaultDay: number) => ({ id, name, label, defaultDay });
const parties = [
  { id: 10, name: "halloween", displayName: "Halloween", kind: "main", packs: ["halloween"], defaultStart: "10-01", defaultEnd: "10-24", inRotation: true,
    phases: [ph(11, "halloweencutscene1", "Cutscene 1", 1), ph(12, "halloweencutscene2", "Cutscene 2", 8), ph(13, "halloweencutscene3", "Cutscene 3", 15)] },
  { id: 20, name: "holidayconstruction", displayName: "Holiday Construction", kind: "main", packs: ["xmas"], defaultStart: "11-23", defaultEnd: "12-01", inRotation: true, phases: [] },
  { id: 50, name: "fishbucket", displayName: "Fish Bucket", kind: "side", packs: [], defaultStart: "03-01", defaultEnd: "03-08", inRotation: true, phases: [] },
];
const occ = (partyId: number, kind: string, start: string, end: string, source = "default", skipped = false) => ({ partyId, year: 2026, kind, start, end, source, skipped });
const win = (partyId: number, dateId: number, name: string, kind: string, start: string, end: string) => ({ partyId, dateId, name, kind, start: `${start}T00:00:00.000Z`, end: `${end}T00:00:00.000Z` });
function viewOf(over: any = {}) {
  return {
    now: NOW,
    schedule: { rev: 4, defaults: {}, edits: [], allOff: false },
    resolved: {
      occurrences: [occ(10, "main", "2026-10-01", "2026-10-24"), occ(20, "main", "2026-11-23", "2026-12-01", "moved"), occ(50, "side", "2026-10-20", "2026-10-27", "default", true)],
      windows: [win(10, 10, "halloween", "party", "2026-10-01", "2026-10-24"), win(10, 11, "halloweencutscene1", "phase", "2026-10-01", "2026-10-24"),
        win(10, 12, "halloweencutscene2", "phase", "2026-10-08", "2026-10-24"), win(10, 13, "halloweencutscene3", "phase", "2026-10-15", "2026-10-24")],
      warnings: [],
    },
    catalog: { source: "release", clientVersion: "1.0", parties, packStatus: { halloween: { android: true }, xmas: { android: false } }, olderVersionsMissing: {} },
    orphans: [99],
    ...over,
  };
}

let view: any = viewOf();
let changeReply: { status: number; json: any } = { status: 200, json: { schedule: {}, resolved: {} } };
let gameReachable = true;
const webCalls: any[] = [];
const gameCalls: any[] = [];
const clients: Clients = {
  async callWebApi(_a, action, method, path, body) {
    webCalls.push({ action, method, path, body });
    if (path === "/parties" && method === "GET") return { ok: true, status: 200, json: view };
    if (path === "/parties/change") return { ok: true, status: changeReply.status, json: changeReply.json };
    return { ok: false, unreachable: true, detail: "no route" };
  },
  async callGameServer(_a, action, method, path, body) {
    gameCalls.push({ action, method, path, body });
    return gameReachable ? { ok: true, status: 200, json: { sent: 3 } } : { ok: false, unreachable: true, detail: "down" };
  },
};
const routes = partiesRoutes(clients, store);

async function call(key: string, staff: any, url: string, form?: Record<string, string | string[]>) {
  const fd = form ? new FormData() : undefined;
  for (const [k, v] of Object.entries(form ?? {})) for (const x of Array.isArray(v) ? v : [v]) fd!.append(k, x);
  const out = await routes[key]!.run({ req: new Request(`http://x${url}`), url: new URL(`http://x${url}`), actor: { email: staff.email, role: staff.role, extras: staff.extras }, staff, csrf: "tok", form: fd });
  if (out instanceof SafeHtml) return { status: 200, text: out.toString(), loc: null as string | null };
  return { status: out.status, text: await out.text(), loc: out.headers.get("Location") };
}
const post = (staff: any, f: Record<string, string | string[]>) => call("POST /parties/change", staff, "/parties/change", { _csrf: "tok", expectRev: "4", ...f });

// --- strip, timeline
let r = await call("GET /parties", admin, "/parties");
check(r.status === 200 && r.text.includes("Halloween") && r.text.includes("day 10 of 23") === false && r.text.includes("day 9 of 23"), "now strip: Halloween day 9 of 23");
check(r.text.includes("moved") && r.text.includes("skipped this year"), "timeline marks moved and skipped this year");
check(/class="[^"]*\bside\b[^"]*"[^>]*>[^<]*(<[^>]+>)*[^<]*Fish Bucket/.test(r.text) || r.text.includes('class="party side"'), "side events carry class side");
check(r.text.includes("99") && r.text.includes("not in the live release"), "orphans listed");
check(!r.text.includes('action="/parties/change"'), "an admin sees no forms");
check(!r.text.includes("old calendar"), "no fallback banner for a release catalog");
check(r.text.includes('href="/parties/party?id=10"'), "party links to its card");

view = viewOf({ catalog: { ...viewOf().catalog, source: "calendar" } });
r = await call("GET /parties", admin, "/parties");
check(r.text.includes("Party list comes from the old calendar. Ship a release to update it."), "fallback banner for the calendar source");
view = viewOf();

r = await call("GET /parties", owner, "/parties");
check(r.text.includes('action="/parties/change"') && r.text.includes('value="allOff"'), "the owner gets the all-off switch");
check(r.text.includes('value="skip"') && r.text.includes('name="partyId" value="20"'), "skip-next targets the next upcoming main party (Holiday Construction)");
check(!r.text.includes('value="undo"'), "no undo without a recent change");

view = viewOf({ schedule: { rev: 4, defaults: {}, edits: [], allOff: false, undo: { before: {}, at: "2026-10-09T11:55:00.000Z", by: "boss@x.com", what: "x" } } });
r = await call("GET /parties", owner, "/parties");
check(r.text.includes('value="undo"'), "undo shows within 10 minutes of the last change");
view = viewOf({ schedule: { rev: 4, defaults: {}, edits: [], allOff: false, undo: { before: {}, at: "2026-10-09T11:40:00.000Z", by: "boss@x.com", what: "x" } } });
r = await call("GET /parties", owner, "/parties");
check(!r.text.includes('value="undo"'), "and not after");
view = viewOf();

// --- card
r = await call("GET /parties/party", admin, "/parties/party?id=10");
check(r.status === 200 && r.text.includes("Cutscene 2: day 8 → Oct 8"), "card shows phase row 'Cutscene 2: day 8 → Oct 8'");
check(r.text.includes("Oct 1") && r.text.includes("Oct 23"), "card shows the dates (last day inclusive)");
check(!r.text.includes('action="/parties/change"') && !r.text.includes("Run anyway"), "admin card has no forms");
check((await call("GET /parties/party", admin, "/parties/party?id=999")).status === 404, "unknown party is a 404");
r = await call("GET /parties/party", admin, "/parties/party?id=20");
check(r.text.includes("Not on the live release: upload it on Releases"), "missing pack is called out");
check(!r.text.includes("Run anyway"), "admin never sees Run anyway");
r = await call("GET /parties/party", owner, "/parties/party?id=20");
check(r.text.includes("Run anyway"), "owner sees Run anyway for a missing pack");
r = await call("GET /parties/party", owner, "/parties/party?id=10");
check(!r.text.includes("Run anyway"), "no Run anyway when the content is there");
r = await call("GET /parties/party", owner, "/parties/party?id=10&pstart=2026-10-10&pend=2026-10-31");
check(r.text.includes("Cutscene 2") && r.text.includes("Oct 17") && webCalls.filter((c) => c.path === "/parties/change").length === 0, "preview shows moved phase dates and saves nothing");

// a phase pushed past the end keeps its stored day on the card and is flagged (no window exists for it)
view = viewOf({ resolved: { ...viewOf().resolved, occurrences: [{ ...occ(10, "main", "2026-10-01", "2026-10-24"), phaseDays: { "13": 40 } }, ...viewOf().resolved.occurrences.slice(1)],
  windows: viewOf().resolved.windows.filter((w: any) => w.dateId !== 13) } });
r = await call("GET /parties/party", owner, "/parties/party?id=10");
check(r.text.includes("Cutscene 3: day 40") && r.text.includes("won't run this time") && r.text.includes('name="day" min="1" max="366" value="40"'), "a phase past the end shows its stored day, flagged, and the box keeps it");
view = viewOf();

// --- changes
const auditCount = () => queryAudit(store, { action: "parties.edit", result: "ok", limit: 50 }).length;
let a0 = auditCount();
webCalls.length = gameCalls.length = 0;
r = await post(owner, { op: "move", partyId: "10", year: "2026", start: "2026-10-05", end: "2026-10-20" });
const sent = webCalls.find((c) => c.path === "/parties/change")?.body;
check(r.status === 303 && r.loc === "/parties/party?id=10&msg=saved", `success redirects to the card (${r.status} ${r.loc})`);
check(sent?.expectRev === 4 && sent.change.op === "move" && sent.change.end === "2026-10-21" && sent.runAnyway === false, `move sends an exclusive end date and rev (${JSON.stringify(sent)})`);
check(gameCalls.length === 1 && gameCalls[0].path === "/parties/refresh" && gameCalls[0].action === "parties.edit", "game refresh called once");
check(auditCount() === a0 + 1, "one audit row");
r = await call("GET /parties/party", owner, "/parties/party?id=10&msg=saved");
check(r.text.includes("Players see this as they change rooms (~1 min)"), "success banner");
r = await call("GET /parties/party", owner, "/parties/party?id=10&msg=<b>x</b>");
check(!r.text.includes("<b>x</b>"), "unknown msg values are ignored");

gameReachable = false; gameCalls.length = 0;
r = await post(owner, { op: "skip", partyId: "20", year: "2026" });
check(r.status === 303 && r.loc === "/parties/party?id=20&msg=savedLate", "unreachable game server still saves, with the late banner");
r = await call("GET /parties/party", owner, "/parties/party?id=20&msg=savedLate");
check(r.text.includes("within 15 minutes"), "late banner says 15 minutes");
gameReachable = true;

changeReply = { status: 409, json: { error: "stale" } };
a0 = auditCount(); gameCalls.length = 0;
r = await post(owner, { op: "run", partyId: "10" });
check(r.status === 409 && r.text.includes("changed since"), "409 shows the stale copy");
check(auditCount() === a0 && gameCalls.length === 0, "no audit row or refresh on refusal");

changeReply = { status: 422, json: { error: "Halloween (a to b) overlaps Holiday Construction (c to d). Two main parties can't run at the same time." } };
r = await post(owner, { op: "run", partyId: "10" });
check(r.status === 422 && r.text.includes("overlaps Holiday Construction") && !r.text.includes("Run anyway"), "overlap error inline, no override");
changeReply = { status: 422, json: { error: "Not on the live release: upload it on Releases (xmas)" } };
r = await post(owner, { op: "run", partyId: "20" });
check(r.status === 422 && r.text.includes("Not on the live release") && r.text.includes('name="runAnyway"'), "pack-guard error inline with Run anyway for the owner");
changeReply = { status: 200, json: { schedule: {}, resolved: {} } };
webCalls.length = 0;
r = await post(owner, { op: "run", partyId: "20", runAnyway: "1" });
check(webCalls.find((c) => c.path === "/parties/change")?.body.runAnyway === true, "Run anyway re-post sends runAnyway");

r = await post(owner, { op: "phaseDay", partyId: "10", phaseId: "12", day: "9", scope: "year", year: "2026" });
check(r.status === 303 && webCalls.at(-1).body.change.day === 9 && webCalls.at(-1).body.change.phaseId === 12, "phase day change parsed to numbers");
r = await post(owner, { op: "default", partyId: "10", inRotation: "1", start: "10-02", end: "10-24" });
check(webCalls.at(-1).body.change.end === "10-25" && webCalls.at(-1).body.change.inRotation === true, "default last day 10-24 sent as exclusive 10-25");
r = await post(owner, { op: "allOff", on: "1" });
check(r.loc === "/parties?msg=saved" && webCalls.at(-1).body.change.on === true, "all-off redirects to the strip");
r = await post(owner, { op: "bogus", partyId: "10" });
check(r.status === 400, "unknown op is refused");
r = await post(owner, { op: "move", partyId: "10", year: "2026", start: "nope", end: "2026-10-20" });
check(r.status === 400, "a bad date is refused before calling the web API");
check(auditCount() >= a0 + 1, "audit rows exist");
check(queryAudit(store, { action: "parties.edit", result: "ok", limit: 50 }).every((x) => x.actor === "boss@x.com"), "audit rows name the actor");

// --- off-calendar parties: own section, no yearly default, schedule by date
const waddle = { id: 60, name: "waddleon", displayName: "Waddle On", kind: "main", packs: [], defaultStart: "08-15", defaultEnd: "09-06", inRotation: false, calendar: false, phases: [] };
const cart = { id: 61, name: "carworld", displayName: "Car World", kind: "side", packs: [], defaultStart: "07-03", defaultEnd: "07-06", inRotation: false, calendar: false, phases: [] };
view = viewOf({ catalog: { ...viewOf().catalog, parties: [...parties, waddle, cart] },
  resolved: { ...viewOf().resolved, occurrences: [...viewOf().resolved.occurrences, { ...occ(60, "main", "2026-10-05", "2026-10-12", "run") }] } });
r = await call("GET /parties", owner, "/parties");
const [cal, off] = r.text.split("Not on the calendar");
check(!!off && !cal!.includes("Waddle On") && !cal!.includes("Car World"), "off-calendar parties are left off the timeline and get their own section");
check(off!.includes("Waddle On") && off!.includes("running") && off!.includes('value="endEarly"') && off!.includes('name="partyId" value="60"'), "a running off-calendar party shows End it today");
check(off!.includes("Car World") && off!.includes("not scheduled") && off!.includes('value="run"') && off!.includes('name="partyId" value="61"'), "an idle off-calendar party offers Run now");
check(!cal!.includes('name="partyId" value="60"'), "skip-next ignores off-calendar parties");
r = await call("GET /parties", admin, "/parties");
check(r.text.includes("Not on the calendar") && !r.text.includes('action="/parties/change"'), "admin sees the section without forms");
r = await call("GET /parties/party", owner, "/parties/party?id=61");
check(r.text.includes("Not on the annual calendar") && !r.text.includes('value="default"') && r.text.includes("Schedule"), "off-calendar card has no yearly default and a Schedule form");
r = await call("GET /parties/party", owner, "/parties/party?id=61&pstart=2027-01-10&pend=2027-01-20");
check(r.text.includes('name="year" value="2027"'), "scheduling an off-calendar party uses the year of its first day");
view = viewOf();

finish("");
