/**
 * CDN content releases: a folder of Addressables bundles the island client
 * downloads instead of its embedded copies. A release is made by importing
 * the client generator's Export/www tree (CreateAssetBundles Step 4):
 *
 *   www/<n>/ClientBundles/<platform>/<hash>.unity3d   the bundles
 *   www/<n>/ClientManifestDirectory.json              names each platform's manifest bundle
 *
 * and is immutable afterwards. Layout on disk:
 *
 *   <releasesDir>/<id>/release.json   { id, files: {path: {crc}}, manifests: {platform: path} }
 *   <releasesDir>/<id>/files/<path>   the bundle bytes
 *
 * Only files listed in release.json are ever served. Doesn't touch the database.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CDN_PLATFORMS, isReleaseId } from "./cdnManifest.ts";
import { extractZip, type ZipLimits } from "./zipExtract.ts";

export { isReleaseId };

export interface Release {
    id: string;
    /** Path under the release (always ClientBundles/...) → CRC32 as uppercase hex, the form the manifest's "crc" uses. */
    files: Record<string, { crc: string }>;
    /** Client platform → path of that platform's content-manifest bundle. */
    manifests: Record<string, string>;
}

const BUNDLE_PATH = /^ClientBundles\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.unity3d$/;
const crc32 = (b: Uint8Array) => Bun.hash.crc32(b).toString(16).toUpperCase().padStart(8, "0");

function walk(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p)); else out.push(p);
    }
    return out;
}

/** Validates and copies the export tree into <releasesDir>/<id>. Throws, leaving nothing behind, if anything is wrong. */
export function importRelease(srcDir: string, releasesDir: string, id: string): Release {
    if (!isReleaseId(id)) throw new Error(`bad release id ${JSON.stringify(String(id).slice(0, 40))}`);
    const dest = join(releasesDir, id);
    if (existsSync(dest)) throw new Error(`release ${id} already exists`);
    if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) throw new Error("export folder not found");

    const all = walk(srcDir).map((p) => ({ p, rel: relative(srcDir, p).split(sep).join("/") }));
    const dirFiles = all.filter((f) => /^[^/]+\/ClientManifestDirectory\.json$/.test(f.rel));
    if (dirFiles.length !== 1) throw new Error(`expected one <n>/ClientManifestDirectory.json in the export, found ${dirFiles.length}`);

    // Bundles live under <n>/ClientBundles; drop the leading <n>/.
    const files: Record<string, { crc: string }> = {};
    const sources = new Map<string, string>();
    for (const f of all) {
        const m = /^[^/]+\/(ClientBundles\/.+)$/.exec(f.rel);
        if (!m || !BUNDLE_PATH.test(m[1]!)) continue;
        files[m[1]!] = { crc: crc32(readFileSync(f.p)) };
        sources.set(m[1]!, f.p);
    }
    if (sources.size === 0) throw new Error("export has no .unity3d bundles under ClientBundles");

    let directory: any;
    try { directory = JSON.parse(readFileSync(dirFiles[0]!.p, "utf8")); } catch { throw new Error("ClientManifestDirectory.json isn't valid JSON"); }
    if (!directory || !Array.isArray(directory.directory)) throw new Error("ClientManifestDirectory.json has no directory list");
    const manifests: Record<string, string> = {};
    for (const e of directory.directory) {
        const platform = String(e?.platform);
        const url = String(e?.url);
        if (!(CDN_PLATFORMS as readonly string[]).includes(platform)) throw new Error(`unknown platform ${JSON.stringify(platform.slice(0, 40))}`);
        if (!files[url]) throw new Error(`manifest bundle for ${platform} is missing from the export: ${JSON.stringify(url.slice(0, 80))}`);
        manifests[platform] = url;
    }
    if (Object.keys(manifests).length === 0) throw new Error("ClientManifestDirectory.json lists no platforms");

    const release: Release = { id, files, manifests };
    const tmp = join(releasesDir, `.tmp-${id}-${process.pid}`);
    try {
        rmSync(tmp, { recursive: true, force: true });
        for (const [rel, src] of sources) {
            const to = join(tmp, "files", rel);
            mkdirSync(join(to, ".."), { recursive: true });
            copyFileSync(src, to);
        }
        writeFileSync(join(tmp, "release.json"), JSON.stringify(release));
        renameSync(tmp, dest);
    } catch (e) {
        rmSync(tmp, { recursive: true, force: true });
        throw e;
    }
    return release;
}

/**
 * importRelease from a zip of the export folder (zipped as www/ or as its
 * contents). Extracts into a scratch folder inside releasesDir, removed
 * afterwards whether or not it worked.
 */
export function importReleaseZip(zipPath: string, releasesDir: string, id: string, limits?: ZipLimits): Release {
    if (!isReleaseId(id)) throw new Error(`bad release id ${JSON.stringify(String(id).slice(0, 40))}`);
    if (existsSync(join(releasesDir, id))) throw new Error(`release ${id} already exists`);
    const scratch = join(releasesDir, `.zip-${id}-${process.pid}`);
    try {
        rmSync(scratch, { recursive: true, force: true });
        mkdirSync(scratch, { recursive: true });
        extractZip(zipPath, scratch, limits);
        const wrapped = join(scratch, "www");
        return importRelease(existsSync(wrapped) && statSync(wrapped).isDirectory() ? wrapped : scratch, releasesDir, id);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

/** The imported release, or null for an unknown or unsafe id or an unreadable release.json. */
export function loadRelease(releasesDir: string, id: string): Release | null {
    if (!isReleaseId(id)) return null;
    try {
        const r = JSON.parse(readFileSync(join(releasesDir, id, "release.json"), "utf8"));
        return r && r.id === id && r.files && r.manifests ? (r as Release) : null;
    } catch { return null; }
}

/** The stored file for a path the release lists, else null (unknown release, unlisted path, traversal). */
export function releaseFilePath(releasesDir: string, id: string, path: string): string | null {
    const r = loadRelease(releasesDir, id);
    if (!r || !Object.prototype.hasOwnProperty.call(r.files, path)) return null;
    return join(releasesDir, id, "files", path);
}
