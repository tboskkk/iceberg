// The party catalog: which parties exist, their phases and the content packs
// each needs. Comes from parties.json in the live release (written by the
// Unity Ship step), else from the old party-calendar.json.
import { logSafe } from "../utils/logSafe.ts";
import { calendar, validMonthDay, type CalendarEntry } from "./parties.ts";
import type { CatalogParty } from "./partySchedule.ts";
// The CPI CDN lives in cdn-server, an independent process: this module
// reads its release files and config row through services/cdnReader.ts
// (environment-configured paths, read-only). No writes from here.
import { clientVersionEquals, PACK_LABEL, baseIdFor, loadRelease, readCdnConfig, readPacksOf, readPartiesOf, releasesDir } from "./cdnReader.ts";

const getCdnConfig = readCdnConfig;

const NAME = /^[a-z0-9]+$/;
const log = (m: string) => console.log(`[${new Date().toISOString()}] [PARTY] ${m}`);

/** Validates a parties.json list. Drops each bad entry whole and logs why; never throws. */
export function parseCatalog(raw: unknown, packLabels: Set<string>, logLine: (m: string) => void): CatalogParty[] {
    if (!Array.isArray(raw)) { logLine("party catalog is not a list, using an empty catalog"); return []; }
    const out: CatalogParty[] = [];
    const ids = new Set<number>();
    const names = new Set<string>();
    for (const item of raw as any[]) {
        const label = logSafe(item && typeof item === "object" ? `${item.id}|${item.name}` : item, 60);
        const reason = problem(item, packLabels, ids, names);
        if (reason) { logLine(`dropped catalog entry ${label}: ${reason}`); continue; }
        ids.add(item.id);
        names.add(item.name);
        const phases = item.phases.map((p: any) => { ids.add(p.id); names.add(p.name); return { id: p.id, name: p.name, label: p.label, defaultDay: p.defaultDay }; });
        out.push({
            id: item.id, name: item.name, displayName: item.displayName, kind: item.kind, phases, packs: [...item.packs],
            defaultStart: item.defaultStart, defaultEnd: item.defaultEnd, inRotation: item.inRotation !== false,
            ...(typeof item.calendar === "boolean" ? { calendar: item.calendar } : {}),
        });
    }
    return out;
}

function problem(item: any, packLabels: Set<string>, ids: Set<number>, names: Set<string>): string {
    if (!item || typeof item !== "object") return "not an object";
    // Date asset ids start at 0 (Holiday is date_0_holidayevent).
    const posInt = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
    if (!posInt(item.id)) return "bad id";
    if (typeof item.name !== "string" || !NAME.test(item.name)) return "bad name";
    if (typeof item.displayName !== "string" || !item.displayName.trim() || item.displayName.length > 60) return "bad display name";
    if (item.kind !== "main" && item.kind !== "side") return "bad kind";
    if (!validMonthDay(item.defaultStart)) return "bad start date";
    if (!validMonthDay(item.defaultEnd)) return "bad end date";
    if (item.inRotation !== undefined && typeof item.inRotation !== "boolean") return "bad inRotation flag";
    if (item.calendar !== undefined && typeof item.calendar !== "boolean") return "bad calendar flag";
    if (!Array.isArray(item.packs) || item.packs.length > 50) return "bad packs list";
    for (const p of item.packs) {
        if (typeof p !== "string" || !PACK_LABEL.test(p)) return "bad pack label";
        if (!packLabels.has(p)) return `unknown pack ${logSafe(p, 50)}`;
    }
    if (!Array.isArray(item.phases) || item.phases.length > 50) return "bad phases list";
    if (ids.has(item.id)) return "duplicate id";
    if (names.has(item.name)) return "duplicate name";
    const seenIds = new Set<number>([item.id]);
    const seenNames = new Set<string>([item.name]);
    for (const p of item.phases) {
        if (!p || typeof p !== "object") return "phase is not an object";
        if (!posInt(p.id)) return "bad phase id";
        if (typeof p.name !== "string" || !NAME.test(p.name)) return "bad phase name";
        if (typeof p.label !== "string" || !p.label.trim() || p.label.length > 60) return "bad phase label";
        if (!Number.isInteger(p.defaultDay) || p.defaultDay < 1 || p.defaultDay > 366) return "bad phase defaultDay";
        if (ids.has(p.id) || seenIds.has(p.id)) return `phase id ${p.id} is already used`;
        if (names.has(p.name) || seenNames.has(p.name)) return `phase name ${p.name} is already used`;
        seenIds.add(p.id);
        seenNames.add(p.name);
    }
    return "";
}

