// The CDN's switch and version list, stored in the settings table.
// Writers validate first (services/cdnManifest.ts validateCdnConfig).
import { getSetting, setSetting } from "../database.ts";
import { resolve } from "node:path";
import { buildCdnFiles, parseCdnConfig, validateCdnConfig, type CdnConfig, type ReleaseLoader } from "./cdnManifest.ts";
import { loadRelease } from "./cdnReleases.ts";

/** Where imported content releases live (services/cdnReleases.ts). */
export const releasesDir = (): string => process.env.CDN_RELEASES_DIR || resolve(import.meta.dir, "../../data/cdn-releases");
export const releaseLoader: ReleaseLoader = (id) => loadRelease(releasesDir(), id);

/** validateCdnConfig, plus: every release a row names must be imported and have a manifest bundle for the row's platform. */
export function validateCdnConfigWithReleases(v: unknown): ReturnType<typeof validateCdnConfig> {
    const r = validateCdnConfig(v);
    if (!r.ok) return r;
    for (let i = 0; i < r.config.entries.length; i++) {
        const e = r.config.entries[i]!;
        if (!e.release) continue;
        const rel = releaseLoader(e.release);
        if (!rel) return { ok: false, error: `entry ${i + 1}: release ${JSON.stringify(e.release)} not found` };
        if (!rel.manifests[e.platform]) return { ok: false, error: `entry ${i + 1}: release ${JSON.stringify(e.release)} has no manifest bundle for ${e.platform}` };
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
