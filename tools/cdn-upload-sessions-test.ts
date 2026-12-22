// CDN upload sessions (no HTTP): begin declares the files, chunks append in
// order, status reports what arrived, commit checks every hash and imports
// through the strict importers, and the caps and expiry keep the disk safe.
import { mkdtempSync, mkdirSync, appendFileSync, existsSync, readdirSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "cdn-sessions-"));
process.env.ICEBERG_DB_PATH = join(root, "db.sqlite");
process.env.CDN_RELEASES_DIR = join(root, "releases");
mkdirSync(process.env.CDN_RELEASES_DIR);
const up = await import("../cdn-server/src/services/cdnUploads.ts");
const { begin, status, chunkTarget, commit, expireSessions, sessionsDir, MAX_CHUNK } = up;
const { getCdnConfig } = await import("../cdn-server/src/services/cdnConfig.ts");
const { loadRelease } = await import("../cdn-server/src/services/cdnReleases.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const sha = (s: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const L = "StandaloneLinux64";
const baseFiles = (v = "1.17.2.1"): Record<string, string> => ({
    [`${L}/catalog_${v}.bin`]: "CATALOG", [`${L}/catalog_${v}.hash`]: HASH, [`${L}/a.bundle`]: "A".repeat(1000),
    [`${L}/content_state.bin`]: "STATE", [`${L}/packs.json`]: JSON.stringify({ contentVersion: CV, packs: [{ label: "pack:homescreen", bytes: 1000 }] }),
});
const declare = (files: Record<string, string>) => Object.entries(files).map(([path, body]) => ({ path, size: body.length, sha256: sha(body) }));
const send = (session: string, token: number, files: Record<string, string>) => {
    for (const [path, body] of Object.entries(files)) {
        const t = chunkTarget(session, token, path, 0, body.length - 1, body.length);
        if (!t.ok) throw new Error(`chunk ${path}: ${t.status} ${t.error}`);
        appendFileSync(t.file, body);
    }
};
const sessions = () => existsSync(sessionsDir()) ? readdirSync(sessionsDir()) : [];
const GIB = 1024 ** 3;

try {
    // begin refusals: 400 and nothing written.
    const f1 = declare(baseFiles());
    const refusals: [string, unknown][] = [
        ["not an object", null],
        ["bad kind", { kind: "zip", clientVersion: "1.17.2.1", files: f1 }],
        ["id on a base", { kind: "base", clientVersion: "1.17.2.1", id: "x", files: f1 }],
        ["release without id", { kind: "release", clientVersion: "1.17.2.1", files: f1 }],
        ["release with a client- id", { kind: "release", clientVersion: "1.17.2.1", id: "client-1", files: f1 }],
        ["3-part base version", { kind: "base", clientVersion: "1.17.2", files: f1 }],
        ["no files", { kind: "base", clientVersion: "1.17.2.1", files: [] }],
        ["traversal path", { kind: "base", clientVersion: "1.17.2.1", files: [{ path: "../x", size: 1, sha256: sha("x") }] }],
        ["dot name", { kind: "base", clientVersion: "1.17.2.1", files: [{ path: `${L}/..`, size: 1, sha256: sha("x") }] }],
        ["unknown platform", { kind: "base", clientVersion: "1.17.2.1", files: [{ path: "Foo/a.bundle", size: 1, sha256: sha("x") }] }],
        ["nested path", { kind: "base", clientVersion: "1.17.2.1", files: [{ path: `${L}/sub/a.bundle`, size: 1, sha256: sha("x") }] }],
        ["duplicate path", { kind: "base", clientVersion: "1.17.2.1", files: [f1[0], f1[0]] }],
        ["bad sha256", { kind: "base", clientVersion: "1.17.2.1", files: [{ ...f1[0]!, sha256: "XYZ" }] }],
        ["negative size", { kind: "base", clientVersion: "1.17.2.1", files: [{ ...f1[0]!, size: -1 }] }],
        ["empty file", { kind: "base", clientVersion: "1.17.2.1", files: [{ ...f1[0]!, size: 0 }] }],
        ["file over 2 GiB", { kind: "base", clientVersion: "1.17.2.1", files: [{ ...f1[0]!, size: 2 * GIB + 1 }] }],
        ["session over 8 GiB", { kind: "base", clientVersion: "1.17.2.1", files: [1, 2, 3, 4, 5].map((i) => ({ path: `${L}/${i}.bundle`, size: 2 * GIB - 1, sha256: sha("x") })) }],
        ["more than 5000 files", { kind: "base", clientVersion: "1.17.2.1", files: Array.from({ length: 5001 }, (_, i) => ({ path: `${L}/${i}.bundle`, size: 1, sha256: sha("x") })) }],
    ];
    for (const [label, body] of refusals) {
        const r = begin(body, 1);
        check(r.status === 400 && sessions().length === 0, `begin refused: ${label} (${r.status})`);
    }

    // Happy path, a base in two chunks.
    let b: any = begin({ kind: "base", clientVersion: "1.17.2.1", files: f1 }, 1);
    check(b.status === 200 && /^[0-9a-f]{32}$/.test(b.json.session) && Date.parse(b.json.expiresAt) - Date.now() > 23.9 * 3600_000, "begin gives a session that lasts 24 h");
    const s1 = b.json.session;
    let st: any = status(s1, 1);
    check(st.status === 200 && st.json.files.every((f: any) => f.received === 0), "status: nothing received yet");
    check(status(s1, 2).status === 404, "another token can't see the session");
    const A = baseFiles()[`${L}/a.bundle`]!;
    let t = chunkTarget(s1, 1, `${L}/a.bundle`, 0, 599, 1000);
    check(t.ok, "first chunk accepted");
    if (t.ok) appendFileSync(t.file, A.slice(0, 600));
    t = chunkTarget(s1, 1, `${L}/a.bundle`, 0, 399, 1000);
    check(!t.ok && t.status === 409 && /600/.test(t.error), "a chunk at the wrong offset is 409 naming the expected one");
    t = chunkTarget(s1, 1, `${L}/a.bundle`, 600, 600 + MAX_CHUNK, 1000);
    check(!t.ok && t.status === 413, "a chunk over 50 MiB is 413");
    check(MAX_CHUNK === 52428800, "chunk cap is 50 MiB");
    t = chunkTarget(s1, 1, `${L}/a.bundle`, 600, 999, 1001);
    check(!t.ok && t.status === 400, "total must equal the declared size");
    t = chunkTarget(s1, 1, `${L}/a.bundle`, 600, 1000, 1000);
    check(!t.ok && t.status === 400, "a chunk can't end past the file");
    t = chunkTarget(s1, 1, `${L}/z.bundle`, 0, 0, 1);
    check(!t.ok && t.status === 404, "an undeclared path is 404");
    check(!chunkTarget(s1, 2, `${L}/a.bundle`, 600, 999, 1000).ok, "another token can't send chunks");
    t = chunkTarget(s1, 1, `${L}/a.bundle`, 600, 999, 1000);
    if (t.ok) appendFileSync(t.file, A.slice(600));
    const rest = { ...baseFiles() }; delete rest[`${L}/a.bundle`];
    let c: any = await commit(s1, 1, "laptop");
    check(c.status === 409 && sessions().includes(s1), "commit with files missing is 409 and keeps the session for resuming");
    send(s1, 1, rest);
    st = status(s1, 1);
    check(st.json.files.every((f: any) => f.received === f.size), "status: everything received");
    const stagedIno = statSync(join(sessionsDir(), s1, "files", L, "a.bundle")).ino;
    c = await commit(s1, 1, "laptop");
    check(statSync(join(process.env.CDN_RELEASES_DIR!, "client-1.17.2.1", "files", L, "a.bundle")).ino === stagedIno, "commit moves the staged file into place, no copy");
    check(c.status === 200 && loadRelease(process.env.CDN_RELEASES_DIR!, "client-1.17.2.1")?.kind === "base", `commit imports the base (${JSON.stringify(c.json).slice(0, 100)})`);
    check(getCdnConfig().entries.some((e) => e.client === "1.17.2.1" && e.mode === "online") && getCdnConfig().setBy === "upload:laptop", "rows created, set by upload:<label>");
    check(!sessions().includes(s1), "the session is removed after commit");

    // Open-session cap, then expiry.
    const open = [1, 2, 3, 4].map(() => (begin({ kind: "release", clientVersion: "1.17.2.1", id: `r${Math.random().toString(36).slice(2, 8)}`, files: f1.slice(0, 1) }, 1) as any).json.session);
    check(open.every((s) => typeof s === "string"), "four sessions open");
    check(begin({ kind: "release", clientVersion: "1.17.2.1", id: "r-five", files: f1.slice(0, 1) }, 1).status === 429, "a fifth open session is 429");
    mkdirSync(join(sessionsDir(), "junk"));
    check(expireSessions(Date.now() + 25 * 3600_000) === 5 && sessions().length === 0, "expiry removes old sessions and junk folders");
    check(begin({ kind: "release", clientVersion: "1.17.2.1", id: "r-five", files: f1.slice(0, 1) }, 1).status === 200, "begin works again");
    expireSessions(Date.now() + 25 * 3600_000);

    // A changed byte: commit refused, nothing imported, session gone.
    const rel = { [`${L}/catalog_1.17.2.1.bin`]: "NEWCAT", [`${L}/catalog_1.17.2.1.hash`]: HASH, [`${L}/b.bundle`]: "B" };
    b = begin({ kind: "release", clientVersion: "1.17.2.1", id: "upd-1", files: declare(rel) }, 1);
    send(b.json.session, 1, { ...rel, [`${L}/b.bundle`]: "C" });
    c = await commit(b.json.session, 1, "laptop");
    check(c.status === 400 && /b\.bundle/.test(c.json.error) && !existsSync(join(process.env.CDN_RELEASES_DIR!, "upd-1")) && !sessions().includes(b.json.session), "a hash mismatch is 400, nothing imported, session removed");
    b = begin({ kind: "release", clientVersion: "1.17.2.1", id: "upd-1", files: declare(rel) }, 1);
    send(b.json.session, 1, rel);
    c = await commit(b.json.session, 1, "laptop");
    check(c.status === 200 && c.json.release.base === "1.17.2.1" && !getCdnConfig().entries.some((e) => e.release === "upd-1"), "a release lands ready on its base, no row names it");

    // Free disk counts what open sessions still have to receive: two 1 GiB uploads with 1.5 GiB to spare → the second is 507.
    expireSessions(Date.now() + 25 * 3600_000);
    const fsInfo = statfsSync(process.env.CDN_RELEASES_DIR!);
    process.env.CDN_UPLOAD_MIN_FREE_BYTES = String(fsInfo.bavail * fsInfo.bsize - 1.5 * GIB);
    const gig = (id: string) => begin({ kind: "release", clientVersion: "1.17.2.1", id, files: [{ path: `${L}/big.bundle`, size: GIB, sha256: sha("x") }] }, 1);
    check(gig("big-1").status === 200, "first 1 GiB upload fits");
    check(gig("big-2").status === 507, "second doesn't, counting the first's outstanding bytes");
    delete process.env.CDN_UPLOAD_MIN_FREE_BYTES;
    expireSessions(Date.now() + 25 * 3600_000);

    // Two sessions racing for the same base platform.
    const win = { [`StandaloneWindows64/catalog_1.17.2.1.bin`]: "W", [`StandaloneWindows64/catalog_1.17.2.1.hash`]: HASH, [`StandaloneWindows64/content_state.bin`]: "S", [`StandaloneWindows64/packs.json`]: JSON.stringify({ contentVersion: CV, packs: [] }) };
    const x: any = begin({ kind: "base", clientVersion: "1.17.2.1", files: declare(win) }, 1);
    const y: any = begin({ kind: "base", clientVersion: "1.17.2.1", files: declare(win) }, 1);
    send(x.json.session, 1, win); send(y.json.session, 1, win);
    const before = JSON.stringify(loadRelease(process.env.CDN_RELEASES_DIR!, "client-1.17.2.1"));
    const [cx, cy]: any[] = await Promise.all([commit(x.json.session, 1, "a"), commit(y.json.session, 1, "b")]);
    const after = loadRelease(process.env.CDN_RELEASES_DIR!, "client-1.17.2.1")!;
    check([cx.status, cy.status].sort().join() === "200,409" && Object.keys(after.platforms!).length === 2 && before !== JSON.stringify(after), `racing commits: one wins, one 409 (${cx.status}, ${cy.status})`);
    check(sessions().length === 0, "both sessions cleaned up");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    finish();
}
