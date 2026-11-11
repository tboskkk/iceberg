/**
 * The island client's CDN boot files, built from an admin-set list of
 * client builds (docs: the client reads CPipeManifestService and
 * InitializeManifestDefinitionCommand):
 *
 * - mapping  /__mapping_cpremix_prod.json: {"default":{"n":<manifest path>,"v":<int>}}
 * - manifest /manifests/cpipe.<H1>.json: cdnRoot plus one path,
 *   ClientManifestDirectory.json, with its CRC and version (H2)
 * - directory /cdn.disney.io/<H2>/ClientManifestDirectory.json: one
 *   ContentManifestDirectoryEntry per build, all "embedded"
 *
 * Names are hashes of the exact bodies, so a changed list is a new file
 * name and the client's on-disk caches (keyed by those names) can't keep a
 * stale copy. Nothing here touches the database.
 */
import { createHash } from "node:crypto";

export const CDN_PLATFORMS = ["standalonewindows64", "standaloneosx", "standalonelinux64", "android", "ios", "webgl"] as const;
export type CdnPlatform = (typeof CDN_PLATFORMS)[number];
export const MAX_CDN_ENTRIES = 200;

export interface CdnEntry { client: string; platform: CdnPlatform; contentVersion: string }
export interface CdnConfig { enabled: boolean; entries: CdnEntry[]; setBy?: string; setAt?: string }

export const OFF: CdnConfig = Object.freeze({ enabled: false, entries: Object.freeze([]) as unknown as CdnEntry[] });

const CLIENT = /^\d{1,6}(\.\d{1,6}){1,3}$/;
const CONTENT_VERSION = /^[0-9a-f]{40}$/;

/** The client's ClientInfo.ParseClientVersion + System.Version: 2 to 4 int components. Null when invalid. */
function parseVersion(s: string): number[] | null {
    const parts = s.replace(/v/g, "").split(".");
    if (parts.length < 2 || parts.length > 4 || !parts.every((p) => /^\d+$/.test(p))) return null;
    return parts.map(Number);
}

/** System.Version.Equals: an unset component is -1, so 1.15 ≠ 1.15.0, while 1.015.0 = 1.15.0. */
export function clientVersionEquals(a: string, b: string): boolean {
    const x = parseVersion(a), y = parseVersion(b);
    if (!x || !y) return false;
    for (let i = 0; i < 4; i++) if ((x[i] ?? -1) !== (y[i] ?? -1)) return false;
    return true;
}

/** CPipeManifestService.getFullAssetUrl without the access token. */
export function fullAssetUrl(cdnRoot: string, v: string, asset: string): string {
    let root = cdnRoot.replace(/\/+$/, "");
    if (!root.endsWith(".disney.io")) root += ".disney.io";
    return `${root}/${v}/${asset}`;
}

const q = (v: unknown) => JSON.stringify(String(v).slice(0, 40));
const byEntry = (a: CdnEntry, b: CdnEntry) => (a.client < b.client ? -1 : a.client > b.client ? 1 : a.platform < b.platform ? -1 : a.platform > b.platform ? 1 : 0);

export function validateCdnConfig(v: unknown): { ok: true; config: CdnConfig } | { ok: false; error: string } {
    const fail = (error: string) => ({ ok: false as const, error });
    if (!v || typeof v !== "object" || Array.isArray(v)) return fail("config must be an object");
    const o = v as Record<string, unknown>;
    if (typeof o.enabled !== "boolean") return fail("enabled must be true or false");
    if (!Array.isArray(o.entries)) return fail("entries must be a list");
    if (o.entries.length > MAX_CDN_ENTRIES) return fail(`too many entries (max ${MAX_CDN_ENTRIES})`);
    const seen = new Set<string>();
    const entries: CdnEntry[] = [];
    for (let i = 0; i < o.entries.length; i++) {
        const e = o.entries[i] as Record<string, unknown> | null;
        const at = `entry ${i + 1}`;
        if (!e || typeof e !== "object" || Array.isArray(e)) return fail(`${at}: not an object`);
        if (typeof e.client !== "string" || !CLIENT.test(e.client)) return fail(`${at}: bad client ${q(e.client)}`);
        if (typeof e.platform !== "string" || !(CDN_PLATFORMS as readonly string[]).includes(e.platform)) return fail(`${at}: bad platform ${q(e.platform)}`);
        if (typeof e.contentVersion !== "string" || !CONTENT_VERSION.test(e.contentVersion)) return fail(`${at}: bad contentVersion ${q(e.contentVersion)}`);
        const key = `${parseVersion(e.client)!.join(".")}|${e.platform}`;
        if (seen.has(key)) return fail(`${at}: duplicate ${e.client} ${e.platform}`);
        seen.add(key);
        entries.push({ client: e.client, platform: e.platform as CdnPlatform, contentVersion: e.contentVersion });
    }
    if (o.enabled && entries.length === 0) return fail("can't turn on with an empty list");
    entries.sort(byEntry);
    const config: CdnConfig = { enabled: o.enabled, entries };
    if (typeof o.setBy === "string") config.setBy = o.setBy;
    if (typeof o.setAt === "string") config.setAt = o.setAt;
    return { ok: true, config };
}

/** The stored value, or OFF for anything missing or invalid. Never throws. */
export function parseCdnConfig(raw: string | null): CdnConfig {
    try {
        if (!raw) return OFF;
        const r = validateCdnConfig(JSON.parse(raw));
        return r.ok ? r.config : OFF;
    } catch { return OFF; }
}

/** The mapping's `v`: the publish time in Unix seconds, always a positive int32 (the client casts it to int). */
export function cdnVersion(cfg: CdnConfig): number {
    const t = Math.floor(Date.parse(cfg.setAt ?? "") / 1000);
    return Number.isFinite(t) ? Math.min(Math.max(t, 1), 2147483647) : 1;
}

export interface CdnFiles { h1: string; h2: string; v: number; mapping: string; manifest: string; directory: string }

const hash16 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

export function buildCdnFiles(cfg: CdnConfig, origin: string): CdnFiles {
    const v = cdnVersion(cfg);
    const entries = [...cfg.entries].sort(byEntry);
    const directory = JSON.stringify({
        directory: entries.map((e) => ({
            client: e.client, platform: e.platform, environment: "production", content: "embedded", useEmbeddedContent: true,
            url: "", abtest: "", contentVersion: e.contentVersion, releaseScheduleName: "", releaseDate: "2016-01-01 00:00:00 -08:00", decryptionKey: "",
        })),
    });
    const h2 = hash16(directory);
    const crc = Bun.hash.crc32(directory).toString(16).toUpperCase().padStart(8, "0");
    // The manifest names its own hash, so H1 is taken with version blank,
    // then filled in. unique stays in, so a republish is a new file name.
    const body = (version: string, unique: string) => JSON.stringify({
        version, unique, cdnRoot: `${origin}/cdn.disney.io`, url: "",
        paths: { "ClientManifestDirectory.json": { crc, v: h2 } },
    });
    const h1 = hash16(body("", String(v)));
    return {
        h1, h2, v, directory,
        manifest: body(h1, String(v)),
        mapping: JSON.stringify({ default: { n: `manifests/cpipe.${h1}.json`, v } }),
    };
}
