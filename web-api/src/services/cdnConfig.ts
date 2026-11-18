// The CDN's switch and version list, stored in the settings table.
// Writers validate first (services/cdnManifest.ts validateCdnConfig).
import { getSetting, setSetting } from "../database.ts";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildCdnFiles, clientVersionEquals, CDN_PLATFORMS, isReleaseId, parseCdnConfig, releaseCoversPlatform, validateCdnConfig, type CdnConfig, type CdnEntry, type CdnPlatform, type ReleaseLoader } from "./cdnManifest.ts";
import { BASE_PREFIX, BASE_VERSION, baseIdFor, catalogVersion, importBase, importRelease, importReleaseZip, loadRelease, readPacks, type ImportOptions, type Release } from "./cdnReleases.ts";

/** Where imported content releases live (services/cdnReleases.ts). */
export const releasesDir = (): string => process.env.CDN_RELEASES_DIR || resolve(import.meta.dir, "../../data/cdn-releases");
export const releaseLoader: ReleaseLoader = (id) => loadRelease(releasesDir(), id);

/** Where the panel leaves uploaded zips for importing (one-time box setup; see docs). */
export const stagingDir = (): string => process.env.CDN_STAGING_DIR || "/var/lib/iceberg-uploads";

/** platforms are row-platform names (lowercase); catalog is set for an Addressables release. */
export interface ReleaseSummary { id: string; kind: "base" | "release"; bundles: number; platforms: string[]; catalog?: string; clientVersion?: string; base?: string; importedAt: string }

function summarize(r: Release, importedAt: string): ReleaseSummary {
    const s: ReleaseSummary = { id: r.id, kind: r.kind ?? "release", bundles: Object.keys(r.files).length, platforms: Object.keys(r.manifests).sort(), importedAt };
    if (r.platforms) {
        s.platforms = Object.keys(r.platforms).map((p) => p.toLowerCase()).sort();
        s.catalog = [...new Set(Object.values(r.platforms).map((p) => p.catalog))].join(", ");
    }
    if (r.clientVersion) s.clientVersion = r.clientVersion;
    if (r.base) s.base = r.base;
    return s;
}

type Answer = { status: number; json: any };
const rowsOfVersion = (cfg: CdnConfig, v: string) => cfg.entries.filter((e) => clientVersionEquals(e.client, v));

/**
 * Imports base content for an Online client version (cdnReleases.importBase)
 * and creates a directory row, marked online, for each added platform that
 * has none. Existing rows are never edited. Refused (409) when the version
 * already has a row that isn't online: an Offline build owns that version.
 */
export function importBaseDir(srcDir: string, clientVersion: string, setBy = "upload", opts: ImportOptions = {}): Answer {
    if (typeof clientVersion !== "string" || !BASE_VERSION.test(clientVersion)) return { status: 400, json: { error: "base version must be 4 numbers without leading zeros (e.g. 1.17.2.1)" } };
    const before = getCdnConfig();
    if (rowsOfVersion(before, clientVersion).some((e) => e.mode !== "online")) return { status: 409, json: { error: `${clientVersion} has Offline/embedded rows; an Online build needs its own version` } };
    let imported: ReturnType<typeof importBase>;
    try {
        mkdirSync(releasesDir(), { recursive: true });
        imported = importBase(srcDir, releasesDir(), clientVersion, opts);
    } catch (e) {
        const msg = (e as Error).message.slice(0, 300);
        return { status: /already has/.test(msg) ? 409 : 400, json: { error: msg } };
    }
    const cfg = getCdnConfig();
    const entries: CdnEntry[] = [...cfg.entries];
    const rowsCreated: string[] = [];
    for (const plat of imported.added) {
        const platform = plat.toLowerCase();
        if (!(CDN_PLATFORMS as readonly string[]).includes(platform)) continue;
        if (entries.some((e) => clientVersionEquals(e.client, clientVersion) && e.platform === platform)) continue;
        const packs = readPacks(releasesDir(), clientVersion, plat);
        if (!packs) continue;
        entries.push({ client: clientVersion, platform: platform as CdnPlatform, contentVersion: packs.contentVersion, mode: "online" });
        rowsCreated.push(platform);
    }
    const json: any = { base: summarize(imported.release, new Date().toISOString()), rowsCreated };
    if (rowsCreated.length) {
        const v = validateCdnConfig({ enabled: cfg.enabled, entries });
        if (v.ok) setCdnConfig({ ...v.config, setBy, setAt: new Date().toISOString() });
        else { json.rowsCreated = []; json.rowError = v.error; }
    }
    return { status: 200, json };
}

