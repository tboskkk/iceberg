/**
 * CDN uploads from the Unity release tools and tools/cdn-upload.ts
 * (services/cdnUploads.ts does the work). Authenticated by an upload token
 * (Authorization: Bearer icb_...), never by a game login. Uploads skip the
 * panel: Cloudflare caps requests at 100 MB and the admin listener is JSON
 * only, so they come here in chunks of at most 50 MiB.
 *
 *   POST /cdn-upload/begin                       declare the files → session
 *   GET  /cdn-upload/<session>                   bytes received per file
 *   PUT  /cdn-upload/<session>/<Platform>/<file> one chunk (Content-Range)
 *   POST /cdn-upload/<session>/commit            check hashes and import
 *   GET  /cdn-upload/bases                       versions with base content
 *   GET  /cdn-upload/state/<version>/<Platform>  a base's content_state.bin
 *
 * Mounted before the app's body parsers: begin bodies can pass their 100 KB
 * limit, and chunks are streamed to disk, never buffered whole.
 */
import express from "express";
import { open, truncate } from "node:fs/promises";
import { begin, chunkTarget, commit, expireSessions, MAX_CHUNK, status } from "../services/cdnUploads.ts";
import { listBases, releasesDir } from "../services/cdnConfig.ts";
import { baseIdFor, privateFilePath } from "../services/cdnReleases.ts";
import { logUpload, tokenLive, verifyToken } from "../services/cdnTokens.ts";
import { clientAddress, rateLimit } from "../utils/rateLimit.ts";

const router = express.Router();
type Who = { id: number; label: string };
const who = (res: express.Response): Who => res.locals.cdnToken;

setInterval(() => { try { expireSessions(); } catch { /* next hour */ } }, 3600_000).unref?.();

const envInt = (name: string, dflt: number) => {
    const v = process.env[name];
    return v === undefined || v === "" ? dflt : Number(v);
};

// Failed tokens per address, fixed one-minute window. Over the limit, a bad
// token gets 429 instead of 401; a valid token is never held back by it.
const fails = new Map<string, { count: number; resetAt: number }>();
function failedAuth(address: string): boolean {
    const now = Date.now();
    let e = fails.get(address);
    if (!e || e.resetAt <= now) {
        if (fails.size > 10_000) fails.clear();
        e = { count: 0, resetAt: now + 60_000 };
        fails.set(address, e);
    }
    const limit = envInt("CDN_UPLOAD_AUTH_FAILS_PER_MIN", 20);
    return limit > 0 && ++e.count > limit;
}

const log = (req: express.Request, res: express.Response, action: string, result: "ok" | "refused" | "error", detail?: string) => {
    const t: Who | undefined = res.locals.cdnToken;
    try { logUpload({ tokenId: t?.id ?? null, label: t?.label ?? null, address: clientAddress(req), action, detail, result }); } catch { /* logging never breaks an upload */ }
};

const answer = (req: express.Request, res: express.Response, action: string, r: { status: number; json: any }, detail?: string) => {
    log(req, res, action, r.status < 300 ? "ok" : "refused", `${r.status}${detail ? ` ${detail}` : ""}${r.status >= 300 && r.json?.error ? `: ${r.json.error}` : ""}`);
    res.status(r.status).json(r.json);
};

router.use("/cdn-upload", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const m = /^Bearer (\S+)$/.exec(req.get("authorization") ?? "");
    const t = m ? verifyToken(m[1]) : null;
    if (!t) {
        const limited = failedAuth(clientAddress(req));
        log(req, res, "auth", "refused", `${req.method} ${req.path.slice(0, 80)}`);
        return limited ? res.status(429).json({ error: "Too many requests" }) : res.status(401).json({ error: "upload token required" });
    }
    res.locals.cdnToken = t;
    (req as any).cdnTokenId = t.id;
    next();
});
router.use("/cdn-upload", rateLimit({
    name: "cdn-upload/token", envVar: "CDN_UPLOAD_PER_TOKEN_PER_MIN", defaultLimit: 3000, // a base can be thousands of small bundles, one PUT each windowMs: 60_000,
    onLimited: (res) => { res.status(429).json({ error: "Too many requests" }); },
    keyOf: (req) => `token:${(req as any).cdnTokenId}`,
}));

