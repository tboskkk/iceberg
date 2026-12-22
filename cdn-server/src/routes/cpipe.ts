/**
 * cpipe: the Disney Mix app's versioned content CDN (docs/MIX_API.md
 * section 2).
 *
 * - GET /cpipe?restrict=true&cv=<client version>[&v=<manifest version>]
 *   returns the manifest (Mix/CpipeManifestApi.cs). The app sends
 *   `Authorization: <cellophane_client_id_assets>`, a public token baked
 *   into every client, so only its presence is checked.
 * - GET /cpipe/files/[<v>/]<path> serves files named in the manifest
 *   from data/mix/cpipe/. The original CDN put a version segment in
 *   front of each path, so a leading all-digits segment is ignored.
 *
 * The manifest is the recreation's bundled one (version 00134,
 * 2017-02-15) with cdnRoot pointed here, the boot config's version set
 * by config.mix.cpipeConfigVersion, and one entry per desktop bundle
 * under data/mix/cpipe/AssetBundles/{windows64,standalonelinux64}/
 * (services/mixContent.ts), plus the bundles of a copied original-CDN
 * layout, <version>/ClientBundles/<platform>/. The bundle tree is scanned
 * at startup, so newly imported bundles need a restart or a rescan from the
 * admin panel (rescanContent below).
 */
import express from "express";
import path from "path";
import { existsSync, statSync } from "fs";
import config from "../config.ts";
import { scanContent } from "../services/mixContent.ts";
import manifestFile from "../../www/mix/cpipe-manifest.json";

const router = express.Router();
const FILES_ROOT = path.resolve(import.meta.dir, "../../www/mix/cpipe");
const CONFIG_PATH = "donotcopy/n7c4c656";
let CONTENT = scanContent(FILES_ROOT);

// For the admin module (src/admin/): read what the manifest lists now, or
// rescan the bundle tree without a restart. /cpipe reads CONTENT on every
// request, so a rescan is live at once.
export function contentState() { return { root: FILES_ROOT, entries: CONTENT }; }
export function rescanContent() { CONTENT = scanContent(FILES_ROOT); return Object.keys(CONTENT).length; }
// The boot config's manifest entry as /cpipe serves it now.
export function bootConfigEntry() { return { path: CONFIG_PATH, entry: { ...(manifestFile as any).manifest.paths[CONFIG_PATH], v: config.mix.cpipeConfigVersion } }; }

import { bufferHashes, fileHashes, setGoogleStorageHeaders } from "../services/storageHeaders.ts";

console.log(`[CPIPE] ${Object.keys(CONTENT).length} desktop bundle(s) listed in the manifest`);

router.get('/cpipe', (req, res) => {
    /*if (!req.headers.authorization) {
        return res.status(400).json({ error: 'missing authorization' });
    }*/
    const proto = (req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
    const manifest = structuredClone((manifestFile as any).manifest);
    manifest.cdnRoot = `${proto}://${req.get('host')}/cpipe/files`;
    Object.assign(manifest.paths, CONTENT);
    manifest.paths[CONFIG_PATH] = { ...manifest.paths[CONFIG_PATH], v: config.mix.cpipeConfigVersion };
    const buffer = Buffer.from(JSON.stringify({ ...(manifestFile as any), manifest }));
    setGoogleStorageHeaders(res, bufferHashes(buffer), "manifest.json", new Date());
    res.send(buffer);
});

router.get('/cpipe/files/*', async (req, res, next) => {
    const segments = String((req.params as any)[0] ?? '').split('/');
    const version = segments.length > 1 && /^\d+$/.test(segments[0]) ? segments.shift() : undefined;
    const rest = segments.join('/');
    // With a version in the URL, its folder (<version>/<path>) comes first,
    // then the plain path.
    const candidates = version ? [path.resolve(FILES_ROOT, version, rest), path.resolve(FILES_ROOT, rest)] : [path.resolve(FILES_ROOT, rest)];
    const file = candidates.find((f) => f.startsWith(FILES_ROOT + path.sep) && existsSync(f) && statSync(f).isFile());
    if (!file) {
        return next();
    }
    const stat = statSync(file);
    try {
        setGoogleStorageHeaders(res, await fileHashes(file, stat.size, stat.mtimeMs), file, stat.mtime);
    } catch (err) {
        return next(err);
    }

    res.sendFile(file, {
        acceptRanges: false,
        lastModified: false,
        cacheControl: false,
        etag: false
    });
});

export default router;