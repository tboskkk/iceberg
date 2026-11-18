#!/usr/bin/env bun
// Uploads CDN content to an iceberg web API over /cdn-upload/* (see
// web-api/src/routes/cdnUpload.ts). The token comes from the environment
// only, so it stays out of shell history and the process list:
//
//   ICEBERG_UPLOAD_TOKEN=icb_... bun tools/cdn-upload.ts <server> base <clientVersion> <folder>
//   ICEBERG_UPLOAD_TOKEN=icb_... bun tools/cdn-upload.ts <server> release <clientVersion> <id> <folder>
//
// <folder> holds one folder per Unity platform (StandaloneLinux64, ...). A
// base adds content_state.bin and packs.json to each. Interrupted? Run the
// same command again: it resumes the session named in <folder>/.iceberg-upload-session.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const CHUNK = 50 * 1024 * 1024;
const SESSION_FILE = ".iceberg-upload-session";
const usage = "usage: cdn-upload.ts <server-url> base <clientVersion> <folder>\n       cdn-upload.ts <server-url> release <clientVersion> <id> <folder>\n(token in ICEBERG_UPLOAD_TOKEN)";
const die = (msg: string): never => { console.error(msg); process.exit(1); };

const [server, kind, clientVersion, ...rest] = process.argv.slice(2);
if (!server || (kind !== "base" && kind !== "release") || !clientVersion) die(usage);
const id = kind === "release" ? rest[0] : undefined;
const folder = kind === "release" ? rest[1] : rest[0];
if (!folder || (kind === "release" && !id) || !existsSync(folder) || !statSync(folder).isDirectory()) die(usage);
const token = process.env.ICEBERG_UPLOAD_TOKEN ?? "";
if (!token) die("set ICEBERG_UPLOAD_TOKEN to an upload token from the panel's CDN page");
const base = server!.replace(/\/+$/, "");
const auth = { Authorization: `Bearer ${token}` };

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const r = await fetch(base + path, { method, headers: { ...auth, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json: any = null;
    try { json = await r.json(); } catch { /* empty */ }
    return { status: r.status, json };
}
const failed = (what: string, r: { status: number; json: any }): never => die(`${what} failed: HTTP ${r.status}${r.json?.error ? ` ${r.json.error}` : ""}`);

function walk(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p)); else out.push(p);
    }
    return out;
}

async function sha256(path: string): Promise<string> {
    const h = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) h.update(chunk);
    return h.digest("hex");
}

const sessionPath = join(folder!, SESSION_FILE);
const files = walk(folder!).filter((p) => p !== sessionPath).map((p) => ({ abs: p, path: relative(folder!, p).split(sep).join("/"), size: statSync(p).size }));
console.error(`hashing ${files.length} files...`);
const declared = [];
for (const f of files) declared.push({ path: f.path, size: f.size, sha256: await sha256(f.abs) });

// Resume the saved session if the server still has it, else begin a new one.
let session = existsSync(sessionPath) ? readFileSync(sessionPath, "utf8").trim() : "";
let st = session ? await call("GET", `/cdn-upload/${session}`) : { status: 404, json: null };
if (st.status === 401) failed("auth", st);
if (st.status !== 200) {
    const b = await call("POST", "/cdn-upload/begin", { kind, clientVersion, ...(id ? { id } : {}), files: declared });
    if (b.status !== 200) failed("begin", b);
    session = b.json.session;
    writeFileSync(sessionPath, session);
    st = await call("GET", `/cdn-upload/${session}`);
    if (st.status !== 200) failed("status", st);
} else console.error(`resuming upload ${session}`);

const received = new Map<string, number>(st.json.files.map((f: any) => [f.path, f.received]));
let sent = 0;
for (const f of files) {
    let at = received.get(f.path) ?? 0;
    while (at < f.size) {
        const end = Math.min(at + CHUNK, f.size) - 1;
        let ok = false, moved = false;
        let last: { status: number; json: any } = { status: 0, json: null };
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
            try {
                const r = await fetch(`${base}/cdn-upload/${session}/${f.path}`, {
                    method: "PUT", body: Bun.file(f.abs).slice(at, end + 1),
                    headers: { ...auth, "Content-Type": "application/octet-stream", "Content-Range": `bytes ${at}-${end}/${f.size}` },
                });
                let json: any = null;
                try { json = await r.json(); } catch { /* empty */ }
                last = { status: r.status, json };
                ok = r.status === 200;
                if (r.status === 401 || r.status === 404) break;
                if (r.status === 409) { // the server has a different offset: pick up from there
                    const s2 = await call("GET", `/cdn-upload/${session}`);
                    const now = s2.json?.files?.find((x: any) => x.path === f.path)?.received;
                    if (typeof now === "number" && now !== at) { at = now; moved = true; break; }
                }
            } catch (e) { last = { status: 0, json: { error: (e as Error).message } }; }
        }
        if (moved) continue;
        if (!ok) failed(`upload of ${f.path}`, last);
        sent += end + 1 - at;
        at = end + 1;
    }
}
console.error(`sent ${sent} bytes, committing...`);
const c = await call("POST", `/cdn-upload/${session}/commit`);
if (c.status !== 409) rmSync(sessionPath, { force: true }); // 409: files still missing, keep it to resume
if (c.status !== 200) failed("commit", c);
console.log(JSON.stringify(c.json));
