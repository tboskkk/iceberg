// Read-only access to the CDN server's release store, for the party
// schedule (services/partyCatalog.ts). web-api and cdn-server are
// independent processes with no shared code and no database of web-api's
// own here: this module only reads files the CDN server wrote (imported
// releases and the cdn_config row in its database). The database path is
// fixed in config.ts (config.cdn.dbPath); releases come from
// $CDN_RELEASES_DIR, defaulting to the CDN server's usual location next to
// this checkout. It never writes.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import config from "../config.ts";

export const releasesDir = (): string => process.env.CDN_RELEASES_DIR || resolve(import.meta.dir, "../../../cdn-server/data/cdn-releases");

export const PACK_LABEL = /^pack:[a-z0-9][a-z0-9-]{0,39}$/;
export const baseIdFor = (version: string): string => `client-${version}`;
const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const CONTENT_VERSION = /^[0-9a-f]{40}$/;

// --- the stored CDN config (cdn-server's cdn_config settings row) ---

export interface CdnEntryLike { client: string; platform: string; contentVersion: string; release?: string; mode?: "online" }

/** System.Version.Equals semantics: 1.15 ≠ 1.15.0, 1.015.0 = 1.15.0. */
export function clientVersionEquals(a: string, b: string): boolean {
    const parse = (s: string): number[] | null => {
        const parts = s.replace(/v/g, "").split(".");
        return parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^\d+$/.test(p)) ? parts.map(Number) : null;
    };
    const x = parse(a), y = parse(b);
    if (!x || !y) return false;
    for (let i = 0; i < 4; i++) if ((x[i] ?? -1) !== (y[i] ?? -1)) return false;
    return true;
}

let cdnDb: Database | null = null;

/** The CDN config row, or an empty/off config when unreachable or malformed. Never throws. */
export function readCdnConfig(): { enabled: boolean; entries: CdnEntryLike[] } {
    const off = { enabled: false, entries: [] as CdnEntryLike[] };
    try {
        // Declared in config.ts (config.cdn.dbPath), like every other setting.
        const path = config.cdn.dbPath;
        if (!existsSync(path)) return off;
        cdnDb ??= new Database(path, { readonly: true });
        const row = cdnDb.query("SELECT value FROM settings WHERE key = 'cdn_config'").get() as { value: string } | null;
        if (!row) return off;
        const v = JSON.parse(row.value);
        if (!v || typeof v !== "object" || typeof v.enabled !== "boolean" || !Array.isArray(v.entries)) return off;
        const entries: CdnEntryLike[] = [];
        for (const e of v.entries) {
            if (!e || typeof e !== "object" || typeof e.client !== "string" || typeof e.platform !== "string" || typeof e.contentVersion !== "string") continue;
            const entry: CdnEntryLike = { client: e.client, platform: e.platform, contentVersion: e.contentVersion };
            if (typeof e.release === "string") entry.release = e.release;
            if (e.mode === "online") entry.mode = "online";
            entries.push(entry);
        }
        return { enabled: v.enabled, entries };
    } catch { return off; }
}

// --- imported releases on disk ($CDN_RELEASES_DIR/<id>/release.json + files/) ---

export interface ReleaseLike {
    id: string;
    kind?: "base" | "release";
    clientVersion?: string;
    base?: string;
    files: Record<string, unknown>;
    manifests: Record<string, unknown>;
    platforms?: Record<string, { catalog: string; hash: string }>;
    privateFiles?: Record<string, { sha256: string; size: number }>;
}

/** The imported release, or null for an unknown or unsafe id or an unreadable release.json. */
export function loadRelease(dir: string, id: string): ReleaseLike | null {
    if (!RELEASE_ID.test(id)) return null;
    try {
        const r = JSON.parse(readFileSync(join(dir, id, "release.json"), "utf8"));
        return r && r.id === id && r.files && r.manifests ? (r as ReleaseLike) : null;
    } catch { return null; }
}

export interface PacksFile { contentVersion: string; packs: { label: string; bytes: number }[] }

/** A release's private packs.json for one platform folder, or null. Mirrors the writer's validation. */
export function readPacksOf(dir: string, id: string, platform: string): PacksFile | null {
    const path = `${platform}/packs.json`;
    const r = loadRelease(dir, id);
    if (!r?.privateFiles || !Object.prototype.hasOwnProperty.call(r.privateFiles, path)) return null;
    try {
        const bytes = readFileSync(join(dir, id, "files", path));
        if (bytes.length > 1024 * 1024) return null;
        const v = JSON.parse(bytes.toString("utf8"));
        if (!v || typeof v !== "object" || typeof v.contentVersion !== "string" || !CONTENT_VERSION.test(v.contentVersion) || !Array.isArray(v.packs)) return null;
        const packs: PacksFile["packs"] = [];
        for (const p of v.packs) {
            if (!p || typeof p.label !== "string" || !PACK_LABEL.test(p.label) || !Number.isSafeInteger(p.bytes) || p.bytes < 0) return null;
            packs.push({ label: p.label, bytes: p.bytes });
        }
        return { contentVersion: v.contentVersion, packs };
    } catch { return null; }
}

/** A release's private parties.json for one platform folder, or null. */
export function readPartiesOf(dir: string, id: string, platform: string): { parties: unknown[] } | null {
    const path = `${platform}/parties.json`;
    const r = loadRelease(dir, id);
    if (!r?.privateFiles || !Object.prototype.hasOwnProperty.call(r.privateFiles, path)) return null;
    try {
        const bytes = readFileSync(join(dir, id, "files", path));
        if (bytes.length > 256 * 1024) return null;
        const v = JSON.parse(bytes.toString("utf8"));
        if (!v || typeof v !== "object" || v.version !== 1 || typeof v.contentVersion !== "string" || !CONTENT_VERSION.test(v.contentVersion) || !Array.isArray(v.parties) || v.parties.length > 500) return null;
        return { parties: v.parties };
    } catch { return null; }
}
