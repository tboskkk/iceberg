// Party schedule resolver: yearly defaults + this-year edits -> exact UTC windows.
// Pure: no I/O, no clock. All dates are UTC midnights; start inclusive, end exclusive.

export interface CatalogPhase { id: number; name: string; label: string; defaultDay: number }
export interface CatalogParty { id: number; name: string; displayName: string; kind: "main" | "side"; phases: CatalogPhase[]; packs: string[]; defaultStart: string; defaultEnd: string; inRotation?: boolean; calendar?: boolean }
export interface PartyDefault { inRotation: boolean; start: string; end: string; phaseDays: Record<string, number> }
export type PartyDefaults = Record<string, PartyDefault>;
/** A "move" edit without start/end only changes phaseDays (dates stay the default). */
export interface PartyEdit { partyId: number; year: number; action: "move" | "skip" | "run"; start?: string; end?: string; phaseDays?: Record<string, number>; setBy: string; setAt: string }
export interface Occurrence { phaseDays?: Record<string, number>; partyId: number; year: number; start: string; end: string; source: "default" | "moved" | "run" | "forced"; skipped: boolean; kind: "main" | "side" }
/** A party held on from `start` until it is turned off. */
export interface Forced { partyId: number; start: string; setBy: string; setAt: string }
export const FORCED_END = "4066-01-01";
export interface Window { dateId: number; name: string; partyId: number; kind: "party" | "phase"; start: string; end: string }
export interface Resolved { occurrences: Occurrence[]; windows: Window[]; warnings: string[] }

const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (iso: string) => Date.parse(`${iso}T00:00:00.000Z`);
const winIso = (ms: number) => new Date(ms).toISOString();
const pad = (n: number) => String(n).padStart(2, "0");

/** Default occurrence of a MM-DD range that starts in `year` (end wraps into year+1 when it is before the start). */
export function defaultRange(start: string, end: string, year: number): { start: string; end: string } {
    const endYear = end < start ? year + 1 : year;
    return { start: `${year}-${start}`, end: `${endYear}-${end}` };
}