export interface LiveCatalog {
    source: "release" | "calendar";
    clientVersion: string | null;
    parties: CatalogParty[];
    /** pack label -> row platform (lowercase) -> present on the live release. */
    packStatus: Record<string, Record<string, boolean>>;
    /** party name -> older live client versions whose own catalog lacks it. */
    olderVersionsMissing: Record<string, string[]>;
}

/** The old calendar as a catalog: no phases, no packs. */
export function catalogFromCalendar(cal: CalendarEntry[]): CatalogParty[] {
    return cal.map((e) => ({
        id: e.id, name: e.name, displayName: e.name, kind: e.kind, phases: [], packs: [],
        defaultStart: e.start, defaultEnd: e.end, inRotation: e.calendar, calendar: e.calendar,
    }));
}

interface VersionCatalog { rawParties: unknown[]; labels: Set<string>; present: Record<string, Set<string>> }

/** What a client version's online rows say: the update's files override the base's, per platform. */
function versionCatalog(version: string): VersionCatalog | null {
    const cfg = getCdnConfig();
    const rows = cfg.entries.filter((e) => e.mode === "online" && clientVersionEquals(e.client, version))
        .sort((a, b) => Number(!!b.release) - Number(!!a.release)); // updates first: their files override the base
    const baseId = baseIdFor(version);
    const base = loadRelease(releasesDir(), baseId);
    let rawParties: unknown[] | null = null;
    const labels = new Set<string>();
    const present: Record<string, Set<string>> = {};
    for (const row of rows) {
        const folders = [row.release, base?.kind === "base" ? baseId : undefined].filter((x): x is string => !!x);
        const folderOf = (id: string) => Object.keys(loadRelease(releasesDir(), id)?.platforms ?? {}).find((f) => f.toLowerCase() === row.platform);
        let effective: Set<string> | null = null;
        for (const id of folders) {
            const f = folderOf(id);
            if (!f) continue;
            const packs = readPacksOf(releasesDir(), id, f);
            if (packs) {
                for (const p of packs.packs) labels.add(p.label);
                effective ??= new Set(packs.packs.map((p) => p.label));
            }
            rawParties ??= readPartiesOf(releasesDir(), id, f)?.parties ?? null;
        }
        present[row.platform] = effective ?? new Set();
    }
    return rawParties ? { rawParties, labels, present } : null;
}

function newerFirst(a: string, b: string): number {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < 4; i++) if ((x[i] ?? -1) !== (y[i] ?? -1)) return (y[i] ?? -1) - (x[i] ?? -1);
    return 0;
}

export function liveCatalog(): LiveCatalog {
    const fallback = (): LiveCatalog => ({ source: "calendar", clientVersion: null, parties: catalogFromCalendar(calendar()), packStatus: {}, olderVersionsMissing: {} });
    const versions = [...new Set(getCdnConfig().entries.filter((e) => e.mode === "online").map((e) => e.client))].sort(newerFirst);
    const newest = versions[0];
    if (!newest) return fallback();
    const vc = versionCatalog(newest);
    if (!vc) return fallback();
    const parties = parseCatalog(vc.rawParties, vc.labels, log);
    const cal = calendar();
    for (const p of parties) p.calendar ??= (cal.find((e) => e.name === p.name) ?? cal.find((e) => e.id === p.id))?.calendar ?? true;
    const packStatus: LiveCatalog["packStatus"] = {};
    for (const label of new Set(parties.flatMap((p) => p.packs)))
        packStatus[label] = Object.fromEntries(Object.entries(vc.present).map(([plat, set]) => [plat, set.has(label)]));
    const olderVersionsMissing: LiveCatalog["olderVersionsMissing"] = {};
    for (const v of versions.slice(1)) {
        const old = versionCatalog(v);
        if (!old) continue;
        const have = new Set(parseCatalog(old.rawParties, old.labels, () => {}).map((p) => p.name));
        for (const p of parties) if (!have.has(p.name)) (olderVersionsMissing[p.name] ??= []).push(v);
    }
    return { source: "release", clientVersion: newest, parties, packStatus, olderVersionsMissing };
}
