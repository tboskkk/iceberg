// CDN base content: an Online client version's full remote content, stored as
// release client-<version> with two private files per platform (the
// Addressables content state and packs.json) that are never served publicly.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker } from "./lib/harness.ts";
import { importBase, importRelease, privateFilePath, readPacks, releaseFilePath, baseIdFor } from "../cdn-server/src/services/cdnReleases.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "cdn-base-"));
const releases = join(root, "releases");
mkdirSync(releases);
const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };

interface Over { version?: string; noState?: boolean; noPacks?: boolean; packs?: unknown; extra?: string }
let n = 0;
function fakeBase(platform: string, over: Over = {}): string {
    const dir = join(root, `src-${++n}`);
    const v = over.version ?? "1.17.2.1";
    put(dir, `${platform}/catalog_${v}.bin`, `CATALOG-${platform}`);
    put(dir, `${platform}/catalog_${v}.hash`, HASH);
    put(dir, `${platform}/a.bundle`, "A");
    put(dir, `${platform}/b.bundle`, "B");
    if (!over.noState) put(dir, `${platform}/content_state.bin`, "STATE");
    if (!over.noPacks) put(dir, `${platform}/packs.json`, JSON.stringify(over.packs ?? { contentVersion: CV, packs: [{ label: "pack:homescreen", bytes: 10 }] }));
    if (over.extra) put(dir, `${platform}/${over.extra}`, "x");
    return dir;
}
const releaseJson = () => readFileSync(join(releases, "client-1.17.2.1", "release.json"), "utf8");
const noTmp = () => !readdirSync(releases).some((f) => f.startsWith(".tmp") || f.startsWith(".add"));

try {
    check(baseIdFor("1.17.2.1") === "client-1.17.2.1", "base id is client-<version>");

    const { release, added } = importBase(fakeBase("StandaloneLinux64"), releases, "1.17.2.1");
    check(release.id === "client-1.17.2.1" && release.kind === "base" && release.clientVersion === "1.17.2.1", "base id, kind and version");
    check(added.join() === "StandaloneLinux64", "added lists the new platform");
    check(Object.keys(release.files).sort().join() === "StandaloneLinux64/a.bundle,StandaloneLinux64/b.bundle,StandaloneLinux64/catalog_1.17.2.1.bin,StandaloneLinux64/catalog_1.17.2.1.hash", "public files: catalog, hash, bundles only");
    check(releaseFilePath(releases, "client-1.17.2.1", "StandaloneLinux64/content_state.bin") === null && releaseFilePath(releases, "client-1.17.2.1", "StandaloneLinux64/packs.json") === null, "private files never resolve publicly");
    const sp = privateFilePath(releases, "client-1.17.2.1", "StandaloneLinux64/content_state.bin");
    check(sp !== null && readFileSync(sp, "utf8") === "STATE", "content state reachable through privateFilePath");
    check(privateFilePath(releases, "client-1.17.2.1", "StandaloneLinux64/a.bundle") === null && privateFilePath(releases, "client-1.17.2.1", "../release.json") === null, "privateFilePath lists only private files");
    check(readPacks(releases, "1.17.2.1", "StandaloneLinux64")?.packs[0]?.label === "pack:homescreen", "packs.json readable");
    check(readPacks(releases, "1.17.2.1", "Android") === null && readPacks(releases, "9.9.9.9", "StandaloneLinux64") === null, "missing packs read as null");

    const r2 = importBase(fakeBase("StandaloneWindows64"), releases, "1.17.2.1");
    check(r2.added.join() === "StandaloneWindows64" && Object.keys(r2.release.platforms!).sort().join() === "StandaloneLinux64,StandaloneWindows64", "a second upload adds a platform, keeps the first");
    check(releaseFilePath(releases, "client-1.17.2.1", "StandaloneLinux64/a.bundle") !== null && releaseFilePath(releases, "client-1.17.2.1", "StandaloneWindows64/a.bundle") !== null, "both platforms' files are served");

    const before = releaseJson();
    const refusals: [string, () => unknown, RegExp][] = [
        ["same platform again", () => importBase(fakeBase("StandaloneLinux64"), releases, "1.17.2.1"), /already has StandaloneLinux64/],
        ["3-part version", () => importBase(fakeBase("Android", { version: "1.17.2" }), releases, "1.17.2"), /4/],
        ["leading zero", () => importBase(fakeBase("Android", { version: "1.017.2.1" }), releases, "1.017.2.1"), /version/],
        ["catalog version mismatch", () => importBase(fakeBase("Android", { version: "1.17.2.0" }), releases, "1.17.2.1"), /catalog/],
        ["missing content_state.bin", () => importBase(fakeBase("Android", { noState: true }), releases, "1.17.2.1"), /content_state/],
        ["missing packs.json", () => importBase(fakeBase("Android", { noPacks: true }), releases, "1.17.2.1"), /packs\.json/],
        ["bad pack label", () => importBase(fakeBase("Android", { packs: { contentVersion: CV, packs: [{ label: "Pack:X", bytes: 1 }] } }), releases, "1.17.2.1"), /label/],
        ["bad contentVersion", () => importBase(fakeBase("Android", { packs: { contentVersion: "nope", packs: [] } }), releases, "1.17.2.1"), /contentVersion/],
        ["contentVersion differs from the stored platforms", () => importBase(fakeBase("Android", { packs: { contentVersion: "f".repeat(40), packs: [] } }), releases, "1.17.2.1"), /contentVersion/],
        ["unexpected file", () => importBase(fakeBase("Android", { extra: "notes.txt" }), releases, "1.17.2.1"), /unexpected/],
        ["unsupported platform", () => importBase(fakeBase("Amiga"), releases, "1.17.2.1"), /platform/],
    ];
    for (const [label, fn, re] of refusals) {
        let threw = "";
        try { fn(); } catch (e) { threw = String(e); }
        check(re.test(threw) && releaseJson() === before && noTmp(), `refused: ${label} (${threw.slice(0, 80)}); base unchanged`);
    }
    check(!existsSync(join(releases, "client-1.17.2")) && !existsSync(join(releases, "client-1.017.2.1")), "refused versions leave no folder");

    // Two platforms in one upload, new version.
    const both = fakeBase("Android", { version: "1.18.0.1" });
    put(both, "StandaloneLinux64/catalog_1.18.0.1.bin", "C"); put(both, "StandaloneLinux64/catalog_1.18.0.1.hash", HASH);
    put(both, "StandaloneLinux64/content_state.bin", "S"); put(both, "StandaloneLinux64/packs.json", JSON.stringify({ contentVersion: CV, packs: [] }));
    check(importBase(both, releases, "1.18.0.1").added.sort().join() === "Android,StandaloneLinux64", "one upload can carry several platforms");

    // Ordinary releases can't take the base prefix.
    const addr = join(root, "addr");
    put(addr, "Android/catalog_1.17.0.bin", "C"); put(addr, "Android/catalog_1.17.0.hash", HASH); put(addr, "Android/a.bundle", "A");
    let threw = "";
    try { importRelease(addr, releases, "client-foo"); } catch (e) { threw = String(e); }
    check(/reserved/.test(threw) && !existsSync(join(releases, "client-foo")), "release ids starting with client- are reserved for bases");
    check(importRelease(addr, releases, "plain-1").clientVersion === "1.17.0", "an Addressables release records its catalog version");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    finish();
}
