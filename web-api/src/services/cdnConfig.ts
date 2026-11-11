// The CDN's switch and version list, stored in the settings table.
// Writers validate first (services/cdnManifest.ts validateCdnConfig).
import { getSetting, setSetting } from "../database.ts";
import { buildCdnFiles, parseCdnConfig, type CdnConfig } from "./cdnManifest.ts";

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
    const { h2, directory } = buildCdnFiles(cfg, "");
    const history = [{ h2, directory }, ...readHistory().filter((p) => p.h2 !== h2)].slice(0, MAX_HISTORY);
    setSetting(HISTORY_KEY, JSON.stringify(history));
}

/** A directory body published earlier, by its hash; null if unknown. */
export function getPublishedDirectory(h2: string): string | null {
    return readHistory().find((p) => p.h2 === h2)?.directory ?? null;
}
