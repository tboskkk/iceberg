// The stored party schedule: yearly defaults, this-year edits, one rev counter,
// one-step undo. All writes go through applyChange (rev check, validation,
// overlap and content-pack guards). Settings key: party_schedule.
import { getSetting, setSetting } from "../database.ts";
import { logSafe } from "../utils/logSafe.ts";
import { liveCatalog, type LiveCatalog } from "./partyCatalog.ts";
import { getOverride } from "./partyOverride.ts";
import { validMonthDay } from "./parties.ts";
import { defaultRange, mainOverlaps, resolveSchedule, type CatalogParty, type Forced, type Occurrence, type PartyDefault, type PartyDefaults, type PartyEdit, type Resolved } from "./partySchedule.ts";

const KEY = "party_schedule";
const UNDO_MS = 10 * 60_000;
const DAY = 86_400_000;
const MAX_EDITS = 500;

type Snapshot = { defaults: PartyDefaults; edits: PartyEdit[]; allOff: boolean; forced?: Forced | null };
export interface StoredSchedule { rev: number; defaults: PartyDefaults; edits: PartyEdit[]; allOff: boolean; forced?: Forced | null; undo?: { before: Snapshot; at: string; by: string; what: string } }
export type Change =
    | { op: "run"; partyId: number; end?: string }
    | { op: "force"; partyId: number }
    | { op: "unforce" }
    | { op: "endEarly"; partyId: number }
    | { op: "move"; partyId: number; year: number; start: string; end: string }
    | { op: "skip" | "unskip"; partyId: number; year: number }
    | { op: "phaseDay"; partyId: number; phaseId: number; day: number; scope: "year" | "default"; year?: number }
    | { op: "default"; partyId: number; inRotation: boolean; start: string; end: string }
    | { op: "allOff"; on: boolean }
    | { op: "undo" }
    | { op: "deleteOrphan"; partyId: number };
export type ChangeResult = { ok: true; schedule: StoredSchedule; resolved: Resolved } | { ok: false; status: 400 | 409 | 422; error: string };

const log = (m: string) => console.log(`[${new Date().toISOString()}] [PARTY] ${m}`);
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (iso: string) => Date.parse(`${iso}T00:00:00.000Z`);
const todayOf = (now: Date) => isoDay(now.getTime());
const validIso = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(dayMs(s)) && isoDay(dayMs(s)) === s;
const validYear = (y: unknown): y is number => Number.isInteger(y) && (y as number) >= 2000 && (y as number) <= 2100;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function parseStored(raw: string | null): StoredSchedule | null {
    if (!raw) return null;
    try {
        const v = JSON.parse(raw);
        if (!v || typeof v !== "object" || !Number.isInteger(v.rev) || !v.defaults || typeof v.defaults !== "object" || !Array.isArray(v.edits) || typeof v.allOff !== "boolean") return null;
        return v as StoredSchedule;
    } catch { return null; }
}
function save(s: StoredSchedule): void { setSetting(KEY, JSON.stringify(s)); }

/** The defaults entry for a party, from the catalog when nothing is stored yet. */
const defaultOf = (s: StoredSchedule, p: CatalogParty): PartyDefault =>
    s.defaults[String(p.id)] ?? { inRotation: p.inRotation !== false, start: p.defaultStart, end: p.defaultEnd, phaseDays: {} };

/** The year of the default occurrence a "run now" belongs to: the one running today, else today's year. */
function runYear(d: PartyDefault, today: string): number {
    const ty = Number(today.slice(0, 4));
    for (const y of [ty - 1, ty]) {
        const r = defaultRange(d.start, d.end, y);
        if (r.start <= today && today < r.end) return y;
    }
    return ty;
}
function defaultLengthDays(d: PartyDefault): number {
    const r = defaultRange(d.start, d.end, 2001);
    return Math.round((dayMs(r.end) - dayMs(r.start)) / DAY);
}

/** A party by "<id>|<name>", name or id, any case. */
export function findParty(parties: CatalogParty[], text: unknown): CatalogParty | undefined {
    if (typeof text !== "string" || !text) return undefined;
    const t = text.toLowerCase();
    return parties.find((p) => `${p.id}|${p.name}` === t || p.name === t || String(p.id) === t);
}

