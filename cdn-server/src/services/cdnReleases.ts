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
    files: Record<string, { crc?: string; sha256?: string; size?: number }>;
    /** Client platform → path of that platform's content-manifest bundle. Empty for an Addressables release. */
    manifests: Record<string, string>;
    /**
     * Addressables release only: Unity build target folder (StandaloneLinux64, Android, ...) →
     * its catalog file and the 32 hex characters in its .hash file. Files are keyed <Platform>/<file>.
     */
    platforms?: Record<string, { catalog: string; hash: string }>;
    /** "base": an Online client version's full remote content (id client-<version>). Absent: an ordinary release. */
    kind?: "base" | "release";
    /** The client version: a base's own, or an Addressables release's catalog version. */
    clientVersion?: string;
    /** For a release built on a base: the base's client version. Missing files fall back to it. */
    base?: string;
    /** Files stored but never served publicly: a base's <Platform>/content_state.bin, packs.json, parties.json; an update's packs.json, parties.json. */
    privateFiles?: Record<string, { sha256: string; size: number }>;
}

/** packs.json in a base platform folder: the content version for its rows and the pack labels with sizes. */
export interface PacksFile { contentVersion: string; packs: { label: string; bytes: number }[] }
export const PACK_LABEL = /^pack:[a-z0-9][a-z0-9-]{0,39}$/;
export const BASE_PREFIX = "client-";
export const baseIdFor = (version: string): string => `${BASE_PREFIX}${version}`;
/** Online client versions: exactly 4 numbers, no leading zeros. */
export const BASE_VERSION = /^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){3}$/;
const CONTENT_VERSION = /^[0-9a-f]{40}$/;
const MAX_PACKS_BYTES = 1024 * 1024;
const MAX_PARTIES_BYTES = 256 * 1024;
const PRIVATE_META = new Set(["packs.json", "parties.json"]);

/** Unity build targets a release may contain. iOS and WebGL are out of scope. */
export const ADDRESSABLES_PLATFORMS = ["StandaloneLinux64", "StandaloneWindows64", "StandaloneOSX", "Android"] as const;
export const SAFE_NAME = /^[A-Za-z0-9_.-]+$/;
const CATALOG = /^(catalog_[A-Za-z0-9_.-]+)\.(bin|json)$/;
const HASH32 = /^[0-9a-f]{32}$/;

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
/**
 * For imports from a verified upload session (services/cdnUploads.ts):
 * move: rename the files into place instead of copying them (same disk);
 * known: their already-checked SHA-256 and size by <Platform>/<file>, so big
 * files aren't read again on the main thread.
 */
export interface ImportOptions { move?: boolean; known?: Record<string, { sha256: string; size: number }> }

function fileInfo(p: string, rel: string, opts: ImportOptions): { sha256: string; size: number } {
    const k = opts.known && Object.prototype.hasOwnProperty.call(opts.known, rel) ? opts.known[rel] : undefined;
    if (k) return { sha256: k.sha256, size: k.size };
    const bytes = readFileSync(p);
    return { sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), size: bytes.length };
}

export function importRelease(srcDir: string, releasesDir: string, id: string, opts: ImportOptions = {}): Release {
    if (!isReleaseId(id)) throw new Error(`bad release id ${JSON.stringify(String(id).slice(0, 40))}`);
    if (id.startsWith(BASE_PREFIX)) throw new Error(`release ids starting with ${BASE_PREFIX} are reserved for base content`);
    const dest = join(releasesDir, id);
    if (existsSync(dest)) throw new Error(`release ${id} already exists`);
    if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) throw new Error("export folder not found");

    const all = walk(srcDir).map((p) => ({ p, rel: relative(srcDir, p).split(sep).join("/") }));
    if (all.some((f) => /^[^/]+\/catalog_[^/]*$/.test(f.rel) || (ADDRESSABLES_PLATFORMS as readonly string[]).includes(f.rel.split("/")[0]!))) return importAddressables(all, releasesDir, id, opts);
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

    return writeRelease({ id, files, manifests }, sources, releasesDir);
}

/** "catalog_1.17.0.bin" → "1.17.0". */
export const catalogVersion = (catalog: string): string => catalog.replace(/^catalog_/, "").replace(/\.(bin|json)$/, "");

