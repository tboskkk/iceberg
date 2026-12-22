// Public CDN routes for base content: a release serves its own files and
// falls back to its base, bases are served with the switch off, private
// files never leave, and iceberg.json lists the version's required packs.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker, startWebApi } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "cdn-base-routes-"));
const releases = join(root, "releases");
mkdirSync(releases);
const api = await startWebApi({ env: { CDN_RELEASES_DIR: releases } });
// This process writes to the server's own database and releases folder.
process.env.ICEBERG_DB_PATH = api.dbPath;
process.env.CDN_RELEASES_DIR = releases;
const { importBaseDir, importReleaseDir, setRequiredPacks, getRequiredPacks } = await import("../cdn-server/src/services/cdnConfig.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const L = "StandaloneLinux64";
const b = join(root, "base");
put(b, `${L}/catalog_1.17.2.1.bin`, "BASE-CATALOG"); put(b, `${L}/catalog_1.17.2.1.hash`, HASH);
put(b, `${L}/a.bundle`, "BASE-A"); put(b, `${L}/b.bundle`, "BASE-B");
put(b, `${L}/content_state.bin`, "STATE");
put(b, `${L}/packs.json`, JSON.stringify({ contentVersion: CV, packs: [{ label: "pack:homescreen", bytes: 6 }, { label: "pack:pirateparty", bytes: 6 }] }));
const u = join(root, "upd");
put(u, `${L}/catalog_1.17.2.1.bin`, "UPD-CATALOG"); put(u, `${L}/catalog_1.17.2.1.hash`, HASH);
put(u, `${L}/b.bundle`, "UPD-B"); put(u, `${L}/c.bundle`, "UPD-C");
const o = join(root, "off");
put(o, `Android/catalog_1.17.0.bin`, "OFF-CATALOG"); put(o, `Android/catalog_1.17.0.hash`, HASH); put(o, `Android/x.bundle`, "X");

const get = (path: string) => fetch(api.base + path);
const body = async (path: string) => { const r = await get(path); return { status: r.status, text: await r.text(), cache: r.headers.get("cache-control") ?? "" }; };
const empty404 = async (path: string) => { const r = await body(path); return r.status === 404 && r.text === ""; };

try {
    check(importBaseDir(b, "1.17.2.1").status === 200 && importReleaseDir(u, "upd-1").status === 200 && importReleaseDir(o, "off-1").status === 200, "setup: base, release on it, Offline release");

    check((await body(`/cdn.disney.io/upd-1/${L}/a.bundle`)).text === "BASE-A", "a file the release lacks comes from its base");
    check((await body(`/cdn.disney.io/upd-1/${L}/b.bundle`)).text === "UPD-B", "a file the release has comes from the release");
    check((await body(`/cdn.disney.io/upd-1/${L}/catalog_1.17.2.1.bin`)).text === "UPD-CATALOG", "the release's own catalog wins");
    check((await body(`/cdn.disney.io/upd-1/${L}/c.bundle`)).text === "UPD-C", "a new release bundle is served");
    const viaBase = await body(`/cdn.disney.io/client-1.17.2.1/${L}/a.bundle`);
    check(viaBase.status === 200 && viaBase.text === "BASE-A", "base files are served while the CDN switch is off");
    check(await empty404(`/cdn.disney.io/client-1.17.2.1/${L}/c.bundle`), "a base never falls through to a release");
    for (const f of ["content_state.bin", "packs.json"]) {
        check(await empty404(`/cdn.disney.io/client-1.17.2.1/${L}/${f}`) && await empty404(`/cdn.disney.io/upd-1/${L}/${f}`), `${f} is never served publicly`);
    }
    check(await empty404(`/cdn.disney.io/off-1/Android/a.bundle`), "an Offline release has no fall-through");
    check((await body(`/cdn.disney.io/off-1/Android/x.bundle`)).text === "X", "an Offline release still serves its files");

    let r = await body(`/cdn.disney.io/upd-1/iceberg.json`);
    check(r.status === 200 && JSON.parse(r.text).required.length === 0 && r.cache.includes("no-store"), `iceberg.json with nothing required (${r.status} ${r.text})`);
    check(setRequiredPacks("1.17.2.1", ["pack:pirateparty", "pack:homescreen", "pack:homescreen"]).ok, "required packs set");
    check(getRequiredPacks("1.17.2.1").join() === "pack:homescreen,pack:pirateparty", "stored deduped and sorted");
    r = await body(`/cdn.disney.io/upd-1/iceberg.json`);
    check(r.text === JSON.stringify({ required: ["pack:homescreen", "pack:pirateparty"] }) && r.cache.includes("no-store"), "a release's iceberg.json lists its base's required packs");
    r = await body(`/cdn.disney.io/client-1.17.2.1/iceberg.json`);
    check(r.text === JSON.stringify({ required: ["pack:homescreen", "pack:pirateparty"] }), "the base's iceberg.json too");
    check(JSON.parse((await body(`/cdn.disney.io/off-1/iceberg.json`)).text).required.length === 0, "an Offline release answers no required packs");
    check(await empty404(`/cdn.disney.io/nope/iceberg.json`) && await empty404(`/cdn.disney.io/..%2Fx/iceberg.json`), "unknown id: empty 404");
    check(!setRequiredPacks("1.17.2.1", ["pack:clothing"]).ok && !setRequiredPacks("9.9.9.9", ["pack:homescreen"]).ok, "labels must be in the base's packs.json");
    check(setRequiredPacks("1.17.2.1", []).ok && getRequiredPacks("1.17.2.1").length === 0, "an empty list clears them");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    await api.stop();
    finish(api.logs());
}
