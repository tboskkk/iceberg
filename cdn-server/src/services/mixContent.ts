/**
 * Mix content bundles on disk (docs/MIX_API.md sections 2 and 10).
 *
 * The recreation's bundled cpipe manifest lists only android and iphone
 * bundles, but desktop source builds ask for their own platform folder.
 * iceberg serves the rebuilt desktop bundles (filled by
 * `bun tools/mix-content.ts import`) and lists each file it has, so the
 * manifest never promises content that isn't there.
 *
 * Entry format follows Disney's manifest: `crc` is CRC32 as 8 uppercase
 * hex digits, `v` is the version the client puts in the download URL and
 * uses as its Unity cache version. `v` is the file's mtime, so a changed
 * bundle after a re-import invalidates old caches.
 *
 * A copy of the original CDN's layout is read too: `<version>/ClientBundles/
 * <platform>/<file>` (the version is the leading number). The entry's key is
 * `ClientBundles/<platform>/<file>` and its `v` is that version, which is the
 * folder routes/cpipe.ts looks in when the client asks for `<v>/<key>`.
 */
import { readdirSync, readFileSync, statSync } from "fs";

export const CONTENT_PLATFORMS = ["windows64", "standalonelinux64"] as const;
/** Folder under a version folder that holds the platform folders. */
export const VERSIONED_BUNDLE_DIR = "ClientBundles";
export type ManifestEntry = { crc: string; v: number };

/** Manifest entries for every bundle under `root/AssetBundles/<platform>/` and `root/<version>/ClientBundles/<platform>/`. */
export function scanContent(root: string): Record<string, ManifestEntry> {
    const out: Record<string, ManifestEntry> = {};
    // fixedV: the version folder a bundle lives in; without it, the file's mtime.
    const walk = (dir: string, key: string, fixedV?: number) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
            if (e.name.endsWith(".meta")) continue;
            const file = `${dir}/${e.name}`;
            const k = `${key}/${e.name}`;
            if (e.isDirectory()) walk(file, k, fixedV);
            else if (e.isFile()) {
                const crc = Bun.hash.crc32(readFileSync(file)).toString(16).toUpperCase().padStart(8, "0");
                out[k] = { crc, v: fixedV ?? Math.floor(statSync(file).mtimeMs / 1000) };
            }
        }
    };
    const folders = (dir: string): string[] => {
        try { return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
    };

    for (const platform of CONTENT_PLATFORMS) {
        const dir = `${root}/AssetBundles/${platform}`;
        try {
            if (!statSync(dir).isDirectory()) continue;
        } catch { continue; }
        try {
            walk(dir, `AssetBundles/${platform}`);
        } catch (e) {
            console.log(`[CPIPE] could not read ${dir}: ${(e as Error).message}`);
        }
    }

    // Versioned layout, oldest version first so the newest wins on a clash.
    const versions = folders(root).filter((n) => /^\d+$/.test(n)).sort((a, b) => Number(a) - Number(b));
    for (const version of versions) {
        for (const platform of folders(`${root}/${version}/${VERSIONED_BUNDLE_DIR}`)) {
            const dir = `${root}/${version}/${VERSIONED_BUNDLE_DIR}/${platform}`;
            try {
                walk(dir, `${VERSIONED_BUNDLE_DIR}/${platform}`, Number(version));
            } catch (e) {
                console.log(`[CPIPE] could not read ${dir}: ${(e as Error).message}`);
            }
        }
    }

    if (Object.keys(out).length === 0) {
        console.log(`[CPIPE] no bundles under ${root} (AssetBundles/<platform> or <version>/ClientBundles/<platform>); serving the base manifest`);
    }
    return out;
}