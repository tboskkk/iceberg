// CORS for WebGL clients on another domain: off by default, only the origins
// in CORS_ORIGINS, preflights answered before login, uploads left out, and
// WebGL content releases imported and served.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker, startCdnServer, startWebApi } from "./lib/harness.ts";
import { parseOrigins } from "../web-api/src/middleware/cors.ts";

const { check, finish } = makeChecker();
const PLAY = "https://play.example.com";
const EVIL = "https://play.example.com.evil.test";

check([...parseOrigins(` ${PLAY}/ , http://localhost:8000,,*,ftp://a.b,https://a.b/path,nonsense,https://u:p@a.b `)].join() === `${PLAY},http://localhost:8000`, "only plain http(s) origins are accepted, never *");
check(parseOrigins(undefined).size === 0, "unset means none");
check(await Bun.file(new URL("../web-api/src/middleware/cors.ts", import.meta.url)).text() === await Bun.file(new URL("../cdn-server/src/middleware/cors.ts", import.meta.url)).text(), "both servers have the same cors.ts");

const root = mkdtempSync(join(tmpdir(), "cors-"));
const releases = join(root, "releases");
mkdirSync(releases);
const preflight = (url: string, origin: string, headers = "authorization,content-type,x-encryption-key-id") =>
    fetch(url, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": headers } });
const allowed = (r: Response) => r.headers.get("access-control-allow-origin");

const env = { CORS_ORIGINS: PLAY };
const api = await startWebApi({ env });
const cdn = await startCdnServer({ env: { ...env, CDN_RELEASES_DIR: releases } });
const plain = await startWebApi({});
process.env.CDN_RELEASES_DIR = releases;
const { importBaseDir } = await import("../cdn-server/src/services/cdnConfig.ts");
try {
    const path = "/player/v1/";
    let r = await preflight(api.base + path, PLAY);
    check(r.status === 204 && allowed(r) === PLAY, "web API: a listed origin's preflight passes without a login");
    check(r.headers.get("access-control-allow-headers") === "authorization,content-type,x-encryption-key-id" && /\bPUT\b/.test(r.headers.get("access-control-allow-methods") ?? ""), "the preflight allows the login and encryption headers, and PUT");
    check(!r.headers.has("access-control-allow-credentials"), "cookies are never allowed");
    check((await preflight(api.base + path, PLAY, "bad header")).headers.get("access-control-allow-headers") === null, "a malformed header list isn't echoed");
    r = await preflight(api.base + path, EVIL);
    check(allowed(r) === null && (r.headers.get("vary") ?? "").includes("Origin"), "a look-alike origin gets nothing");
    r = await fetch(api.base + path, { headers: { Origin: PLAY } });
    check(r.status === 401 && allowed(r) === PLAY, `a refused call is still readable by the page (${r.status})`);
    r = await fetch(api.base + "/jgc/v5/client/x/api-key", { method: "POST", headers: { Origin: PLAY } });
    check(!!r.headers.get("api-key") && allowed(r) === PLAY && /\*|api-key/i.test(r.headers.get("access-control-expose-headers") ?? ""), "the page can read the api-key header");

    r = await preflight(plain.base + path, PLAY);
    check(r.status !== 204 && allowed(r) === null, "without CORS_ORIGINS nothing is allowed");

    const base = join(root, "base", "WebGL");
    mkdirSync(base, { recursive: true });
    const put = (name: string, body: string) => writeFileSync(join(base, name), body);
    put("catalog_1.22.0.1.bin", "CATALOG"); put("catalog_1.22.0.1.hash", "0123456789abcdef0123456789abcdef"); put("a.bundle", "A"); put("content_state.bin", "S");
    put("packs.json", JSON.stringify({ contentVersion: "83523013bb2d807ac74ac353d58d22876a6fee91", packs: [{ label: "pack:homescreen", bytes: 1 }] }));
    const imported: any = importBaseDir(join(root, "base"), "1.22.0.1");
    check(imported.status === 200, `a WebGL base is accepted (${JSON.stringify(imported).slice(0, 200)})`);
    r = await fetch(cdn.base + "/cdn.disney.io/client-1.22.0.1/WebGL/a.bundle", { headers: { Origin: PLAY } });
    check(r.status === 200 && await r.text() === "A" && allowed(r) === PLAY, "the CDN serves a WebGL bundle to a listed page");
    r = await fetch(cdn.base + "/cdn.disney.io/client-1.22.0.1/WebGL/a.bundle", { headers: { Origin: EVIL } });
    check(allowed(r) === null, "but not to another one");
} finally {
    await api.stop(); await cdn.stop(); await plain.stop();
}
finish();
