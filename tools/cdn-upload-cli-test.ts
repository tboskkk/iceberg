// tools/cdn-upload.ts against a throwaway web API: uploads a base, then a
// release on it (which lands ready, not live), resumes from its session
// file, and fails cleanly on a bad token without printing it.
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker, startWebApi } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const root = mkdtempSync(join(tmpdir(), "cdn-upload-cli-"));
const releases = join(root, "releases");
mkdirSync(releases);
const api = await startWebApi({ env: { CDN_RELEASES_DIR: releases } });
process.env.ICEBERG_DB_PATH = api.dbPath;
process.env.CDN_RELEASES_DIR = releases;
const { createToken } = await import("../cdn-server/src/services/cdnTokens.ts");
const { getCdnConfig } = await import("../cdn-server/src/services/cdnConfig.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const L = "StandaloneLinux64";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const token = createToken("cli-test", "boss@x.com").token;
const cli = (token: string, ...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "cdn-upload.ts"), api.base, ...args], { env: { ...process.env, ICEBERG_UPLOAD_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

try {
    const b = join(root, "base");
    put(b, `${L}/catalog_1.17.2.1.bin`, "C"); put(b, `${L}/catalog_1.17.2.1.hash`, HASH);
    put(b, `${L}/a.bundle`, "A".repeat(200_000)); put(b, `${L}/content_state.bin`, "S");
    put(b, `${L}/packs.json`, JSON.stringify({ contentVersion: CV, packs: [{ label: "pack:homescreen", bytes: 200000 }] }));
    let r = cli(token, "base", "1.17.2.1", b);
    check(r.code === 0 && /rowsCreated/.test(r.out), `base upload exits 0 (${r.code} ${r.err.slice(0, 200)})`);
    check((await fetch(`${api.base}/cdn.disney.io/client-1.17.2.1/${L}/a.bundle`)).status === 200, "the base is served");
    check(!existsSync(join(b, ".iceberg-upload-session")), "the session file is removed after commit");

    const u = join(root, "upd");
    put(u, `${L}/catalog_1.17.2.1.bin`, "C2"); put(u, `${L}/catalog_1.17.2.1.hash`, HASH); put(u, `${L}/b.bundle`, "B");
    // A stale session file (unknown session) is ignored, not fatal.
    writeFileSync(join(u, ".iceberg-upload-session"), "0".repeat(32));
    r = cli(token, "release", "1.17.2.1", "upd-1", u);
    check(r.code === 0 && /"base":"1\.17\.2\.1"/.test(r.out), `release upload exits 0 (${r.code} ${r.err.slice(0, 200)})`);
    check(!getCdnConfig().entries.some((e) => e.release === "upd-1"), "the release lands ready: no row names it");

    const bad = "icb_" + "0".repeat(64);
    r = cli(bad, "release", "1.17.2.1", "upd-2", u);
    check(r.code !== 0 && /401/.test(r.err) && !r.err.includes(bad) && !r.out.includes(bad), "a bad token exits non-zero with 401, token not printed");
    r = cli("", "base", "1.17.2.1", b);
    check(r.code !== 0 && /ICEBERG_UPLOAD_TOKEN/.test(r.err), "no token: says to set ICEBERG_UPLOAD_TOKEN");
    r = cli(token, "nonsense");
    check(r.code !== 0 && /usage/i.test(r.err), "bad arguments print usage");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    await api.stop();
    finish(api.logs());
}
