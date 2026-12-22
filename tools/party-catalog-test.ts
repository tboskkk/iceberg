// Party catalog: parties.json from the live release (base + updates), old calendar as fallback.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "party-catalog-"));
process.env.ICEBERG_DB_PATH = join(root, "db.sqlite");
process.env.CDN_DB_PATH = join(root, "cdn.db");
process.env.CDN_RELEASES_DIR = join(root, "releases");
mkdirSync(process.env.CDN_RELEASES_DIR);
const cfgMod = await import("../cdn-server/src/services/cdnConfig.ts");
const { importBaseDir, importReleaseDir, getCdnConfig, setCdnConfig, releasesDir } = cfgMod;
const { releaseFilePath, privateFilePath, loadRelease } = await import("../cdn-server/src/services/cdnReleases.ts");
const { parseCatalog, liveCatalog, catalogFromCalendar } = await import("../web-api/src/services/partyCatalog.ts");
const { calendar } = await import("../web-api/src/services/parties.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const party = (over: any = {}) => ({ id: 22, name: "halloween2018", displayName: "Halloween 2018", kind: "main", defaultStart: "10-01", defaultEnd: "10-24", packs: ["pack:event-halloween"], phases: [{ id: 52, name: "cutscene2", label: "Cutscene 2", defaultDay: 8 }], ...over });
const labels = new Set(["pack:event-halloween", "pack:music-events"]);
const partiesFile = (parties: unknown[], contentVersion = CV) => JSON.stringify({ version: 1, contentVersion, parties });
let n = 0;
function base(platform: string, version: string, opts: { parties?: string; packs?: string[] } = {}): string {
    const dir = join(root, `src-${++n}`);
    put(dir, `${platform}/catalog_${version}.bin`, "C");
    put(dir, `${platform}/catalog_${version}.hash`, HASH);
    put(dir, `${platform}/a.bundle`, "A");
    put(dir, `${platform}/content_state.bin`, "S");
    put(dir, `${platform}/packs.json`, JSON.stringify({ contentVersion: CV, packs: (opts.packs ?? ["pack:event-halloween", "pack:music-events"]).map((label) => ({ label, bytes: 1 })) }));
    if (opts.parties !== undefined) put(dir, `${platform}/parties.json`, opts.parties);
    return dir;
}

try {
    // parseCatalog
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    const kept = parseCatalog([party()], labels, log);
    check(kept.length === 1 && kept[0]!.phases[0]!.id === 52 && kept[0]!.packs[0] === "pack:event-halloween" && logs.length === 0, "valid entry kept intact, nothing logged");
    const drops: [string, unknown[]][] = [
        ["duplicate id", [party(), party({ name: "other" })]],
        ["duplicate name across party/phase", [party(), party({ id: 23, name: "x", phases: [{ id: 60, name: "halloween2018", label: "L", defaultDay: 1 }] })]],
        ["bad name", [party({ name: "Bad Name" })]],
        ["unknown pack label", [party({ packs: ["pack:nope"] })]],
        ["phase defaultDay < 1", [party({ phases: [{ id: 52, name: "c", label: "C", defaultDay: 0 }] })]],
        ["phase id reused by two parties", [party(), party({ id: 23, name: "other", phases: [{ id: 52, name: "c3", label: "C", defaultDay: 2 }] })]],
        ["phase id equals a party id", [party(), party({ id: 52, name: "other", phases: [] })]],
        ["bad kind", [party({ kind: "huge" })]],
        ["bad date", [party({ defaultStart: "13-40" })]],
        ["not an object", ["x"]],
    ];
    for (const [label, input] of drops) {
        logs.length = 0;
        const out = parseCatalog(input, labels, log);
        const expected = label === "not an object" || label === "bad name" || label === "unknown pack label" || label === "phase defaultDay < 1" || label === "bad kind" || label === "bad date" ? 0 : 1;
        check(out.length === expected && logs.length === 1, `drops: ${label} (kept ${out.length}, logged ${logs.length})`);
    }
    check(parseCatalog([party({ id: 0, name: "holidayevent", phases: [] })], labels, log).length === 1, "id 0 is valid (Holiday is date_0_holidayevent)");
    logs.length = 0;
    check(parseCatalog([party({ id: -1 })], labels, log).length === 0 && logs.length === 1, "negative id dropped");
    check(parseCatalog("nope", labels, log).length === 0, "not a list gives an empty catalog");

    // catalogFromCalendar
    const cal = catalogFromCalendar(calendar());
    check(cal.length === 27 && cal.every((p) => p.phases.length === 0 && p.packs.length === 0), "calendar fallback: 27 parties, no phases or packs");
    check(cal.filter((p) => p.kind === "side").map((p) => p.id).sort((a, b) => a - b).join() === "23,27,29,48,50,54,55", "calendar fallback: side events from the file");
    check(cal.find((p) => p.id === 55)?.inRotation === false && cal.find((p) => p.id === 22)?.inRotation === true, "calendar fallback: inRotation = calendar flag");

    // No live release.
    const none = liveCatalog();
    check(none.source === "calendar" && none.clientVersion === null && none.parties.length === 27, "no live release -> calendar");

    // Base import: parties.json is private; platforms must agree.
    const pj = partiesFile([party()]);
    let r: any = importBaseDir(base("StandaloneLinux64", "1.17.2.1", { parties: pj }), "1.17.2.1");
    check(r.status === 200, `base import with parties.json (${JSON.stringify(r.json).slice(0, 100)})`);
    check(releaseFilePath(releasesDir(), "client-1.17.2.1", "StandaloneLinux64/parties.json") === null, "parties.json never served publicly");
    check(privateFilePath(releasesDir(), "client-1.17.2.1", "StandaloneLinux64/parties.json") !== null, "parties.json stored as a private file");
    r = importBaseDir(base("Android", "1.17.2.1", { parties: partiesFile([party({ displayName: "Different" })]) }), "1.17.2.1");
    check(r.status === 400 && /different parties\.json/.test(r.json.error), `platforms with different parties.json refused (${r.json.error})`);
    r = importBaseDir(base("Android", "1.17.2.1"), "1.17.2.1");
    check(r.status === 400 && /different parties\.json|parties\.json/.test(r.json.error), `a later platform without parties.json while others have it: refused (${r.json.error})`);
    r = importBaseDir(base("Android", "1.17.2.1", { parties: pj }), "1.17.2.1");
    check(r.status === 200, "a second platform with the identical parties.json is added");
    r = importBaseDir(base("StandaloneWindows64", "1.17.2.1", { parties: "{not json" }), "1.17.2.1");
    check(r.status === 400 && /parties\.json/.test(r.json.error), "invalid parties.json refused");
    r = importBaseDir(base("StandaloneWindows64", "1.17.2.1", { parties: "x".repeat(300_000) }), "1.17.2.1");
    check(r.status === 400 && /too large/.test(r.json.error), "oversized parties.json refused");

    const live = liveCatalog();
    check(live.source === "release" && live.clientVersion === "1.17.2.1" && live.parties.length === 1 && live.parties[0]!.name === "halloween2018", "live catalog comes from the base's parties.json");
    check(live.packStatus["pack:event-halloween"]?.standalonelinux64 === true && live.packStatus["pack:event-halloween"]?.android === true, "pack status: present per platform");

    // An old base without parties.json -> calendar.
    importBaseDir(base("StandaloneLinux64", "1.16.0.1"), "1.16.0.1");

    // An update with its own parties.json + packs.json overrides the base's.
    const upd = join(root, "upd");
    put(upd, "StandaloneLinux64/catalog_1.17.2.1.bin", "C2"); put(upd, "StandaloneLinux64/catalog_1.17.2.1.hash", HASH); put(upd, "StandaloneLinux64/b.bundle", "B");
    put(upd, "StandaloneLinux64/parties.json", partiesFile([party(), party({ id: 54, name: "minifireworks", displayName: "Mini Fireworks", kind: "side", defaultStart: "07-03", defaultEnd: "07-06", packs: ["pack:music-events"], phases: [] })]));
    put(upd, "StandaloneLinux64/packs.json", JSON.stringify({ contentVersion: CV, packs: [{ label: "pack:event-halloween", bytes: 1 }] }));
    r = importReleaseDir(upd, "upd-1", "1.17.2.1");
    check(r.status === 200, `update with packs.json + parties.json imported (${JSON.stringify(r.json).slice(0, 100)})`);
    check(releaseFilePath(releasesDir(), "upd-1", "StandaloneLinux64/parties.json") === null && privateFilePath(releasesDir(), "upd-1", "StandaloneLinux64/parties.json") !== null, "update's parties.json is private");
    const cfg = getCdnConfig();
    setCdnConfig({ ...cfg, entries: cfg.entries.map((e) => e.client === "1.17.2.1" && e.platform === "standalonelinux64" ? { ...e, release: "upd-1" } : e) });
    const live2 = liveCatalog();
    check(live2.parties.length === 2, "update's parties.json overrides the base's");
    check(live2.packStatus["pack:music-events"]?.standalonelinux64 === false && live2.packStatus["pack:music-events"]?.android === true, "pack status follows the update's packs.json on its platform");

    // Older live version lacking a party that the newest has.
    const cfg2 = getCdnConfig();
    check(cfg2.entries.some((e) => e.client === "1.16.0.1"), "older version has a row");
    importBaseDir(base("Android", "1.16.0.2", { parties: partiesFile([party()]) }), "1.16.0.2");
    const live3 = liveCatalog();
    check(JSON.stringify(live3.olderVersionsMissing) === JSON.stringify({ minifireworks: ["1.16.0.2"] }), `older version lacking a party is reported (${JSON.stringify(live3.olderVersionsMissing)}); calendar-only 1.16.0.1 isn't judged`);
    check(loadRelease(releasesDir(), "upd-1")?.privateFiles?.["StandaloneLinux64/packs.json"] !== undefined, "update's packs.json recorded as private");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    finish();
}
