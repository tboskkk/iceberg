/**
 * The island client's CDN boot files (see services/cdnManifest.ts):
 *
 * - GET /__mapping_cpremix_prod.json
 * - GET /manifests/cpipe.<H1>.json
 * - GET /cdn.disney.io/<H2>/ClientManifestDirectory.json
 *
 * All three are 404 while the admin's switch is off, and for any hash but
 * the current one, so a client falls back to its embedded content. The
 * config is read on every request, so a change applies at once. Query
 * parameters (access_token, cacheBust) are ignored.
 */
import express from "express";
import { getCdnConfig } from "../services/cdnConfig.ts";
import { buildCdnFiles, type CdnFiles } from "../services/cdnManifest.ts";

const router = express.Router();

function current(req: express.Request): CdnFiles | null {
    const cfg = getCdnConfig();
    if (!cfg.enabled) return null;
    const proto = (req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
    return buildCdnFiles(cfg, `${proto}://${req.get('host')}`);
}

// Bodies go out as the exact strings that were hashed, never re-serialised.
const send = (res: express.Response, body: string, cache: string) =>
    res.set("Cache-Control", cache).type("application/json").send(body);

router.get("/__mapping_cpremix_prod.json", (req, res, next) => {
    const f = current(req);
    if (!f) return next();
    send(res, f.mapping, "no-store");
});

router.get("/manifests/:file", (req, res, next) => {
    const f = current(req);
    if (!f || req.params.file !== `cpipe.${f.h1}.json`) return next();
    send(res, f.manifest, "public, max-age=300");
});

router.get("/cdn.disney.io/:h2/ClientManifestDirectory.json", (req, res, next) => {
    const f = current(req);
    if (!f || req.params.h2 !== f.h2) return next();
    send(res, f.directory, "public, max-age=300");
});

export default router;
