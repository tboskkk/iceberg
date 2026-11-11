// The CDN's switch and version list, stored in the settings table.
// Writers validate first (services/cdnManifest.ts validateCdnConfig).
import { getSetting, setSetting } from "../database.ts";
import { parseCdnConfig, type CdnConfig } from "./cdnManifest.ts";

export const CDN_KEY = "cdn_config";

/** Missing or invalid means off. */
export function getCdnConfig(): CdnConfig {
    return parseCdnConfig(getSetting(CDN_KEY));
}

export function setCdnConfig(cfg: CdnConfig): void {
    setSetting(CDN_KEY, JSON.stringify(cfg));
}
