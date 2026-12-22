// Resumable CDN uploads (routes/cdnUpload.ts is the HTTP side). A session
// declares every file with its size and SHA-256; chunks are appended in
// order; commit checks every file and imports the folder through the same
// strict importers the panel uses. Sessions live in <releasesDir>/.uploads
// (same disk, so nothing is copied twice; listReleases skips dot folders)
// and expire 24 h after they begin.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { importBaseDir, importReleaseDir, releasesDir } from "./cdnConfig.ts";
import { ADDRESSABLES_PLATFORMS, BASE_PREFIX, BASE_VERSION, SAFE_NAME, isReleaseId } from "./cdnReleases.ts";

export const MAX_CHUNK = 50 * 1024 * 1024;
const TTL_MS = 24 * 3600_000;
const SESSION = /^[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CLIENT = /^\d{1,6}(\.\d{1,6}){1,3}$/;

const envInt = (name: string, dflt: number) => {
    const v = Number(process.env[name]);
    return Number.isSafeInteger(v) && v > 0 ? v : dflt;
};
const caps = () => ({
    // Not CDN_UPLOAD_MAX_BYTES: that is the panel's zip-upload cap.
    session: envInt("CDN_UPLOAD_SESSION_MAX_BYTES", 8 * 1024 ** 3),
    file: envInt("CDN_UPLOAD_MAX_FILE_BYTES", 2 * 1024 ** 3),
    files: envInt("CDN_UPLOAD_MAX_FILES", 5000),
    sessions: envInt("CDN_UPLOAD_MAX_SESSIONS", 4),
});

export const sessionsDir = (): string => join(releasesDir(), ".uploads");

const minFree = () => envInt("CDN_UPLOAD_MIN_FREE_BYTES", 2 * 1024 ** 3);
function freeBytes(): number {
    mkdirSync(releasesDir(), { recursive: true });
    const fs = statfsSync(releasesDir());
    return fs.bavail * fs.bsize;
}

export interface DeclaredFile { path: string; size: number; sha256: string }
interface Session { tokenId: number; kind: "base" | "release"; clientVersion: string; id?: string; files: DeclaredFile[]; createdAt: string; expiresAt: string }
type Answer = { status: number; json: any };

/** Sessions being committed right now: their chunks and second commits are refused. */
const committing = new Set<string>();

function readSession(session: string): Session | null {
    if (!SESSION.test(session)) return null;
    try {
        const s = JSON.parse(readFileSync(join(sessionsDir(), session, "session.json"), "utf8"));
        return s && Array.isArray(s.files) && typeof s.expiresAt === "string" ? s as Session : null;
    } catch { return null; }
}

/** The session if it exists, is unexpired, and belongs to this token. */
function owned(session: string, tokenId: number): Session | null {
    const s = readSession(session);
    if (!s || s.tokenId !== tokenId || Date.parse(s.expiresAt) < Date.now()) return null;
    return s;
}

const filePath = (session: string, path: string) => join(sessionsDir(), session, "files", path);
const received = (session: string, path: string) => { try { return statSync(filePath(session, path)).size; } catch { return 0; } };

function validPath(p: unknown): p is string {
    if (typeof p !== "string") return false;
    const parts = p.split("/");
    return parts.length === 2 && (ADDRESSABLES_PLATFORMS as readonly string[]).includes(parts[0]!) && SAFE_NAME.test(parts[1]!) && !/^\.+$/.test(parts[1]!);
}

export function begin(body: unknown, tokenId: number): Answer {
    const bad = (error: string) => ({ status: 400, json: { error } });
    if (!body || typeof body !== "object" || Array.isArray(body)) return bad("body must be an object");
    const b = body as Record<string, any>;
    if (b.kind !== "base" && b.kind !== "release") return bad("kind must be base or release");
    if (b.kind === "base") {
        if (typeof b.clientVersion !== "string" || !BASE_VERSION.test(b.clientVersion)) return bad("base version must be 4 numbers without leading zeros (e.g. 1.17.2.1)");
        if (b.id !== undefined) return bad("a base has no id (it is client-<version>)");
    } else {
        if (typeof b.clientVersion !== "string" || !CLIENT.test(b.clientVersion)) return bad("bad clientVersion");
        if (!isReleaseId(b.id) || b.id.startsWith(BASE_PREFIX)) return bad(`bad release id (letters, digits, . _ -, up to 40, not starting with ${BASE_PREFIX})`);
    }
    const c = caps();
    if (!Array.isArray(b.files) || b.files.length === 0) return bad("files must be a non-empty list");
    if (b.files.length > c.files) return bad(`too many files (max ${c.files})`);
    const seen = new Set<string>();
    let total = 0;
    const files: DeclaredFile[] = [];
    for (const f of b.files) {
        if (!f || typeof f !== "object") return bad("each file must be an object");
        const shown = JSON.stringify(String(f.path).slice(0, 80));
        if (!validPath(f.path)) return bad(`bad path ${shown}: use <Platform>/<file>`);
        if (seen.has(f.path)) return bad(`duplicate path ${shown}`);
        seen.add(f.path);
        if (!Number.isSafeInteger(f.size) || f.size < 1) return bad(`bad size for ${shown} (empty files aren't accepted)`);
        if (f.size > c.file) return bad(`${shown} is over the per-file cap of ${c.file} bytes`);
        if (typeof f.sha256 !== "string" || !SHA256.test(f.sha256)) return bad(`bad sha256 for ${shown}`);
        total += f.size;
        files.push({ path: f.path, size: f.size, sha256: f.sha256 });
    }
    if (total > c.session) return bad(`upload is over the cap of ${c.session} bytes`);

    expireSessions();
    const open = existsSync(sessionsDir()) ? readdirSync(sessionsDir()).map((n) => [n, readSession(n)] as const).filter(([, s]) => s) : [];
    if (open.length >= c.sessions) return { status: 429, json: { error: `${open.length} uploads are already open; finish one or wait for it to expire` } };

    // The releases folder shares its disk with the game database: this upload
    // and what open uploads still have to send must leave a margin free.
    const outstanding = open.reduce((n, [name, s]) => n + s!.files.reduce((m, f) => m + Math.max(0, f.size - received(name, f.path)), 0), 0);
    const free = freeBytes();
    if (free < total + outstanding + minFree()) return { status: 507, json: { error: `not enough free disk on the server (${free} bytes free; this upload needs ${total}, open uploads ${outstanding} more, plus a ${minFree()}-byte margin)` } };

    const session = randomBytes(16).toString("hex");
    const now = Date.now();
    const s: Session = { tokenId, kind: b.kind, clientVersion: b.clientVersion, files, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + TTL_MS).toISOString() };
    if (b.kind === "release") s.id = b.id;
    mkdirSync(join(sessionsDir(), session, "files"), { recursive: true });
    writeFileSync(join(sessionsDir(), session, "session.json"), JSON.stringify(s));
    return { status: 200, json: { session, expiresAt: s.expiresAt } };
}