function importAddressables(all: { p: string; rel: string }[], releasesDir: string, id: string, opts: ImportOptions): Release {
    const files: Release["files"] = {};
    const privateFiles: NonNullable<Release["privateFiles"]> = {};
    const platforms: NonNullable<Release["platforms"]> = {};
    const sources = new Map<string, string>();
    const byPlatform = new Map<string, { p: string; name: string }[]>();
    for (const f of all) {
        const parts = f.rel.split("/");
        const shown = JSON.stringify(f.rel.slice(0, 80));
        if (parts.length !== 2) throw new Error(`unexpected file ${shown}: files go directly in a <Platform> folder`);
        const [plat, name] = parts as [string, string];
        if (!(ADDRESSABLES_PLATFORMS as readonly string[]).includes(plat)) throw new Error(`unsupported platform folder ${JSON.stringify(plat.slice(0, 40))}`);
        if (!SAFE_NAME.test(name)) throw new Error(`unsafe file name ${shown}`);
        byPlatform.set(plat, [...(byPlatform.get(plat) ?? []), { p: f.p, name }]);
    }
    for (const [plat, list] of byPlatform) {
        const catalogs = list.filter((f) => CATALOG.test(f.name));
        if (catalogs.length !== 1) throw new Error(`${plat}: expected exactly one catalog, found ${catalogs.length}`);
        const stem = CATALOG.exec(catalogs[0]!.name)![1]!;
        const hashFile = list.find((f) => f.name === `${stem}.hash`);
        if (!hashFile) throw new Error(`${plat}: ${stem} has no .hash file`);
        const hash = readFileSync(hashFile.p, "utf8").trim();
        if (!HASH32.test(hash)) throw new Error(`${plat}: .hash file isn't 32 lowercase hex characters`);
        for (const f of list) {
            const isMeta = PRIVATE_META.has(f.name);
            if (!isMeta && f !== catalogs[0] && f !== hashFile && !f.name.endsWith(".bundle")) throw new Error(`${plat}: unexpected file ${JSON.stringify(f.name)}`);
            if (f.name === "packs.json") parsePacks(readFileSync(f.p), plat);
            if (f.name === "parties.json") parseParties(readFileSync(f.p), plat);
            (isMeta ? privateFiles : files)[`${plat}/${f.name}`] = fileInfo(f.p, `${plat}/${f.name}`, opts);
            sources.set(`${plat}/${f.name}`, f.p);
        }
        platforms[plat] = { catalog: catalogs[0]!.name, hash };
    }
    // One release serves one client version, and the version is in the catalog name.
    const versions = new Set(Object.values(platforms).map((p) => catalogVersion(p.catalog)));
    if (versions.size > 1) throw new Error(`platforms have different catalog versions: ${[...versions].join(", ")}`);
    return writeRelease({ id, files, manifests: {}, platforms, clientVersion: [...versions][0]!, ...(Object.keys(privateFiles).length ? { privateFiles } : {}) }, sources, releasesDir, opts);
}


function parsePacks(bytes: Uint8Array, where: string): PacksFile {
    if (bytes.length > MAX_PACKS_BYTES) throw new Error(`${where}: packs.json is too large`);
    let v: any;
    try { v = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error(`${where}: packs.json isn't valid JSON`); }
    if (!v || typeof v !== "object" || typeof v.contentVersion !== "string" || !CONTENT_VERSION.test(v.contentVersion)) throw new Error(`${where}: packs.json contentVersion must be 40 lowercase hex characters`);
    if (!Array.isArray(v.packs)) throw new Error(`${where}: packs.json has no packs list`);
    const packs: PacksFile["packs"] = [];
    for (const p of v.packs) {
        if (!p || typeof p.label !== "string" || !PACK_LABEL.test(p.label)) throw new Error(`${where}: bad pack label ${JSON.stringify(String(p?.label).slice(0, 40))}`);
        if (!Number.isSafeInteger(p.bytes) || p.bytes < 0) throw new Error(`${where}: bad size for ${p.label}`);
        packs.push({ label: p.label, bytes: p.bytes });
    }
    return { contentVersion: v.contentVersion, packs };
}

/** parties.json in a platform folder (a base or an update): { version: 1, contentVersion, parties: [...] }. Entries are checked when the catalog is read. */
export interface PartiesFile { version: 1; contentVersion: string; parties: unknown[] }
export function parseParties(bytes: Uint8Array, where: string): PartiesFile {
    if (bytes.length > MAX_PARTIES_BYTES) throw new Error(`${where}: parties.json is too large`);
    let v: any;
    try { v = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error(`${where}: parties.json isn't valid JSON`); }
    if (!v || typeof v !== "object" || v.version !== 1) throw new Error(`${where}: parties.json version must be 1`);
    if (typeof v.contentVersion !== "string" || !CONTENT_VERSION.test(v.contentVersion)) throw new Error(`${where}: parties.json contentVersion must be 40 lowercase hex characters`);
    if (!Array.isArray(v.parties) || v.parties.length > 500) throw new Error(`${where}: parties.json has no parties list (or too many)`);
    return { version: 1, contentVersion: v.contentVersion, parties: v.parties };
}

