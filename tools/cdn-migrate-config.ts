#!/usr/bin/env bun
// One-time migration of the CPI CDN settings from the web API database to
// the CDN server's own database (cdn-server/src/services/cdnDb.ts). Run once
// at cutover, while cdn-server is stopped:
//
//   bun tools/cdn-migrate-config.ts
//
// Source: $ICEBERG_DB_PATH or web-api/src/cpi_data.db (settings table).
// Destination: cdn-server/src/cdn.db (fixed in its config.ts, created).
// Copies cdn_config, cdn_directory_history (without it, clients holding a
// pre-change directory hash would 404), cdn_required_packs, cdn_live_since.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getSetting, setSetting } from "../cdn-server/src/services/cdnDb.ts";

const KEYS = ["cdn_config", "cdn_directory_history", "cdn_required_packs", "cdn_live_since"];
const srcPath = process.env.ICEBERG_DB_PATH || resolve(import.meta.dir, "../web-api/src/cpi_data.db");
if (!existsSync(srcPath)) { console.error(`no game database at ${srcPath} (set ICEBERG_DB_PATH)`); process.exit(1); }

const src = new Database(srcPath, { readonly: true });
let copied = 0;
for (const key of KEYS) {
    const row = src.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
    if (!row) { console.log(`${key}: absent, skipped`); continue; }
    if (getSetting(key) === row.value) { console.log(`${key}: already copied`); continue; }
    setSetting(key, row.value);
    copied++;
    console.log(`${key}: copied (${row.value.length} bytes)`);
}
src.close();
console.log(`done: ${copied} key(s) copied`);