/**
 * The base rules every imported release goes through: an Addressables
 * release on a version with base content records that base; one on an
 * Online version without base content is refused and removed; the declared
 * version, when given, must be the catalog's.
 */
function applyBaseRules(rel: Release, clientVersion?: string): Answer {
    const remove = () => rmSync(join(releasesDir(), rel.id), { recursive: true, force: true });
    const version = rel.clientVersion;
    if (clientVersion !== undefined && (!version || !clientVersionEquals(version, clientVersion))) {
        remove();
        return { status: 400, json: { error: `release catalog is for ${version ?? "no version"}, not ${String(clientVersion).slice(0, 40)}` } };
    }
    if (version) {
        const base = loadRelease(releasesDir(), baseIdFor(version));
        if (base?.kind === "base") {
            rel = { ...rel, base: version };
            const json = join(releasesDir(), rel.id, "release.json");
            writeFileSync(`${json}.tmp`, JSON.stringify(rel));
            renameSync(`${json}.tmp`, json);
        } else if (rowsOfVersion(getCdnConfig(), version).some((e) => e.mode === "online")) {
            remove();
            return { status: 409, json: { error: `upload base content for ${version} first` } };
        }
    }
    return { status: 200, json: { release: summarize(rel, new Date().toISOString()) } };
}

/** Imports a release folder (cdnReleases.importRelease) and applies the base rules. */
export function importReleaseDir(srcDir: string, id: string, clientVersion?: string, opts: ImportOptions = {}): Answer {
    if (!isReleaseId(id) || id.startsWith(BASE_PREFIX)) return { status: 400, json: { error: `bad release id (letters, digits, . _ -, up to 40, not starting with ${BASE_PREFIX})` } };
    if (existsSync(join(releasesDir(), id))) return { status: 409, json: { error: `release ${id} already exists` } };
    let rel: Release;
    try {
        mkdirSync(releasesDir(), { recursive: true });
        rel = importRelease(srcDir, releasesDir(), id, opts);
    } catch (e) {
        const msg = (e as Error).message.slice(0, 300);
        return { status: /already exists/.test(msg) ? 409 : 400, json: { error: msg } };
    }
    return applyBaseRules(rel, clientVersion);
}

/**
 * The stored file a public CDN path names: the release's own file, else (for
 * a release built on a base) the base's. Only public files, never the base's
 * private ones. Null for anything else.
 */
export function resolveReleaseFile(id: string, path: string): string | null {
    const rel = loadRelease(releasesDir(), id);
    if (!rel) return null;
    if (Object.prototype.hasOwnProperty.call(rel.files, path)) return join(releasesDir(), id, "files", path);
    if (rel.kind === "base" || !rel.base) return null;
    const base = loadRelease(releasesDir(), baseIdFor(rel.base));
    if (!base || base.kind !== "base" || !Object.prototype.hasOwnProperty.call(base.files, path)) return null;
    return join(releasesDir(), base.id, "files", path);
}

/** Client versions with base content and their Unity platform folders, newest import first. */
export function listBases(): { clientVersion: string; platforms: string[] }[] {
    return listReleases().filter((r) => r.kind === "base").map((r) => {
        const rel = loadRelease(releasesDir(), r.id)!;
        return { clientVersion: rel.clientVersion!, platforms: Object.keys(rel.platforms ?? {}).sort() };
    });
}

export const REQUIRED_KEY = "cdn_required_packs";

