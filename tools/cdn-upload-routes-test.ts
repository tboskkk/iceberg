// The /cdn-upload/* HTTP API on a throwaway web API: bearer tokens, chunked
// PUTs that resume after a dropped connection, commit, the content-state
// download, revocation mid-upload, failed-auth limits, and the token never
// reaching the logs.
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { makeChecker, startWebApi } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "cdn-upload-routes-"));
const releases = join(root, "releases");
mkdirSync(releases);
const api = await startWebApi({ env: { CDN_RELEASES_DIR: releases } });
process.env.ICEBERG_DB_PATH = api.dbPath;
process.env.CDN_RELEASES_DIR = releases;
const { createToken, revokeToken, recentUploads } = await import("../cdn-server/src/services/cdnTokens.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const L = "StandaloneLinux64";
const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const files = (v: string, extra: Record<string, string> = {}): Record<string, string> => ({
    [`${L}/catalog_${v}.bin`]: "CATALOG", [`${L}/catalog_${v}.hash`]: HASH, [`${L}/a.bundle`]: "A".repeat(3000),
    [`${L}/content_state.bin`]: "STATE-BYTES", [`${L}/packs.json`]: JSON.stringify({ contentVersion: CV, packs: [] }), ...extra,
});
const declare = (f: Record<string, string>) => Object.entries(f).map(([path, body]) => ({ path, size: body.length, sha256: sha(body) }));

const t1 = createToken("laptop", "boss@x.com");
const auth = (token = t1.token) => ({ Authorization: `Bearer ${token}` });
const call = async (method: string, path: string, opts: { token?: string | null; json?: unknown; body?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(opts.token === null ? {} : auth(opts.token)), ...(opts.headers ?? {}) };
    let body: string | undefined = opts.body;
    if (opts.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts.json); }
    const r = await fetch(api.base + path, { method, headers, body });
    const text = await r.text();
    let json: any = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, cache: r.headers.get("cache-control") ?? "" };
};
const put = (session: string, path: string, body: string, start: number, total: number, token?: string) =>
    call("PUT", `/cdn-upload/${session}/${path}`, { token, body, headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes ${start}-${start + body.length - 1}/${total}` } });
const sendAll = async (session: string, f: Record<string, string>) => { for (const [p, b] of Object.entries(f)) await put(session, p, b, 0, b.length); };

// Raw socket: headers for `declared` bytes, then only `sent` of them, then
// hang up after a moment. Resolves with whatever the server answered.
function partialPut(path: string, range: string, declared: number, sent: string): Promise<string> {
    const url = new URL(api.base);
    return new Promise((resolve) => {
        let got = "";
        const s = connect(Number(url.port), url.hostname, () => {
            s.write(`PUT ${path} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${t1.token}\r\nContent-Type: application/octet-stream\r\nContent-Range: ${range}\r\nContent-Length: ${declared}\r\n\r\n${sent}`);
            setTimeout(() => { s.destroy(); resolve(got); }, 300);
        });
        s.on("data", (d) => { got += d.toString(); });
        s.on("error", () => resolve(got));
    });
}

try {
    for (const [m, p] of [["POST", "/cdn-upload/begin"], ["GET", "/cdn-upload/bases"], ["GET", `/cdn-upload/state/1.17.2.1/${L}`], ["GET", `/cdn-upload/${"0".repeat(32)}`]] as const) {
        const r = await call(m, p, { token: null, json: m === "POST" ? {} : undefined });
        check(r.status === 401, `${m} ${p} without a token is 401 (${r.status})`);
    }
    check((await call("GET", "/cdn-upload/bases", { token: "icb_" + "0".repeat(64) })).status === 401, "an unknown token is 401");

    // A full base upload, big enough that the begin body passes 100 KB.
    const f = files("1.17.2.1");
    const many: Record<string, string> = {};
    for (let i = 0; i < 1200; i++) many[`${L}/pad-${String(i).padStart(4, "0")}.bundle`] = `p${i}`;
    let r = await call("POST", "/cdn-upload/begin", { json: { kind: "base", clientVersion: "1.17.2.1", files: declare({ ...f, ...many }) } });
    check(r.status === 200 && /^[0-9a-f]{32}$/.test(r.json?.session) && r.cache.includes("no-store"), `begin with 1205 files (${r.status} ${r.text.slice(0, 80)})`);
    const s1 = r.json?.session;
    const A = f[`${L}/a.bundle`]!;
    r = await put(s1, `${L}/a.bundle`, A.slice(0, 1000), 0, 3000);
    check(r.status === 200 && r.json?.received === 1000, "first chunk");
    // Dropped connection mid-chunk: nothing of it counts.
    await partialPut(`/cdn-upload/${s1}/${L}/a.bundle`, "bytes 1000-1999/3000", 1000, A.slice(1000, 1500));
    let got = -1;
    for (let i = 0; i < 50; i++) { got = (await call("GET", `/cdn-upload/${s1}`)).json?.files?.find((x: any) => x.path === `${L}/a.bundle`)?.received ?? -1; if (got === 1000) break; await Bun.sleep(100); }
    check(got === 1000, `after a dropped chunk, received is back at the last whole chunk (${got})`);
    r = await put(s1, `${L}/a.bundle`, A.slice(1000, 2000), 1000, 3000);
    check(r.status === 200 && r.json?.received === 2000, `the resumed chunk at that offset succeeds (${r.status} ${r.text.slice(0, 80)})`);
    const big = await partialPut(`/cdn-upload/${s1}/${L}/a.bundle`, `bytes 2000-${2000 + 52428800}/3000`, 52428801, "x");
    check(/^HTTP\/1\.1 413/.test(big), `a declared chunk over 50 MiB is 413 before the body is read (${big.slice(0, 20)})`);
    r = await call("PUT", `/cdn-upload/${s1}/${L}/a.bundle`, { body: A.slice(2000), headers: { "Content-Type": "application/octet-stream" } });
    check(r.status === 400, "no Content-Range is 400");
    r = await put(s1, `${L}/a.bundle`, A.slice(2000), 2000, 3000);
    check(r.status === 200 && r.json?.received === 3000, "last chunk");
    const rest = { ...f, ...many }; delete rest[`${L}/a.bundle`];
    await sendAll(s1, rest);
    r = await call("POST", `/cdn-upload/${s1}/commit`);
    check(r.status === 200 && r.json?.rowsCreated?.join() === "standalonelinux64", `commit (${r.status} ${r.text.slice(0, 100)})`);
    check((await fetch(`${api.base}/cdn.disney.io/client-1.17.2.1/${L}/a.bundle`).then((x) => x.text())) === A, "the base is served");

    r = await call("GET", "/cdn-upload/bases");
    check(r.status === 200 && r.json?.bases?.[0]?.clientVersion === "1.17.2.1" && r.json.bases[0].platforms.join() === L, "bases lists it");
    const state = await fetch(`${api.base}/cdn-upload/state/1.17.2.1/${L}`, { headers: auth() });
    check(state.status === 200 && (await state.text()) === "STATE-BYTES" && (state.headers.get("content-type") ?? "").includes("octet-stream"), "a token holder downloads the content state");
    check((await call("GET", `/cdn-upload/state/1.17.2.1/Android`)).status === 404 && (await call("GET", `/cdn-upload/state/9.9.9.9/${L}`)).status === 404, "unknown state is 404");
    const pub = await fetch(`${api.base}/cdn.disney.io/client-1.17.2.1/${L}/content_state.bin`);
    check(pub.status === 404 && (await pub.text()) === "", "the content state is never public");

    // Revoked mid-upload: chunks and commit stop, nothing imported.
    const t2 = createToken("shinon", "boss@x.com");
    const rel = { [`${L}/catalog_1.17.2.1.bin`]: "NEW", [`${L}/catalog_1.17.2.1.hash`]: HASH, [`${L}/b.bundle`]: "BBBB" };
    r = await call("POST", "/cdn-upload/begin", { token: t2.token, json: { kind: "release", clientVersion: "1.17.2.1", id: "upd-1", files: declare(rel) } });
    const s2 = r.json?.session;
    await put(s2, `${L}/catalog_1.17.2.1.bin`, "NEW", 0, 3, t2.token);
    revokeToken(t2.id);
    check((await put(s2, `${L}/b.bundle`, "BBBB", 0, 4, t2.token)).status === 401, "a revoked token's next chunk is 401");
    check((await call("POST", `/cdn-upload/${s2}/commit`, { token: t2.token })).status === 401, "and its commit is 401");
    check((await fetch(`${api.base}/cdn.disney.io/upd-1/iceberg.json`)).status === 404, "nothing imported");
    check((await call("GET", `/cdn-upload/${s2}`)).status === 404, "another token can't see that session");

    // The log, and the token never printed.
    const log = recentUploads(200);
    check(["begin", "commit", "state"].every((a) => log.some((e: any) => e.action === a && e.label === "laptop" && e.result === "ok")), "uses are logged with the token's label");
    check(log.some((e: any) => e.action === "commit" && /1205 files/.test(e.detail ?? "")), "commit logs a summary");
    check(log.some((e: any) => e.action === "chunk" && e.result === "refused") && log.filter((e: any) => e.action === "chunk").length < 20, "refused chunks are logged, accepted ones aren't one by one");
    check(log.some((e: any) => e.action === "auth" && e.result === "refused"), "refused auth is logged");

    // Failed auth from one address: 429 after 20 in a minute.
    const codes: number[] = [];
    for (let i = 0; i < 22; i++) codes.push((await call("GET", "/cdn-upload/bases", { token: "icb_" + i.toString(16).padStart(64, "0") })).status);
    // Earlier refusals in this test count too, so only the tail is certain.
    check(codes.at(-1) === 429 && codes.filter((c) => c === 401).length <= 20, `bad tokens get 429 past 20 per minute (${codes.join(",")})`);
    check((await call("GET", "/cdn-upload/bases")).status === 200, "a valid token still works from that address");

    const logs = api.logs();
    check(!logs.includes(t1.token) && !logs.includes(t1.token.slice(4)) && !logs.includes(t2.token.slice(4)), "no token in the server output");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    await api.stop();
    finish(api.logs());
}
