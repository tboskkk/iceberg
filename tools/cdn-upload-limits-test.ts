// /cdn-upload/* under pressure (final-review fixes): the per-token limit has
// a real one-minute window, a failing write answers 500 instead of crashing
// the web API, refused auth past the limit stops writing log rows, and begin
// refuses when the disk is too full.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { makeChecker, startWebApi } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "cdn-upload-limits-"));
const releases = join(root, "releases");
mkdirSync(releases);
const api = await startWebApi({ env: { CDN_RELEASES_DIR: releases, CDN_UPLOAD_PER_TOKEN_PER_MIN: "5", CDN_UPLOAD_AUTH_FAILS_PER_MIN: "3" } });
process.env.ICEBERG_DB_PATH = api.dbPath;
process.env.CDN_RELEASES_DIR = releases;
const { createToken } = await import("../cdn-server/src/services/cdnTokens.ts");

const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const L = "StandaloneLinux64";
const t1 = createToken("one", "boss@x.com").token, t2 = createToken("two", "boss@x.com").token;
const get = (path: string, token: string) => fetch(api.base + path, { headers: { Authorization: `Bearer ${token}` } });
const logRows = () => { const db = new Database(api.dbPath); const n = (db.query("SELECT COUNT(*) AS n FROM cdn_upload_log").get() as any).n; db.close(); return n as number; };

try {
    // Per-token limit (5/min here): the sixth is 429 with a sane Retry-After.
    const codes: number[] = [];
    let retry = "";
    for (let i = 0; i < 6; i++) { const r = await get("/cdn-upload/bases", t1); codes.push(r.status); retry = r.headers.get("retry-after") ?? retry; }
    check(codes.slice(0, 5).every((c) => c === 200) && codes[5] === 429, `sixth request in a minute is 429 (${codes.join(",")})`);
    check(/^\d+$/.test(retry) && Number(retry) >= 1 && Number(retry) <= 60, `Retry-After is a number of seconds within the minute (${retry})`);
    check((await get("/cdn-upload/bases", t2)).status === 200, "another token isn't held back");
    check(!/TimeoutNaNWarning/.test(api.logs()), "no NaN timer warning");

    // A write that throws (the target is a folder) answers 500, and the server keeps running.
    const body = { kind: "release", clientVersion: "1.17.0", id: "r1", files: [{ path: `${L}/a.bundle`, size: 3, sha256: sha("AAA") }, { path: `${L}/b.bundle`, size: 3, sha256: sha("BBB") }] };
    const b = await fetch(api.base + "/cdn-upload/begin", { method: "POST", headers: { Authorization: `Bearer ${t2}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const session = (await b.json() as any).session;
    writeFileSync(join(releases, ".uploads", session, "files", L), "not a folder"); // mkdir of the platform folder throws
    const putA = () => fetch(`${api.base}/cdn-upload/${session}/${L}/a.bundle`, { method: "PUT", headers: { Authorization: `Bearer ${t2}`, "Content-Type": "application/octet-stream", "Content-Range": "bytes 0-2/3" }, body: "AAA" });
    let r = await putA().catch(() => null);
    check(r?.status === 500, `a failing write is 500 (${r?.status})`);
    check((await get("/cdn-upload/bases", t2)).status === 200, "the web API is still up");
    r = await putA().catch(() => null);
    check(r?.status === 500, `the same file isn't stuck at 409 afterwards (${r?.status})`);

    // Failed auth past the limit (3 here) stops adding log rows.
    for (let i = 0; i < 3; i++) await get("/cdn-upload/bases", "icb_" + "1".repeat(64));
    const before = logRows();
    for (let i = 0; i < 10; i++) await get("/cdn-upload/bases", "icb_" + "1".repeat(64));
    check(logRows() <= before + 1, `refused auth past the limit adds at most one row (${logRows() - before})`);

    // Disk too full: begin refuses before writing anything.
    await api.restart({ CDN_RELEASES_DIR: releases, CDN_UPLOAD_MIN_FREE_BYTES: String(2 ** 52) });
    const full = await fetch(api.base + "/cdn-upload/begin", { method: "POST", headers: { Authorization: `Bearer ${t1}`, "Content-Type": "application/json" }, body: JSON.stringify({ ...body, id: "r2" }) });
    check(full.status === 507, `begin with too little free disk is 507 (${full.status})`);
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    await api.stop();
    finish(api.logs());
}