/** First read: carry the old party_override over once. */
function migrate(now: Date): StoredSchedule {
    const s: StoredSchedule = { rev: 0, defaults: {}, edits: [], allOff: false };
    const ov = getOverride();
    if (ov.mode === "none") s.allOff = true;
    else if (ov.mode === "party" && ov.party) {
        const p = findParty(liveCatalog().parties, ov.party);
        if (p) {
            const today = todayOf(now);
            const d = defaultOf(s, p);
            s.edits.push({ partyId: p.id, year: runYear(d, today), action: "run", start: today, end: isoDay(dayMs(today) + defaultLengthDays(d) * DAY), setBy: ov.setBy ?? "migration", setAt: ov.setAt ?? now.toISOString() });
        } else log(`couldn't migrate the party override ${logSafe(ov.party, 60)}: not in the catalog`);
    }
    save(s);
    return s;
}

export function getSchedule(now: Date = new Date()): StoredSchedule {
    return parseStored(getSetting(KEY)) ?? migrate(now);
}

export function currentResolved(now: Date = new Date()): { resolved: Resolved; catalog: LiveCatalog; orphans: number[] } {
    const s = getSchedule(now);
    const catalog = liveCatalog();
    const known = new Set(catalog.parties.map((p) => p.id));
    const orphans = [...new Set(s.edits.map((e) => e.partyId).filter((id) => !known.has(id)))].sort((a, b) => a - b);
    return { resolved: resolveSchedule(catalog.parties, s.defaults, s.edits, s.allOff, now, s.forced ?? null), catalog, orphans };
}

const fail = (status: 400 | 409 | 422, error: string): ChangeResult => ({ ok: false, status, error });
const STALE = "The schedule changed since this page was loaded. Reload and try again.";

function missingPacks(p: CatalogParty, cat: LiveCatalog): string[] {
    const out: string[] = [];
    for (const label of p.packs) {
        const st = cat.packStatus[label];
        if (!st || Object.values(st).length === 0 || Object.values(st).some((v) => !v)) out.push(label);
    }
    return out;
}

/** Ends an occurrence today: trims a run or a move that already started, skips one that starts today or later. */
function endOccurrence(edits: PartyEdit[], occ: Occurrence, today: string, stamp: { setBy: string; setAt: string }): PartyEdit[] {
    const mine = (e: PartyEdit) => e.partyId === occ.partyId && e.year === occ.year;
    const run = edits.find((e) => mine(e) && e.action === "run");
    if (occ.source === "run" && run) {
        if (run.start! < today) { run.end = today; return edits; }
        return edits.filter((e) => e !== run);
    }
    if (occ.start < today) {
        const prev = edits.find((e) => mine(e) && e.action === "move");
        const out = edits.filter((e) => !(mine(e) && e.action === "move"));
        out.push({ partyId: occ.partyId, year: occ.year, action: "move", start: occ.start, end: today, ...(prev?.phaseDays ? { phaseDays: prev.phaseDays } : {}), ...stamp });
        return out;
    }
    const out = edits.filter((e) => !(mine(e) && (e.action === "move" || e.action === "run")));
    out.push({ partyId: occ.partyId, year: occ.year, action: "skip", ...stamp });
    return out;
}

const keyOfPair = (a: { partyId: number; year: number }, b: { partyId: number; year: number }) => [`${a.partyId}/${a.year}`, `${b.partyId}/${b.year}`].sort().join("|");

