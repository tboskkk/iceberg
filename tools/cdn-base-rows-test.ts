// Online rows: importing base content creates a directory row per new
// platform (never edits one), releases record the base they sit on, a row
// can't name a base as its release, and the panel's row editor can't add or
// drop the online flag.
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "cdn-base-rows-"));
process.env.ICEBERG_DB_PATH = join(root, "db.sqlite");
process.env.CDN_RELEASES_DIR = join(root, "releases");
mkdirSync(process.env.CDN_RELEASES_DIR);
const cfgMod = await import("../cdn-server/src/services/cdnConfig.ts");
const { importBaseDir, importReleaseDir, getCdnConfig, setCdnConfig, validateCdnConfigWithReleases, mergeModes } = cfgMod;
const { buildCdnFiles } = await import("../cdn-server/src/services/cdnManifest.ts");
const { loadRelease } = await import("../cdn-server/src/services/cdnReleases.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const CV2 = "a".repeat(40);
const HASH = "0123456789abcdef0123456789abcdef";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
let n = 0;
function base(platform: string, version: string, cv = CV): string {
    const dir = join(root, `src-${++n}`);
    put(dir, `${platform}/catalog_${version}.bin`, "C");
    put(dir, `${platform}/catalog_${version}.hash`, HASH);
    put(dir, `${platform}/a.bundle`, "A");
    put(dir, `${platform}/content_state.bin`, "S");
    put(dir, `${platform}/packs.json`, JSON.stringify({ contentVersion: cv, packs: [{ label: "pack:homescreen", bytes: 1 }] }));
    return dir;
}
function release(platform: string, version: string): string {
    const dir = join(root, `rel-${++n}`);
    put(dir, `${platform}/catalog_${version}.bin`, "C2");
    put(dir, `${platform}/catalog_${version}.hash`, HASH);
    put(dir, `${platform}/b.bundle`, "B");
    return dir;
}
const rowsOf = (v: string) => getCdnConfig().entries.filter((e) => e.client === v);

try {
    let r: any = importBaseDir(base("StandaloneLinux64", "1.17.2.1"), "1.17.2.1", "upload:tyler-laptop");
    check(r.status === 200 && r.json.rowsCreated.join() === "standalonelinux64", `base import creates the row (${JSON.stringify(r.json).slice(0, 120)})`);
    let rows = rowsOf("1.17.2.1");
    check(rows.length === 1 && rows[0]!.platform === "standalonelinux64" && rows[0]!.contentVersion === CV && rows[0]!.mode === "online" && !rows[0]!.release, "row: platform, content version from packs.json, online, no release");
    check(getCdnConfig().enabled === false && getCdnConfig().setBy === "upload:tyler-laptop", "the CDN stays off; setBy names the upload");

    // A hand-made online row for windows exists before its base platform arrives: left as is.
    const cfg = getCdnConfig();
    setCdnConfig({ ...cfg, entries: [...cfg.entries, { client: "1.17.2.1", platform: "standalonewindows64", contentVersion: CV2, mode: "online" }] });
    r = importBaseDir(base("StandaloneWindows64", "1.17.2.1"), "1.17.2.1");
    rows = rowsOf("1.17.2.1");
    check(r.status === 200 && r.json.rowsCreated.length === 0 && rows.find((e) => e.platform === "standalonewindows64")?.contentVersion === CV2, "an existing row is never edited");

    // Offline version: a row without mode exists → base refused, nothing imported.
    setCdnConfig({ ...getCdnConfig(), entries: [...getCdnConfig().entries, { client: "1.17.3.1", platform: "android", contentVersion: CV }] });
    r = importBaseDir(base("Android", "1.17.3.1"), "1.17.3.1");
    check(r.status === 409 && loadRelease(process.env.CDN_RELEASES_DIR!, "client-1.17.3.1") === null, `base for an Offline/embedded version is refused (${r.status})`);
    r = importBaseDir(base("Android", "1.17.2"), "1.17.2");
    check(r.status === 400, "bad base version is 400");
    r = importBaseDir(base("StandaloneLinux64", "1.17.2.1"), "1.17.2.1");
    check(r.status === 409, "same platform twice is 409");

    // Releases.
    r = importReleaseDir(release("StandaloneLinux64", "1.17.2.1"), "upd-1");
    check(r.status === 200 && r.json.release.base === "1.17.2.1" && loadRelease(process.env.CDN_RELEASES_DIR!, "upd-1")?.base === "1.17.2.1", "a release on a version with a base records it");
    setCdnConfig({ ...getCdnConfig(), entries: [...getCdnConfig().entries, { client: "1.18.0.1", platform: "android", contentVersion: CV, mode: "online" }] });
    r = importReleaseDir(release("Android", "1.18.0.1"), "upd-2");
    check(r.status === 409 && /base/.test(r.json.error) && !existsSync(join(process.env.CDN_RELEASES_DIR!, "upd-2")), "a release for an online version without base is refused and removed");
    r = importReleaseDir(release("Android", "1.17.0"), "off-1");
    check(r.status === 200 && r.json.release.base === undefined, "an Offline release imports without base");
    r = importReleaseDir(release("Android", "1.17.0"), "off-2", "1.17.1");
    check(r.status === 400 && !existsSync(join(process.env.CDN_RELEASES_DIR!, "off-2")), "declared version must match the catalog");
    r = importReleaseDir(release("Android", "1.17.0"), "off-1");
    check(r.status === 409, "a taken id is 409");
    r = importReleaseDir(release("Android", "1.17.0"), "client-9");
    check(r.status === 400, "client- ids are refused for releases");

    // Rows can't name a base.
    const bad = { enabled: false, entries: [{ client: "1.17.2.1", platform: "standalonelinux64", contentVersion: CV, release: "client-1.17.2.1" }] };
    const v = validateCdnConfigWithReleases(bad);
    check(!v.ok && /base/.test((v as any).error), "a row naming a base as its release is refused");

    // mergeModes: the stored online flag survives a save, and a save can't add one.
    const current = getCdnConfig();
    const saved = { enabled: false, entries: current.entries.map(({ mode, ...e }) => e) };
    const vv = validateCdnConfigWithReleases(saved);
    check(vv.ok, "a save body without mode validates");
    const merged = mergeModes((vv as any).config, current);
    check(merged.entries.filter((e) => e.mode === "online").length === current.entries.filter((e) => e.mode === "online").length, "mergeModes keeps the online flag");
    const forged = { ...current, entries: current.entries.map((e) => ({ ...e, mode: "online" as const })) };
    const m2 = mergeModes(forged, current);
    check(m2.entries.find((e) => e.client === "1.17.3.1")?.mode === undefined, "mergeModes doesn't add online to an Offline row");

    // The directory body ignores mode.
    const plain = { enabled: true, entries: [{ client: "1.17.2.1", platform: "standalonelinux64" as const, contentVersion: CV }], setAt: "2026-11-17T00:00:00.000Z" };
    const withMode = { ...plain, entries: [{ ...plain.entries[0]!, mode: "online" as const }] };
    check(buildCdnFiles(plain, "https://x").directory === buildCdnFiles(withMode, "https://x").directory, "directory bytes don't change with mode");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    finish();
}