export function resolveSchedule(catalog: CatalogParty[], defaults: PartyDefaults, edits: PartyEdit[], allOff: boolean, now: Date, forced: Forced | null = null): Resolved {
    const horizonStart = now.getTime() - DAY;
    const horizonEnd = now.getTime() + 366 * DAY;
    const overlapsHorizon = (s: string, e: string) => dayMs(e) > horizonStart && dayMs(s) < horizonEnd;
    const warnings: string[] = [];
    const byId = new Map(catalog.map((p) => [p.id, p]));
    const occurrences: (Occurrence & { phaseDays: Record<string, number> })[] = [];

    for (const p of catalog) {
        const def: PartyDefault = defaults[String(p.id)] ?? {
            inRotation: p.inRotation !== false,
            start: p.defaultStart,
            end: p.defaultEnd,
            phaseDays: {},
        };
        const mine = edits.filter((e) => e.partyId === p.id);
        const yearly = def.inRotation && p.calendar !== false;
        const years = new Set<number>();
        const ny = now.getUTCFullYear();
        if (yearly) for (let y = ny - 1; y <= ny + 1; y++) years.add(y);
        for (const e of mine) years.add(e.year);
        for (const year of [...years].sort()) {
            const e = mine.filter((x) => x.year === year);
            const run = e.findLast((x) => x.action === "run");
            const move = e.findLast((x) => x.action === "move");
            const skip = e.some((x) => x.action === "skip");
            let range: { start: string; end: string } | null = null;
            let source: Occurrence["source"] = "default";
            if (yearly) range = defaultRange(def.start, def.end, year);
            if (move?.start && move.end) { range = { start: move.start, end: move.end }; source = "moved"; }
            if (run?.start && run.end) { range = { start: run.start, end: run.end }; source = "run"; }
            if (!range) continue;
            if (dayMs(range.end) <= dayMs(range.start)) {
                if (source !== "default") warnings.push(`${p.displayName}: end is not after start, ignored`);
                continue;
            }
            if (!overlapsHorizon(range.start, range.end)) continue;
            const phaseDays = { ...def.phaseDays, ...(move?.phaseDays ?? {}), ...(run?.phaseDays ?? {}) };
            occurrences.push({ partyId: p.id, year, start: range.start, end: range.end, source, skipped: skip && source !== "run", kind: p.kind, phaseDays });
        }
    }

    const kept: Occurrence[] = [];
    const dropped = new Set<Occurrence>();
    const fp = forced ? byId.get(forced.partyId) : undefined;
    if (forced && fp) {
        const fo = { partyId: fp.id, year: Number(forced.start.slice(0, 4)), start: forced.start, end: FORCED_END, source: "forced" as const, skipped: false, kind: fp.kind,
            phaseDays: { ...(defaults[String(fp.id)]?.phaseDays ?? {}) } };
        for (const o of occurrences) {
            if (dayMs(o.end) <= dayMs(forced.start) || o.skipped) continue;
            if (o.partyId === fp.id || (fp.kind === "main" && o.kind === "main")) dropped.add(o);
        }
        const held = [...new Set([...dropped].filter((o) => o.partyId !== fp.id).map((o) => byId.get(o.partyId)!.displayName))];
        if (held.length) warnings.push(`${fp.displayName} is forced on, so ${held.join(", ")} won't run until it is turned off`);
        occurrences.push(fo);
        if (fp.kind === "main") kept.push(fo);
    }

    occurrences.sort((a, b) => a.start.localeCompare(b.start) || a.partyId - b.partyId);

    // Main parties may not overlap: the earlier-starting one is kept.
    for (const o of occurrences) {
        if (dropped.has(o) || o.source === "forced") continue;
        if (o.skipped || o.kind !== "main") continue;
        const clash = kept.find((k) => dayMs(k.start) < dayMs(o.end) && dayMs(o.start) < dayMs(k.end));
        if (clash) {
            dropped.add(o);
            warnings.push(`${byId.get(o.partyId)!.displayName} (${o.start} to ${o.end}) overlaps ${byId.get(clash.partyId)!.displayName} (${clash.start} to ${clash.end}); only ${byId.get(clash.partyId)!.displayName} runs`);
        } else kept.push(o);
    }

    const windows: Window[] = [];
    if (!allOff) {
        for (const o of occurrences) {
            if (o.skipped || dropped.has(o)) continue;
            const p = byId.get(o.partyId)!;
            const s = dayMs(o.start), e = dayMs(o.end);
            windows.push({ dateId: p.id, name: p.name, partyId: p.id, kind: "party", start: winIso(s), end: winIso(e) });
            for (const ph of p.phases) {
                const day = o.phaseDays[String(ph.id)] ?? ph.defaultDay;
                const ps = s + (day - 1) * DAY;
                if (!Number.isInteger(day) || day < 1 || ps >= e) {
                    warnings.push(`${p.displayName}: phase ${ph.id} (${ph.label}) starts on day ${day}, which is not before the party ends (${isoDay(e)}); it will not run this time`);
                    continue;
                }
                windows.push({ dateId: ph.id, name: ph.name, partyId: p.id, kind: "phase", start: winIso(ps), end: winIso(e) });
            }
        }
    }
    return {
        occurrences,
        windows,
        warnings,
    };
}

export function activeWindows(r: Resolved, now: Date): Window[] {
    const t = now.getTime();
    return r.windows.filter((w) => Date.parse(w.start) <= t && t < Date.parse(w.end));
}

/** Pairs of non-skipped main occurrences that overlap (stored data the resolver had to resolve). */
export function mainOverlaps(r: Resolved): { a: Occurrence; b: Occurrence }[] {
    const mains = r.occurrences.filter((o) => !o.skipped && o.kind === "main" && o.source !== "forced");
    const out: { a: Occurrence; b: Occurrence }[] = [];
    for (let i = 0; i < mains.length; i++)
        for (let j = i + 1; j < mains.length; j++) {
            const a = mains[i]!, b = mains[j]!;
            if (dayMs(a.start) < dayMs(b.end) && dayMs(b.start) < dayMs(a.end)) out.push({ a, b });
        }
    return out;
}