/**
 * Imports an Online client version's base content: srcDir holds one folder
 * per Unity build target, each with catalog_<version>.bin|json and .hash,
 * its .bundle files, content_state.bin and packs.json. Creates release
 * client-<version>, or adds platforms to it; a platform it already has is
 * refused. Throws, changing nothing, if anything is wrong.
 */
export function importBase(srcDir: string, releasesDir: string, clientVersion: string, opts: ImportOptions = {}): { release: Release; added: string[] } {
    if (typeof clientVersion !== "string" || !BASE_VERSION.test(clientVersion)) throw new Error(`base version must be 4 numbers without leading zeros (e.g. 1.17.2.1), got ${JSON.stringify(String(clientVersion).slice(0, 40))}`);
    const id = baseIdFor(clientVersion);
    if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) throw new Error("upload folder not found");
    const existing = existsSync(join(releasesDir, id)) ? loadRelease(releasesDir, id) : null;
    if (existsSync(join(releasesDir, id)) && (!existing || existing.kind !== "base")) throw new Error(`${id} exists but isn't readable base content`);

    const byPlatform = new Map<string, { p: string; name: string }[]>();
    for (const p of walk(srcDir)) {
        const rel = relative(srcDir, p).split(sep).join("/");
        const parts = rel.split("/");
        const shown = JSON.stringify(rel.slice(0, 80));
        if (parts.length !== 2) throw new Error(`unexpected file ${shown}: files go directly in a <Platform> folder`);
        const [plat, name] = parts as [string, string];
        if (!(ADDRESSABLES_PLATFORMS as readonly string[]).includes(plat)) throw new Error(`unsupported platform folder ${JSON.stringify(plat.slice(0, 40))}`);
        if (!SAFE_NAME.test(name)) throw new Error(`unsafe file name ${shown}`);
        byPlatform.set(plat, [...(byPlatform.get(plat) ?? []), { p, name }]);
    }
    if (byPlatform.size === 0) throw new Error("upload has no platform folders");

    const files: Release["files"] = {};
    const privateFiles: NonNullable<Release["privateFiles"]> = {};
    const platforms: NonNullable<Release["platforms"]> = {};
    const contentVersions = new Set<string>();
    if (existing) for (const plat of Object.keys(existing.platforms ?? {})) {
        const packs = readPacks(releasesDir, clientVersion, plat);
        if (packs) contentVersions.add(packs.contentVersion);
    }
    for (const [plat, list] of byPlatform) {
        if (existing?.platforms?.[plat]) throw new Error(`base ${id} already has ${plat}`);
        const catalogs = list.filter((f) => CATALOG.test(f.name));
        if (catalogs.length !== 1) throw new Error(`${plat}: expected exactly one catalog, found ${catalogs.length}`);
        const stem = CATALOG.exec(catalogs[0]!.name)![1]!;
        if (stem !== `catalog_${clientVersion}`) throw new Error(`${plat}: catalog ${catalogs[0]!.name} isn't for client ${clientVersion}`);
        const hashFile = list.find((f) => f.name === `${stem}.hash`);
        if (!hashFile) throw new Error(`${plat}: ${stem} has no .hash file`);
        const hash = readFileSync(hashFile.p, "utf8").trim();
        if (!HASH32.test(hash)) throw new Error(`${plat}: .hash file isn't 32 lowercase hex characters`);
        const state = list.find((f) => f.name === "content_state.bin");
        if (!state) throw new Error(`${plat}: missing content_state.bin`);
        const packsFile = list.find((f) => f.name === "packs.json");
        if (!packsFile) throw new Error(`${plat}: missing packs.json`);
        contentVersions.add(parsePacks(readFileSync(packsFile.p), plat).contentVersion);
        const partiesFile = list.find((f) => f.name === "parties.json");
        if (partiesFile) parseParties(readFileSync(partiesFile.p), plat);
        for (const f of list) {
            const isPrivate = f === state || f === packsFile || f === partiesFile;
            if (!isPrivate && f !== catalogs[0] && f !== hashFile && !f.name.endsWith(".bundle")) throw new Error(`${plat}: unexpected file ${JSON.stringify(f.name)}`);
            (isPrivate ? privateFiles : files)[`${plat}/${f.name}`] = fileInfo(f.p, `${plat}/${f.name}`, opts);
        }
        platforms[plat] = { catalog: catalogs[0]!.name, hash };
    }
    if (contentVersions.size > 1) throw new Error("platforms have different packs.json contentVersion values");
    // parties.json is one list for the whole version: every platform carries the same bytes, or none does.
    const partiesHashes = new Set<string>();
    let platformsWithout = 0;
    for (const plat of new Set([...byPlatform.keys(), ...Object.keys(existing?.platforms ?? {})])) {
        const key = `${plat}/parties.json`;
        const info = privateFiles[key] ?? existing?.privateFiles?.[key];
        if (info) partiesHashes.add(info.sha256); else platformsWithout++;
    }
    if (partiesHashes.size > 1) throw new Error("platforms have different parties.json");
    if (partiesHashes.size === 1 && platformsWithout > 0) throw new Error("some platforms have parties.json and others don't: platforms have different parties.json");

    const added = [...byPlatform.keys()].sort();
    const sources = new Map<string, string>();
    for (const [plat, list] of byPlatform) for (const f of list) sources.set(`${plat}/${f.name}`, f.p);
    if (!existing) return { release: writeRelease({ id, kind: "base", clientVersion, files, manifests: {}, platforms, privateFiles }, sources, releasesDir, opts), added };

    // Adding platforms: copy them beside the base, move each folder in, then swap release.json.
    const merged: Release = {
        ...existing,
        files: { ...existing.files, ...files },
        platforms: { ...existing.platforms, ...platforms },
        privateFiles: { ...existing.privateFiles, ...privateFiles },
    };
    const tmp = join(releasesDir, `.add-${id}-${process.pid}`);
    const moved: string[] = [];
    try {
        rmSync(tmp, { recursive: true, force: true });
        for (const [rel, src] of sources) {
            const to = join(tmp, rel);
            mkdirSync(join(to, ".."), { recursive: true });
            if (opts.move) renameSync(src, to); else copyFileSync(src, to);
        }
        mkdirSync(join(releasesDir, id, "files"), { recursive: true });
        for (const plat of added) {
            const dest = join(releasesDir, id, "files", plat);
            rmSync(dest, { recursive: true, force: true }); // an unlisted leftover of a crash, never served
            renameSync(join(tmp, plat), dest);
            moved.push(dest);
        }
        const json = join(releasesDir, id, "release.json");
        writeFileSync(`${json}.tmp`, JSON.stringify(merged));
        renameSync(`${json}.tmp`, json);
    } catch (e) {
        for (const d of moved) rmSync(d, { recursive: true, force: true });
        throw e;
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
    return { release: merged, added };
}