export function applyChange(change: Change, expectRev: number, actor: string, opts: { runAnyway: boolean; now?: Date }): ChangeResult {
    const now = opts.now ?? new Date();
    const cur = getSchedule(now);
    if (expectRev !== cur.rev) return fail(409, STALE);
    const cat = liveCatalog();
    const byId = new Map(cat.parties.map((p) => [p.id, p]));
    const today = todayOf(now);
    const stamp = { setBy: actor, setAt: now.toISOString() };

    if (change.op === "undo") {
        if (!cur.undo) return fail(409, "Nothing to undo.");
        if (now.getTime() - Date.parse(cur.undo.at) > UNDO_MS) return fail(409, "Undo is only available for 10 minutes after a change.");
        const next: StoredSchedule = { rev: cur.rev + 1, defaults: clone(cur.undo.before.defaults), edits: clone(cur.undo.before.edits), allOff: cur.undo.before.allOff, forced: clone(cur.undo.before.forced ?? null) };
        save(next);
        log(`undo by ${logSafe(actor, 60)} (rev ${next.rev})`);
        return { ok: true, schedule: next, resolved: currentResolved(now).resolved };
    }

    const before: Snapshot = clone({ defaults: cur.defaults, edits: cur.edits, allOff: cur.allOff, forced: cur.forced ?? null });
    const next: StoredSchedule = { rev: cur.rev + 1, defaults: clone(cur.defaults), edits: clone(cur.edits), allOff: cur.allOff, forced: clone(cur.forced ?? null) };
    let what = change.op as string;
    let guardParty: CatalogParty | undefined;

    if (change.op === "deleteOrphan") {
        if (!Number.isInteger(change.partyId)) return fail(400, "Bad party.");
        if (byId.has(change.partyId)) return fail(400, "That party is in the live release; it isn't an orphan.");
        next.edits = next.edits.filter((e) => e.partyId !== change.partyId);
        delete next.defaults[String(change.partyId)];
        what = `deleted edits of party ${change.partyId}`;
    } else if (change.op === "unforce") {
        if (!cur.forced) return fail(400, "No party is forced on.");
        const was = byId.get(cur.forced.partyId)?.displayName ?? `party ${cur.forced.partyId}`;
        next.forced = null;
        what = `turned force off for ${was}`;
    } else if (change.op === "allOff") {
        if (typeof change.on !== "boolean") return fail(400, "Bad switch.");
        next.allOff = change.on;
        what = change.on ? "all parties off" : "all parties back on";
    } else {
        const p = byId.get((change as any).partyId);
        if (!p) return fail(400, "Unknown party.");
        const label = p.displayName;
        const others = (pred: (e: PartyEdit) => boolean) => next.edits.filter((e) => !(e.partyId === p.id && pred(e)));
        switch (change.op) {
            case "run": {
                const d = defaultOf(cur, p);
                const end = change.end ?? isoDay(dayMs(today) + defaultLengthDays(d) * DAY);
                if (!validIso(end)) return fail(400, "Bad end date.");
                if (dayMs(end) <= dayMs(today)) return fail(400, "The end date must be after today.");
                next.edits = others((e) => e.action === "run");
                next.edits.push({ partyId: p.id, year: p.calendar === false ? Number(today.slice(0, 4)) : runYear(d, today), action: "run", start: today, end, ...stamp });
                guardParty = p; what = `run ${label} now`;
                break;
            }
            case "force": {
                if (cur.forced?.partyId === p.id) return fail(400, `${label} is already forced on.`);
                const was = cur.forced ? byId.get(cur.forced.partyId)?.displayName ?? `party ${cur.forced.partyId}` : null;
                next.forced = { partyId: p.id, start: today, ...stamp };
                guardParty = p; what = `forced ${label} on${was ? ` (instead of ${was})` : ""}`;
                break;
            }
            case "endEarly": {
                if (cur.forced?.partyId === p.id) {
                    next.forced = null;
                    what = `turned force off for ${label}`;
                    break;
                }
                const occ = currentResolved(now).resolved.occurrences.find((o) => o.partyId === p.id && !o.skipped && o.start <= today && today < o.end);
                if (!occ) return fail(400, `${label} isn't running.`);
                next.edits = endOccurrence(next.edits, occ, today, stamp);
                what = `end ${label} early`;
                break;
            }
            case "move": {
                if (!validYear(change.year)) return fail(400, "Bad year.");
                if (!validIso(change.start) || !validIso(change.end)) return fail(400, "Dates must look like 2026-10-24.");
                if (dayMs(change.end) <= dayMs(change.start)) return fail(400, "The end must be after the start.");
                if (dayMs(change.end) - dayMs(change.start) > 400 * DAY) return fail(400, "A party can't run longer than 400 days.");
                // A "run now" for that year would outrank the move, so the move replaces it (keeping its phase days).
                const prev = next.edits.find((e) => e.partyId === p.id && e.year === change.year && e.action === "move")
                    ?? next.edits.find((e) => e.partyId === p.id && e.year === change.year && e.action === "run");
                next.edits = others((e) => e.year === change.year && (e.action === "move" || e.action === "skip" || e.action === "run"));
                next.edits.push({ partyId: p.id, year: change.year, action: "move", start: change.start, end: change.end, ...(prev?.phaseDays ? { phaseDays: prev.phaseDays } : {}), ...stamp });
                guardParty = p; what = `move ${label} to ${change.start} - ${change.end}`;
                break;
            }
            case "skip":
            case "unskip": {
                if (!validYear(change.year)) return fail(400, "Bad year.");
                next.edits = others((e) => e.year === change.year && e.action === "skip");
                if (change.op === "skip") next.edits.push({ partyId: p.id, year: change.year, action: "skip", ...stamp });
                else guardParty = p;
                what = `${change.op} ${label} ${change.year}`;
                break;
            }
            case "phaseDay": {
                const ph = p.phases.find((x) => x.id === change.phaseId);
                if (!ph) return fail(400, `${label} has no phase ${logSafe(change.phaseId, 12)}.`);
                if (!Number.isInteger(change.day) || change.day < 1 || change.day > 366) return fail(400, "The day must be a whole number from 1 to 366.");
                if (change.scope === "default") {
                    const d = defaultOf(cur, p);
                    next.defaults[String(p.id)] = { ...d, phaseDays: { ...d.phaseDays, [String(ph.id)]: change.day } };
                } else if (change.scope === "year") {
                    if (!validYear(change.year)) return fail(400, "Bad year.");
                    const target = next.edits.find((e) => e.partyId === p.id && e.year === change.year && e.action === "run")
                        ?? next.edits.find((e) => e.partyId === p.id && e.year === change.year && e.action === "move" );
                    if (target) target.phaseDays = { ...(target.phaseDays ?? {}), [String(ph.id)]: change.day };
                    else next.edits.push({ partyId: p.id, year: change.year, action: "move", phaseDays: { [String(ph.id)]: change.day }, ...stamp });
                } else return fail(400, "Bad scope.");
                what = `${label}: ${ph.label} on day ${change.day} (${change.scope === "year" ? change.year : "default"})`;
                break;
            }
            case "default": {
                if (typeof change.inRotation !== "boolean") return fail(400, "Bad rotation flag.");
                if (change.inRotation && p.calendar === false) return fail(400, `${label} isn't on the annual calendar, so it has no yearly dates. Run it, schedule it or force it on instead.`);
                if (!validMonthDay(change.start) || !validMonthDay(change.end)) return fail(400, "Dates must look like 10-24 (month-day).");
                const d = defaultOf(cur, p);
                next.defaults[String(p.id)] = { inRotation: change.inRotation, start: change.start, end: change.end, phaseDays: d.phaseDays };
                if (change.inRotation) guardParty = p;
                what = `${label} yearly default ${change.start} - ${change.end}${change.inRotation ? "" : " (out of rotation)"}`;
                break;
            }
            default:
                return fail(400, "Unknown change.");
        }
    }

    if (next.edits.length > MAX_EDITS) return fail(400, "Too many saved edits.");

    // Main parties may not overlap: refuse a change that makes a new clash.
    const view = (s: StoredSchedule, allOff = false) => resolveSchedule(cat.parties, s.defaults, s.edits, allOff, now, s.forced ?? null);
    const had = new Set(mainOverlaps(view(cur)).map(({ a, b }) => keyOfPair(a, b)));
    const clash = mainOverlaps(view(next)).find(({ a, b }) => !had.has(keyOfPair(a, b)));
    if (clash) {
        const n = (o: { partyId: number }) => byId.get(o.partyId)!.displayName;
        return fail(422, `${n(clash.a)} (${clash.a.start} to ${clash.a.end}) overlaps ${n(clash.b)} (${clash.b.start} to ${clash.b.end}). Two main parties can't run at the same time.`);
    }

    if (guardParty && !opts.runAnyway) {
        const missing = missingPacks(guardParty, cat);
        if (missing.length) return fail(422, `Not on the live release: upload it on Releases (${missing.join(", ")})`);
    }

    const floor = Number(today.slice(0, 4)) - 1;
    next.edits = next.edits.filter((e) => e.year >= floor);
    next.undo = { before, at: now.toISOString(), by: actor, what };
    save(next);
    log(`${logSafe(actor, 60)}: ${logSafe(what, 120)}${opts.runAnyway && guardParty && missingPacks(guardParty, cat).length ? " (run anyway)" : ""} (rev ${next.rev})`);
    return { ok: true, schedule: next, resolved: view(next, next.allOff) };
}

/** What the panel shows: the stored schedule with its resolution, the live catalog and orphaned party ids. */
export function currentView(now: Date = new Date()): { schedule: StoredSchedule; resolved: Resolved; catalog: LiveCatalog; orphans: number[] } {
    return { schedule: getSchedule(now), ...currentResolved(now) };
}