router.post("/cdn-upload/begin", express.json({ limit: "2mb" }), (req, res) => {
    const r = begin(req.body, who(res).id);
    answer(req, res, "begin", r, typeof req.body?.kind === "string" ? `${String(req.body.kind).slice(0, 8)} ${String(req.body.clientVersion).slice(0, 20)} ${req.body.id ? String(req.body.id).slice(0, 40) : ""}`.trim() : undefined);
});

router.get("/cdn-upload/bases", (req, res) => {
    log(req, res, "bases", "ok");
    res.json({ bases: listBases() });
});

router.get("/cdn-upload/state/:version/:platform", (req, res) => {
    const { version, platform } = req.params;
    const path = /^[A-Za-z0-9]+$/.test(platform) ? privateFilePath(releasesDir(), baseIdFor(version), `${platform}/content_state.bin`) : null;
    if (!path) {
        log(req, res, "state", "refused", `${version.slice(0, 20)} ${platform.slice(0, 30)}`);
        return res.status(404).json({ error: "no content state for that version and platform" });
    }
    log(req, res, "state", "ok", `${version} ${platform}`);
    res.type("application/octet-stream").sendFile(path);
});

router.get("/cdn-upload/:session", (req, res) => {
    answer(req, res, "status", status(req.params.session, who(res).id));
});

router.post("/cdn-upload/:session/commit", async (req, res) => {
    const t = who(res);
    const st = status(req.params.session, t.id);
    const what = st.status === 200
        ? `${st.json.kind} ${st.json.clientVersion}${st.json.id ? ` ${st.json.id}` : ""}: ${st.json.files.length} files, ${st.json.files.reduce((n: number, f: any) => n + f.size, 0)} bytes`
        : req.params.session.slice(0, 32);
    answer(req, res, "commit", await commit(req.params.session, t.id, t.label), what);
});

/** Files being written right now: a second PUT to the same file waits its turn (409). */
const writing = new Set<string>();

router.put("/cdn-upload/:session/:platform/:file", async (req, res) => {
    const t = who(res);
    const path = `${req.params.platform}/${req.params.file}`;
    const range = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/.exec(req.get("content-range") ?? "");
    const length = Number(req.get("content-length"));
    const refuse = (status: number, error: string) => {
        log(req, res, "chunk", "refused", `${status} ${path.slice(0, 80)}: ${error}`);
        res.set("Connection", "close").status(status).json({ error });
    };
    if (Number.isFinite(length) && length > MAX_CHUNK) return refuse(413, `chunks are at most ${MAX_CHUNK} bytes`);
    if (!range) return refuse(400, "Content-Range: bytes <start>-<end>/<total> required");
    const [start, end, total] = [Number(range[1]), Number(range[2]), Number(range[3])];
    if (!Number.isSafeInteger(length) || length !== end - start + 1) return refuse(400, "Content-Length must match the range");
    const key = `${req.params.session}/${path}`;
    if (writing.has(key)) return refuse(409, "another chunk of this file is being written");
    const target = chunkTarget(req.params.session, t.id, path, start, end, total);
    if (!target.ok) return refuse(target.status, target.error);

    writing.add(key);
    let n = 0, whole = false;
    const fh = await open(target.file, "a");
    try {
        for await (const chunk of req) {
            n += (chunk as Buffer).length;
            if (n > length) break;
            await fh.write(chunk as Buffer);
        }
        whole = n === length;
    } catch { /* the client went away */ }
    finally {
        await fh.close();
        if (!whole) await truncate(target.file, start).catch(() => {});
        writing.delete(key);
    }
    // A token revoked while the chunk streamed in loses it too.
    if (whole && !tokenLive(t.id)) { await truncate(target.file, start).catch(() => {}); return refuse(401, "upload token revoked"); }
    if (!whole) return res.headersSent || res.destroyed ? undefined : refuse(400, `expected ${length} bytes, got ${n}`);
    // Accepted chunks aren't logged one by one (a base is thousands of files): commit logs the summary.
    res.json({ received: end + 1 });
});

export default router;