export function status(session: string, tokenId: number): Answer {
    const s = owned(session, tokenId);
    if (!s) return { status: 404, json: { error: "no such upload" } };
    return { status: 200, json: { kind: s.kind, clientVersion: s.clientVersion, id: s.id, expiresAt: s.expiresAt, files: s.files.map((f) => ({ path: f.path, size: f.size, received: received(session, f.path) })) } };
}

/**
 * Where the bytes start..end (inclusive) of path go, after checking the
 * chunk continues the file exactly. The caller appends them, and on a short
 * or failed body truncates the file back to start.
 */
export function chunkTarget(session: string, tokenId: number, path: string, start: number, end: number, total: number): { ok: true; file: string } | { ok: false; status: number; error: string } {
    const s = owned(session, tokenId);
    if (!s) return { ok: false, status: 404, error: "no such upload" };
    if (committing.has(session)) return { ok: false, status: 409, error: "upload is being committed" };
    const f = s.files.find((x) => x.path === path);
    if (!f) return { ok: false, status: 404, error: "that file isn't part of this upload" };
    if (![start, end, total].every((n) => Number.isSafeInteger(n) && n >= 0) || end < start) return { ok: false, status: 400, error: "bad range" };
    if (total !== f.size) return { ok: false, status: 400, error: `total must be the declared size ${f.size}` };
    if (end - start + 1 > MAX_CHUNK) return { ok: false, status: 413, error: `chunks are at most ${MAX_CHUNK} bytes` };
    if (end >= total) return { ok: false, status: 400, error: "range ends past the file" };
    // Something else may have filled the disk since begin: never write into the margin.
    if (freeBytes() < end - start + 1 + minFree()) return { ok: false, status: 507, error: "not enough free disk on the server" };
    const have = received(session, path);
    if (start !== have) return { ok: false, status: 409, error: `expected a chunk starting at ${have}` };
    const file = filePath(session, path);
    mkdirSync(join(file, ".."), { recursive: true });
    return { ok: true, file };
}

async function fileSha256(path: string): Promise<string> {
    const h = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) h.update(chunk);
    return h.digest("hex");
}

/** Checks every file and imports the upload; the session is removed unless files are still missing. */
export async function commit(session: string, tokenId: number, label: string): Promise<Answer> {
    const s = owned(session, tokenId);
    if (!s) return { status: 404, json: { error: "no such upload" } };
    if (committing.has(session)) return { status: 409, json: { error: "upload is already being committed" } };
    const missing = s.files.find((f) => received(session, f.path) !== f.size);
    if (missing) return { status: 409, json: { error: `${missing.path} has ${received(session, missing.path)} of ${missing.size} bytes` } };
    committing.add(session);
    try {
        for (const f of s.files) {
            if (await fileSha256(filePath(session, f.path)) !== f.sha256) return { status: 400, json: { error: `${f.path}: SHA-256 doesn't match` } };
        }
        const dir = join(sessionsDir(), session, "files");
        // Every file was just verified: move them into place and reuse their hashes (no copy, no second read).
        const opts = { move: true, known: Object.fromEntries(s.files.map((f) => [f.path, { sha256: f.sha256, size: f.size }])) };
        return s.kind === "base" ? importBaseDir(dir, s.clientVersion, `upload:${label}`, opts) : importReleaseDir(dir, s.id!, s.clientVersion, opts);
    } finally {
        committing.delete(session);
        rmSync(join(sessionsDir(), session), { recursive: true, force: true });
    }
}

/** Removes expired sessions and unreadable folders; returns how many. */
export function expireSessions(now = Date.now()): number {
    if (!existsSync(sessionsDir())) return 0;
    let n = 0;
    for (const name of readdirSync(sessionsDir())) {
        if (committing.has(name)) continue;
        const s = readSession(name);
        if (s && Date.parse(s.expiresAt) >= now) continue;
        rmSync(join(sessionsDir(), name), { recursive: true, force: true });
        n++;
    }
    return n;
}