function readRequired(): Record<string, string[]> {
    try {
        const v = JSON.parse(getSetting(REQUIRED_KEY) ?? "{}");
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { return {}; }
}

/** The packs an Online client version must download before play (iceberg.json). */
export function getRequiredPacks(clientVersion: string): string[] {
    const v = readRequired()[clientVersion];
    return Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
}

/** Every pack label in a version's base content, over all its platforms. */
export function basePackLabels(clientVersion: string): { label: string; bytes: number }[] {
    const base = loadRelease(releasesDir(), baseIdFor(clientVersion));
    if (!base || base.kind !== "base") return [];
    const out = new Map<string, number>();
    for (const plat of Object.keys(base.platforms ?? {})) {
        for (const p of readPacks(releasesDir(), clientVersion, plat)?.packs ?? []) out.set(p.label, Math.max(out.get(p.label) ?? 0, p.bytes));
    }
    return [...out].map(([label, bytes]) => ({ label, bytes })).sort((a, b) => (a.label < b.label ? -1 : 1));
}

export function setRequiredPacks(clientVersion: unknown, packs: unknown): { ok: true } | { ok: false; error: string } {
    if (typeof clientVersion !== "string" || !BASE_VERSION.test(clientVersion)) return { ok: false, error: "bad client version" };
    if (!Array.isArray(packs) || packs.length > 200 || packs.some((p) => typeof p !== "string")) return { ok: false, error: "packs must be a list of labels" };
    const known = new Set(basePackLabels(clientVersion).map((p) => p.label));
    if (known.size === 0 && packs.length) return { ok: false, error: `${clientVersion} has no base content` };
    const unknown = packs.find((p) => !known.has(p));
    if (unknown !== undefined) return { ok: false, error: `${JSON.stringify(String(unknown).slice(0, 50))} isn't a pack in ${clientVersion}'s base content` };
    const all = readRequired();
    const list = [...new Set(packs as string[])].sort();
    if (list.length) all[clientVersion] = list; else delete all[clientVersion];
    setSetting(REQUIRED_KEY, JSON.stringify(all));
    return { ok: true };
}

/** iceberg.json's list for a release or base id; null for an unknown id. */
export function requiredFor(id: string): string[] | null {
    const rel = loadRelease(releasesDir(), id);
    if (!rel) return null;
    const version = rel.kind === "base" ? rel.clientVersion : rel.base;
    return version ? getRequiredPacks(version) : [];
}

/** The panel's row editor can neither add nor drop the online flag: it is copied from the stored row. */
export function mergeModes(next: CdnConfig, current: CdnConfig): CdnConfig {
    return {
        ...next,
        entries: next.entries.map(({ mode: _ignored, ...e }) => {
            const was = current.entries.find((c) => c.platform === e.platform && clientVersionEquals(c.client, e.client));
            return was?.mode === "online" ? { ...e, mode: "online" as const } : e;
        }),
    };
}

/** Imported releases, newest first. */
export function listReleases(): ReleaseSummary[] {
    const dir = releasesDir();
    let names: string[];
    try { names = readdirSync(dir); } catch { return []; }
    const out: ReleaseSummary[] = [];
    for (const name of names) {
        if (name.startsWith(".")) continue;
        const r = loadRelease(dir, name);
        if (!r) continue;
        out.push(summarize(r, statSync(join(dir, name, "release.json")).mtime.toISOString()));
    }
    return out.sort((a, b) => (a.importedAt < b.importedAt ? 1 : a.importedAt > b.importedAt ? -1 : a.id < b.id ? -1 : 1));
}

const STAGED_NAME = /^[0-9a-f]{32}\.zip$/;

/**
 * Imports a zip the panel left in the staging folder as a release. The staged
 * file is deleted afterwards, whatever the outcome, once it has been found;
 * a bad name or id is refused before touching it so the owner can retry.
 */
export function importStagedRelease(staged: unknown, id: unknown): { status: number; json: unknown } {
    if (typeof staged !== "string" || !STAGED_NAME.test(staged)) return { status: 400, json: { error: "bad staged file name" } };
    if (!isReleaseId(id)) return { status: 400, json: { error: "bad release id (letters, digits, . _ -, up to 40)" } };
    const path = join(stagingDir(), staged);
    let st;
    try { st = lstatSync(path); } catch { return { status: 404, json: { error: "staged file not found" } }; }
    try {
        if (!st.isFile()) return { status: 400, json: { error: "staged file isn't a regular file" } };
        mkdirSync(releasesDir(), { recursive: true });
        return applyBaseRules(importReleaseZip(path, releasesDir(), id));
    } catch (e) {
        const msg = (e as Error).message.slice(0, 300);
        return { status: /already exists/.test(msg) ? 409 : 400, json: { error: msg } };
    } finally {
        rmSync(path, { force: true });
    }
}

/** validateCdnConfig, plus: every release a row names must be imported and cover the row's platform. */
export function validateCdnConfigWithReleases(v: unknown): ReturnType<typeof validateCdnConfig> {
    const r = validateCdnConfig(v);
    if (!r.ok) return r;
    for (let i = 0; i < r.config.entries.length; i++) {
        const e = r.config.entries[i]!;
        if (!e.release) continue;
        const rel = releaseLoader(e.release);
        if (!rel) return { ok: false, error: `entry ${i + 1}: release ${JSON.stringify(e.release)} not found` };
        if (rel.kind === "base") return { ok: false, error: `entry ${i + 1}: ${JSON.stringify(e.release)} is base content, not a release (a row with no release uses its base)` };
        const cat = rel.platforms && Object.values(rel.platforms)[0]?.catalog;
        if (cat && !clientVersionEquals(catalogVersion(cat), e.client)) return { ok: false, error: `entry ${i + 1}: release ${JSON.stringify(e.release)} is for client ${catalogVersion(cat)}, not ${e.client}` };
        if (!releaseCoversPlatform(rel, e.platform)) return { ok: false, error: `entry ${i + 1}: release ${JSON.stringify(e.release)} has no content for ${e.platform}` };
    }
    return r;
}

export const CDN_KEY = "cdn_config";
export const HISTORY_KEY = "cdn_directory_history";
const MAX_HISTORY = 20;

/** Missing or invalid means off. */
export function getCdnConfig(): CdnConfig {
    return parseCdnConfig(getSetting(CDN_KEY));
}

interface Published { h2: string; directory: string }

function readHistory(): Published[] {
    try {
        const v = JSON.parse(getSetting(HISTORY_KEY) ?? "[]");
        return Array.isArray(v) ? v.filter((p) => p && typeof p.h2 === "string" && typeof p.directory === "string") : [];
    } catch { return []; }
}

/**
 * Saves the config and remembers its directory body. A client that read the
 * manifest just before a change still asks for the directory it named, and
 * the client caches whatever it gets, so that request must not 404.
 */
export function setCdnConfig(cfg: CdnConfig): void {
    setSetting(CDN_KEY, JSON.stringify(cfg));
    if (cfg.entries.length === 0) return;
    const { h2, directory } = buildCdnFiles(cfg, "", releaseLoader);
    const history = [{ h2, directory }, ...readHistory().filter((p) => p.h2 !== h2)].slice(0, MAX_HISTORY);
    setSetting(HISTORY_KEY, JSON.stringify(history));
}

/** A directory body published earlier, by its hash; null if unknown. */
export function getPublishedDirectory(h2: string): string | null {
    return readHistory().find((p) => p.h2 === h2)?.directory ?? null;
}

// ---- Panel actions on releases (admin listener, routes-cdn.ts) ----

export const LIVE_SINCE_KEY = "cdn_live_since";

function readLiveSince(): Record<string, string> {
    try {
        const v = JSON.parse(getSetting(LIVE_SINCE_KEY) ?? "{}");
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { return {}; }
}

export interface VersionView {
    clientVersion: string;
    online: boolean;
    platforms: { platform: string; row: boolean; base: boolean; release?: string; liveSince?: string }[];
    releases: { id: string; platforms: string[]; live: boolean; liveSince?: string; importedAt: string }[];
    packs: { label: string; bytes: number }[];
    required: string[];
    /** Base content exists and nothing uses it (no online rows, no release built on it): an owner may delete it. */
    baseDeletable: boolean;
}

const versionParts = (v: string) => v.split(".").map(Number);
function newerFirst(a: string, b: string): number {
    if (a === "legacy" || b === "legacy") return a === b ? 0 : a === "legacy" ? 1 : -1;
    const x = versionParts(a), y = versionParts(b);
    for (let i = 0; i < 4; i++) if ((x[i] ?? -1) !== (y[i] ?? -1)) return (y[i] ?? -1) - (x[i] ?? -1);
    return 0;
}

/** Everything the panel CDN page shows, grouped by client version (newest first). */
export function cdnOverview(): { config: CdnConfig; versions: VersionView[] } {
    const config = getCdnConfig();
    const live = readLiveSince();
    const releases = listReleases();
    const versions: string[] = [];
    const add = (v: string) => { if (!versions.some((x) => x === v || (x !== "legacy" && v !== "legacy" && clientVersionEquals(x, v)))) versions.push(v); };
    for (const e of config.entries) add(e.client);
    for (const r of releases) add(r.clientVersion ?? "legacy");
    versions.sort(newerFirst);
    const named = new Set(config.entries.map((e) => e.release).filter(Boolean));
    const out = versions.map((v): VersionView => {
        const rows = v === "legacy" ? [] : rowsOfVersion(config, v);
        const base = v === "legacy" ? null : loadRelease(releasesDir(), baseIdFor(v));
        const basePlatforms = base?.kind === "base" ? Object.keys(base.platforms ?? {}).map((p) => p.toLowerCase()) : [];
        const platformNames = [...new Set([...rows.map((e) => e.platform as string), ...basePlatforms])].sort();
        return {
            clientVersion: v,
            online: rows.some((e) => e.mode === "online") || basePlatforms.length > 0,
            platforms: platformNames.map((platform) => {
                const row = rows.find((e) => e.platform === platform);
                const p: VersionView["platforms"][number] = { platform, row: !!row, base: basePlatforms.includes(platform) };
                if (row?.release) { p.release = row.release; if (live[row.release]) p.liveSince = live[row.release]; }
                return p;
            }),
            releases: releases.filter((r) => r.kind === "release" && (v === "legacy" ? !r.clientVersion : !!r.clientVersion && clientVersionEquals(r.clientVersion, v)))
                .map((r) => ({ id: r.id, platforms: r.platforms, live: named.has(r.id), ...(named.has(r.id) && live[r.id] ? { liveSince: live[r.id] } : {}), importedAt: r.importedAt })),
            packs: v === "legacy" ? [] : basePackLabels(v),
            required: v === "legacy" ? [] : getRequiredPacks(v),
            baseDeletable: basePlatforms.length > 0 && !rows.some((e) => e.mode === "online") && !releases.some((r) => !!r.base && clientVersionEquals(r.base, v)),
        };
    });
    return { config, versions: out };
}

const stale = (cfg: CdnConfig, expectSetAt: unknown) => (expectSetAt ?? null) !== (cfg.setAt ?? null);
const STALE: Answer = { status: 409, json: { error: "stale" } };

function saveRows(cfg: CdnConfig, entries: CdnEntry[], actor: string): Answer {
    const v = validateCdnConfigWithReleases({ enabled: cfg.enabled, entries });
    if (!v.ok) return { status: 400, json: { error: v.error } };
    const config: CdnConfig = { ...v.config, setBy: actor, setAt: new Date().toISOString() };
    setCdnConfig(config);
    return { status: 200, json: { config } };
}

/** Puts a ready release on every row of its client version whose platform it covers. */
export function goLive(id: unknown, expectSetAt: unknown, actor: string): Answer {
    const cfg = getCdnConfig();
    if (stale(cfg, expectSetAt)) return STALE;
    const rel = isReleaseId(id) ? loadRelease(releasesDir(), id) : null;
    if (!rel) return { status: 400, json: { error: "unknown release" } };
    if (rel.kind === "base") return { status: 400, json: { error: "base content is used by rows with no release; it can't go live" } };
    if (!rel.clientVersion) return { status: 400, json: { error: "an older (manifest bundle) release is set per row in the row editor" } };
    let n = 0;
    const entries = cfg.entries.map((e) => {
        if (!clientVersionEquals(e.client, rel.clientVersion!) || !releaseCoversPlatform(rel, e.platform)) return e;
        n++;
        return { ...e, release: rel.id };
    });
    if (n === 0) return { status: 400, json: { error: `no rows for ${rel.clientVersion} on the release's platforms` } };
    // An online row needs fall-through to the base for every file the release doesn't carry.
    if (rel.base !== rel.clientVersion && cfg.entries.some((e) => e.mode === "online" && clientVersionEquals(e.client, rel.clientVersion!) && releaseCoversPlatform(rel, e.platform))) {
        return { status: 400, json: { error: `${rel.id} was imported before ${rel.clientVersion} had base content, so it doesn't fall back to it; build and upload it again` } };
    }
    const r = saveRows(cfg, entries, actor);
    if (r.status === 200) setSetting(LIVE_SINCE_KEY, JSON.stringify({ ...readLiveSince(), [rel.id]: r.json.config.setAt }));
    return r.status === 200 ? { status: 200, json: { ...r.json, rows: n } } : r;
}

/** Takes every release off the rows of a client version: Online rows go back to base, Offline ones to embedded. */
export function withdraw(clientVersion: unknown, expectSetAt: unknown, actor: string): Answer {
    const cfg = getCdnConfig();
    if (stale(cfg, expectSetAt)) return STALE;
    if (typeof clientVersion !== "string") return { status: 400, json: { error: "clientVersion required" } };
    const removed = new Set<string>();
    const entries = cfg.entries.map((e) => {
        if (!e.release || !clientVersionEquals(e.client, clientVersion)) return e;
        removed.add(e.release);
        const { release: _gone, ...rest } = e;
        return rest;
    });
    if (removed.size === 0) return { status: 400, json: { error: `nothing is live on ${clientVersion.slice(0, 20)}` } };
    const r = saveRows(cfg, entries, actor);
    if (r.status === 200) {
        const stillNamed = new Set(entries.map((e) => e.release).filter(Boolean));
        const live = readLiveSince();
        for (const id of removed) if (!stillNamed.has(id)) delete live[id];
        setSetting(LIVE_SINCE_KEY, JSON.stringify(live));
    }
    return r;
}

/**
 * Deletes a release no row uses, or a base nothing uses (no online row of
 * its version, no release built on it). Renamed aside first, so a crash
 * mid-delete can't leave a half release that still loads.
 */
export function deleteRelease(id: unknown): Answer {
    if (!isReleaseId(id)) return { status: 400, json: { error: "bad release id" } };
    const rel = loadRelease(releasesDir(), id);
    if (!rel) return { status: 404, json: { error: "no such release" } };
    const cfg = getCdnConfig();
    if (cfg.entries.some((e) => e.release === id)) return { status: 409, json: { error: `${id} is live; withdraw it first` } };
    if (rel.kind === "base") {
        const v = rel.clientVersion!;
        if (rowsOfVersion(cfg, v).some((e) => e.mode === "online")) return { status: 409, json: { error: `${v} has online rows that use this base` } };
        if (listReleases().some((r) => r.base === v)) return { status: 409, json: { error: `releases are built on this base; delete them first` } };
    }
    const aside = join(releasesDir(), `.deleted-${id}-${process.pid}`);
    renameSync(join(releasesDir(), id), aside);
    rmSync(aside, { recursive: true, force: true });
    const live = readLiveSince();
    if (live[id]) { delete live[id]; setSetting(LIVE_SINCE_KEY, JSON.stringify(live)); }
    return { status: 200, json: { deleted: id } };
}
