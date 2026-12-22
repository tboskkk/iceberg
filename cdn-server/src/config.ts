/**
 * Server Configuration
 *
 * Centralized configuration for the CPI Web API.
 * Environment variables can override defaults for production deployment.
 *
 * Data files are synced from ReferenceProjects/cpi-web-service/src/main/resources/
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// =============================================================================
// Data File Loading - Bun loads .json modules natively, no fs boilerplate needed
// =============================================================================

// Ports reach the client as JSON numbers (JoinRoomData.tcpPort is an int;
// a string stops the client's JSON mapper), so env values are parsed and a
// bad one stops startup.
function portFromEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a port number (got ${JSON.stringify(raw)})`);
    return port;
}

// The cpipe boot config version. Clients refetch the boot config when it
// changes, so it must not change by itself: it is kept in src/mix-state.json
// (next to this file) and only changes when the admin panel pushes a new one.
// MIX_CPIPE_CONFIG_VERSION, when set, overrides the file on every start.
// First start with neither: the current time, saved.
// MIX_STATE_FILE moves the file (the tests use a throwaway one).
const VERSION_FILE = process.env.MIX_STATE_FILE || resolve(import.meta.dir, './mix-state.json');

export function saveConfigVersion(version: number): boolean {
    try {
        writeFileSync(VERSION_FILE, JSON.stringify({ cpipeConfigVersion: version }) + '\n');
        return true;
    } catch (err) {
        console.error(`[CONFIG] could not save ${VERSION_FILE}: ${(err as Error).message}`);
        return false;
    }
}

function loadConfigVersion(): { value: number; source: 'env' | 'file' | 'new' } {
    const fromEnv = Number(process.env.MIX_CPIPE_CONFIG_VERSION);
    if (fromEnv) return { value: fromEnv, source: 'env' };
    try {
        const saved = Number(JSON.parse(readFileSync(VERSION_FILE, 'utf8')).cpipeConfigVersion);
        if (Number.isInteger(saved) && saved > 0) return { value: saved, source: 'file' };
    } catch { /* no file yet, or unreadable: start a new one */ }
    const now = Math.floor(Date.now() / 1000);
    saveConfigVersion(now);
    return { value: now, source: 'new' };
}
const configVersion = loadConfigVersion();

const config = {
    // Server settings
    server: {
        port: portFromEnv('PORT', 3050),
        host: process.env.HOST || '0.0.0.0'
    },

    // The CDN's own database (services/cdnDb.ts): CDN config rows and
    // upload tokens. The web API reads it read-only for the party schedule.
    // CDN_DB_PATH moves it; set the same value for the web API.
    cdn: {
        dbPath: process.env.CDN_DB_PATH || resolve(import.meta.dir, 'cdn.db')
    },

    // Disney Mix app support (docs/MIX_API.md section 2).
    mix: {
        // Version the cpipe manifest gives the boot config file
        // (donotcopy/n7c4c656). The app refetches the file when it changes.
        // Kept across restarts (see loadConfigVersion above); the admin
        // panel's "Push new boot config" changes it.
        cpipeConfigVersion: configVersion.value,
        cpipeConfigVersionSource: configVersion.source,
        // The files /cpipe/files serves. MIX_CPIPE_DIR moves the folder.
        cpipeDir: resolve(process.env.MIX_CPIPE_DIR || resolve(import.meta.dir, '../www/mix/cpipe'))
    },
    // Content identifiers
    //should be changed to actual content info
    content: {
         clientVersion: '1.21.1',
        contentVersion: '7b49f5c48c8aee0c9d689c69833c4c85216dabfa',
        abTestGroup: 'NONE'
    },
};
export default config;

