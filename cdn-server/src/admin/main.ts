// The CDN server admin module, loaded by index.ts (the preload shim).
// Nothing in public iceberg refers to it. It reaches the server's own
// modules through process.cwd() (the server's working directory), so it
// gets the same instances the server uses: changing config.mix here changes
// what /cpipe answers, and process.env.ICEBERG_DEBUG_ERRORS is read by the
// error handler on every error. It must never throw: a broken admin module
// must not take the CDN server down.
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { startAdminListener, type CdnServerStore, type ContentDiff, type ContentEntry, type FileEntry } from "./routes.ts";

export const SECRET_OK = /^[0-9a-f]{64,}$/i.test(process.env.ADMIN_PANEL_SECRET ?? "");

type Manifest = Record<string, { crc: string; v: number }>;
const MAX_FILES = 1000;

function entriesOf(m: Manifest): ContentEntry[] {
  return Object.entries(m).map(([path, e]) => ({ path, crc: e.crc, v: e.v })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** What changed going from `served` to `disk`. */
function diff(served: Manifest, disk: Manifest): ContentDiff {
  const out: ContentDiff = { added: [], removed: [], changed: [] };
  for (const [k, e] of Object.entries(disk)) {
    const old = served[k];
    if (!old) out.added.push(k);
    else if (old.crc !== e.crc || old.v !== e.v) out.changed.push(k);
  }
  for (const k of Object.keys(served)) if (!(k in disk)) out.removed.push(k);
  return { added: out.added.sort(), removed: out.removed.sort(), changed: out.changed.sort() };
}

try {
  if (!SECRET_OK) console.error("[ADMIN] cdn-server module disabled: ADMIN_PANEL_SECRET missing or short");
  else {
    const root = process.cwd();
    const cpipePath = `${root}/src/routes/cpipe.ts`;
    if (!existsSync(cpipePath)) throw new Error(`no ${cpipePath}; is the working directory the CDN server's?`);
    const configMod: any = await import(`${root}/src/config.ts`);
    const config: any = configMod.default;
    const mixContent: any = await import(`${root}/src/services/mixContent.ts`);
    const cdn: any = await import(`${root}/src/services/cdnConfig.ts`);
    const tokens: any = await import(`${root}/src/services/cdnTokens.ts`);
    const cpipe: any = await import(cpipePath);
    if (typeof cpipe.contentState !== "function" || typeof cpipe.rescanContent !== "function" || typeof cpipe.bootConfigEntry !== "function") {
      throw new Error("routes/cpipe.ts needs the contentState/rescanContent/bootConfigEntry exports (see the patch)");
    }
    if (typeof configMod.saveConfigVersion !== "function") throw new Error("config.ts needs the saveConfigVersion export (see the patch)");

    const served = (): Manifest => cpipe.contentState().entries;
    // What "Push new boot config" sets when no number is given: now, or one more than the current if that isn't higher.
    const nextVersion = (): number => Math.max(Math.floor(Date.now() / 1000), config.mix.cpipeConfigVersion + 1);

    // Debug error pages: switched on for a limited time, then off again by itself.
    let debugTimer: ReturnType<typeof setTimeout> | undefined;
    let debugUntil: number | null = null;
    const debugState = () => ({ enabled: process.env.ICEBERG_DEBUG_ERRORS === "1", until: debugUntil === null ? null : new Date(debugUntil).toISOString() });

    const store: CdnServerStore = {
      status() {
        const bundles = Object.keys(served());
        const byPlatform: Record<string, number> = {};
        for (const k of bundles) {
          const platform = k.split("/")[1] ?? "?";
          byPlatform[platform] = (byPlatform[platform] ?? 0) + 1;
        }
        return {
          pid: process.pid,
          runtime: `bun ${Bun.version}`,
          startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
          uptimeSeconds: Math.round(process.uptime()),
          memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
          listen: { host: config.server.host, port: config.server.port },
          content: { ...config.content },
          cpipeConfigVersion: config.mix.cpipeConfigVersion,
          configVersionSource: config.mix.cpipeConfigVersionSource,
          bootConfig: (() => {
            const { path, entry } = cpipe.bootConfigEntry();
            return { path, current: entry, next: { ...entry, v: nextVersion() } };
          })(),
          bundles: bundles.length,
          bundlesByPlatform: byPlatform,
          debugErrors: debugState(),
        };
      },

      content: () => entriesOf(served()),

      // Read only, and it never leaves www/mix/cpipe (the folder the CDN
      // serves): the folder is resolved through symlinks and must still be
      // inside it. Links are listed, not followed.
      files(rel) {
        let base: string, dir: string;
        try { base = realpathSync(cpipe.contentState().root); } catch { return { ok: false, status: 404, error: "no cpipe folder" }; }
        try { dir = realpathSync(join(base, rel)); } catch { return { ok: false, status: 404, error: "no such folder" }; }
        if (dir !== base && !dir.startsWith(base + sep)) return { ok: false, status: 404, error: "no such folder" };
        try { if (!statSync(dir).isDirectory()) return { ok: false, status: 400, error: "not a folder" }; } catch { return { ok: false, status: 404, error: "no such folder" }; }
        const dirents = readdirSync(dir, { withFileTypes: true })
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || (a.name < b.name ? -1 : 1));
        const entries: FileEntry[] = dirents.slice(0, MAX_FILES).map((e) => {
          let size: number | null = null, modified = "";
          try { const l = lstatSync(join(dir, e.name)); modified = l.mtime.toISOString(); if (e.isFile()) size = l.size; } catch { /* vanished */ }
          return { name: e.name, type: e.isDirectory() ? "dir" : e.isFile() ? "file" : e.isSymbolicLink() ? "link" : "other", size, modified };
        });
        return { ok: true, path: rel, entries, truncated: dirents.length > MAX_FILES };
      },

      rescan(dryRun) {
        const before = served();
        if (dryRun) {
          const disk: Manifest = mixContent.scanContent(cpipe.contentState().root);
          return { applied: false, count: Object.keys(disk).length, diff: diff(before, disk) };
        }
        cpipe.rescanContent();
        const after = served();
        return { applied: true, count: Object.keys(after).length, diff: diff(before, after) };
      },

      bumpConfigVersion(version) {
        const before: number = config.mix.cpipeConfigVersion;
        if (version === before) throw new Error(`the boot config version is already ${before}`);
        const after = version ?? nextVersion();
        config.mix.cpipeConfigVersion = after;
        // Saved so a restart keeps it (unless MIX_CPIPE_CONFIG_VERSION is set, which wins on every start).
        const saved: boolean = configMod.saveConfigVersion(after);
        return { before, after, persisted: saved && config.mix.cpipeConfigVersionSource !== "env" };
      },

      // CPI CDN (routes-cdn.ts): same store shape web-api's admin module used.
      cdn: { get: cdn.getCdnConfig, set: cdn.setCdnConfig, validate: cdn.validateCdnConfigWithReleases, listReleases: cdn.listReleases, importStaged: cdn.importStagedRelease, mergeModes: cdn.mergeModes,
        overview: cdn.cdnOverview, goLive: cdn.goLive, withdraw: cdn.withdraw, deleteRelease: cdn.deleteRelease, setRequiredPacks: cdn.setRequiredPacks,
        tokens: { create: tokens.createToken, revoke: tokens.revokeToken, list: tokens.listTokens, uploads: tokens.recentUploads } },

      setDebugErrors(enabled, minutes) {
        if (debugTimer) clearTimeout(debugTimer);
        debugTimer = undefined;
        debugUntil = null;
        if (enabled) {
          process.env.ICEBERG_DEBUG_ERRORS = "1";
          debugUntil = Date.now() + minutes * 60_000;
          debugTimer = setTimeout(() => {
            delete process.env.ICEBERG_DEBUG_ERRORS;
            debugUntil = null;
            console.log("[ADMIN] debug error pages switched off (time ran out)");
          }, minutes * 60_000);
          debugTimer.unref?.();
        } else {
          delete process.env.ICEBERG_DEBUG_ERRORS;
        }
        return debugState();
      },
    };

    startAdminListener(process.env.ADMIN_PANEL_SECRET!, Number(process.env.CDN_ADMIN_PORT ?? 8093), store);
    console.log("[ADMIN] cdn-server module loaded");
  }
} catch (err) {
  console.error(`[ADMIN] cdn-server module failed to start: ${(err as Error).message}`);
}