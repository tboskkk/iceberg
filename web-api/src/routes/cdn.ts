/**
 * The island client's CDN boot files (see services/cdnManifest.ts):
 *
 * - GET /__mapping_cpremix_prod.json
 * - GET /manifests/cpipe.<H1>.json
 * - GET /cdn.disney.io/<H2>/ClientManifestDirectory.json
 *
 * The mapping and manifest are 404 while the admin's switch is off, and for
 * any hash but the current one, so a client falls back to its embedded
 * content. A directory is served for any hash published before. The
 * config is read on every request, so a change applies at once. Query
 * parameters (access_token, cacheBust) are ignored.
 */
import express from "express";
import { getCdnConfig, getPublishedDirectory } from "../services/cdnConfig.ts";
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

// The client caches whatever body these paths return (even a 404's JSON, as
// a broken directory), so every refusal here is a 404 with no body.
const refuse = (res: express.Response) => res.status(404).end();

router.get("/__mapping_cpremix_prod.json", (req, res) => {
    const f = current(req);
    if (!f) return refuse(res);
    send(res, f.mapping, "no-store");
});

const MANIFEST_NAME = /^cpipe\.[0-9a-f]{16}\.json$/;
router.get("/manifests/:file", (req, res, next) => {
    if (!MANIFEST_NAME.test(req.params.file)) return next();
    const f = current(req);
    if (!f || req.params.file !== `cpipe.${f.h1}.json`) return refuse(res);
    send(res, f.manifest, "public, max-age=300");
});

// Any published directory is served, even while the switch is off: it is
// named by the hash of its own body and lists embedded content only, so
// serving it is harmless, while a 404 mid-boot would be cached by the client.
router.get("/cdn.disney.io/:h2/ClientManifestDirectory.json", (req, res) => {
    const f = current(req);
    const body = f && f.h2 === req.params.h2 ? f.directory : getPublishedDirectory(req.params.h2);
    if (!body) return refuse(res);
    send(res, body, "public, max-age=300");
});

export default router;