/** A base's packs.json for one platform folder, or null. */
export function readPacks(releasesDir: string, baseVersion: string, platform: string): PacksFile | null {
    return readPacksOf(releasesDir, baseIdFor(baseVersion), platform);
}

/** The packs.json a release (base or update) holds for one platform folder, or null. */
export function readPacksOf(releasesDir: string, id: string, platform: string): PacksFile | null {
    const p = privateFilePath(releasesDir, id, `${platform}/packs.json`);
    if (!p) return null;
    try { return parsePacks(readFileSync(p), platform); } catch { return null; }
}

/** The parties.json a release (base or update) holds for one platform folder, or null. */
export function readPartiesOf(releasesDir: string, id: string, platform: string): PartiesFile | null {
    const p = privateFilePath(releasesDir, id, `${platform}/parties.json`);
    if (!p) return null;
    try { return parseParties(readFileSync(p), platform); } catch { return null; }
}

/** A release's private file (a base's content state, packs.json, parties.json; an update's packs.json, parties.json), else null. Only for token-holder routes. */
export function privateFilePath(releasesDir: string, id: string, path: string): string | null {
    const r = loadRelease(releasesDir, id);
    if (!r || !r.privateFiles || !Object.prototype.hasOwnProperty.call(r.privateFiles, path)) return null;
    return join(releasesDir, id, "files", path);
}

function writeRelease(release: Release, sources: Map<string, string>, releasesDir: string, opts: ImportOptions = {}): Release {
    const dest = join(releasesDir, release.id);
    const tmp = join(releasesDir, `.tmp-${release.id}-${process.pid}`);
    try {
        rmSync(tmp, { recursive: true, force: true });
        for (const [rel, src] of sources) {
            const to = join(tmp, "files", rel);
            mkdirSync(join(to, ".."), { recursive: true });
            if (opts.move) renameSync(src, to); else copyFileSync(src, to);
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
        let src = existsSync(wrapped) && statSync(wrapped).isDirectory() ? wrapped : scratch;
        // A single top-level folder that isn't a platform is a wrapper (zipped as <name>/<Platform>/...).
        const top = readdirSync(src);
        if (top.length === 1 && statSync(join(src, top[0]!)).isDirectory() && !(ADDRESSABLES_PLATFORMS as readonly string[]).includes(top[0]!)
            && readdirSync(join(src, top[0]!)).some((n) => (ADDRESSABLES_PLATFORMS as readonly string[]).includes(n))) src = join(src, top[0]!);
        return importRelease(src, releasesDir, id);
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
