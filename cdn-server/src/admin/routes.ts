// The CDN server's admin routes, served by the shared signed listener
// (admin-panel/shared/listener.ts), loopback only:
//   GET  /cdnserver/status           cdn.view     what is running and what it serves
//   GET  /cdnserver/content          cdn.view     the desktop bundles the manifest lists now
//   POST /cdnserver/files            cdn.view     list one folder of www/mix/cpipe (read only)
//   POST /cdnserver/content/rescan   cdn.publish  rescan data/mix/cpipe (or dryRun: compare only)
//   POST /cdnserver/config-version   cdn.publish  bump the boot config version (clients refetch it)
//   POST /cdnserver/debug-errors     cdn.edit     show error details on error pages, for a limited time
// The /cdn/* routes (CPI release CDN: config, releases, upload tokens) live
// in routes-cdn.ts and are merged in below; the /cdnserver/* prefix keeps
// the Mix-content routes clear of them. The store comes in through
// main.ts so the server's own module instances are used.
import http from "node:http";
import { startSignedListener, badRequest as bad, type Route } from "../../../admin-panel/shared/listener.ts";
import { cdnRoutes, type CdnStore } from "./routes-cdn.ts";

export interface ContentEntry { path: string; crc: string; v: number }
export interface ContentDiff { added: string[]; removed: string[]; changed: string[] }
export interface FileEntry { name: string; type: "dir" | "file" | "link" | "other"; size: number | null; modified: string }

export interface CdnServerStore {
  status(): Record<string, unknown>;
  /** One folder of www/mix/cpipe (path relative to it, "" = cpipe itself), listed read only. Never leaves it. */
  files(path: string): { ok: true; path: string; entries: FileEntry[]; truncated: boolean } | { ok: false; status: number; error: string };
  /** What the manifest lists right now (the startup scan or the last rescan). */
  content(): ContentEntry[];
  /** Rescans the bundle tree. With dryRun it only compares and changes nothing. Hashes every file, so a big tree stalls the server for a moment. */
  rescan(dryRun: boolean): { applied: boolean; count: number; diff: ContentDiff };
  /** Throws (message for the panel) when version is not usable. Without a version: the current time, or one more than now if that isn't higher. persisted: it will survive a restart. */
  bumpConfigVersion(version?: number): { before: number; after: number; persisted: boolean };
  setDebugErrors(enabled: boolean, minutes: number): { enabled: boolean; until: string | null };
  /** The CPI CDN store (routes-cdn.ts), when main.ts wired it up. */
  cdn?: CdnStore;
}

const MAX_DEBUG_MINUTES = 240;
const DEFAULT_DEBUG_MINUTES = 15;

const oneLine = (s: string, max: number) => String(s).slice(0, max).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
const log = (msg: string, actor: { email: string }) =>
  console.log(`[${new Date().toISOString()}] [CDN-SERVER] ${oneLine(msg, 200)} by ${oneLine(actor.email, 64)}`);

/** A folder path inside www/mix/cpipe: relative, no empty, "." or ".." parts, no backslashes. One trailing slash is fine. */
function cleanPath(v: unknown): string | undefined {
  if (v === undefined || v === "") return "";
  if (typeof v !== "string" || v.length > 400 || v.includes("\0") || v.includes("\\") || v.startsWith("/")) return undefined;
  const parts = v.split("/");
  if (parts[parts.length - 1] === "") parts.pop();
  if (parts.some((p) => p === "" || p === "." || p === "..")) return undefined;
  return parts.join("/");
}

const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

export function cdnServerRoutes(store: CdnServerStore): Record<string, Route> {
  return {
    "/cdnserver/status": {
      method: "GET", action: "cdn.view",
      run: () => ({ status: 200, json: store.status() }),
    },

    "/cdnserver/content": {
      method: "GET", action: "cdn.view",
      run: () => ({ status: 200, json: { entries: store.content() } }),
    },

    "/cdnserver/files": {
      method: "POST", action: "cdn.view",
      run(body) {
        if (body !== undefined && body !== null && typeof body !== "object") return bad("body must be an object");
        const path = cleanPath(body?.path);
        if (path === undefined) return bad("path must be a folder inside cpipe, like AssetBundles/windows64");
        const r = store.files(path);
        return r.ok ? { status: 200, json: r } : { status: r.status, json: { error: r.error } };
      },
    },

    "/cdnserver/content/rescan": {
      method: "POST", action: "cdn.publish",
      run(body, actor) {
        if (body !== undefined && body !== null && typeof body !== "object") return bad("body must be an object");
        const dryRun = body?.dryRun === true;
        const r = store.rescan(dryRun);
        log(`content ${dryRun ? "check" : "rescan"}: ${r.count} bundle(s), +${r.diff.added.length} -${r.diff.removed.length} ~${r.diff.changed.length}`, actor);
        return { status: 200, json: r };
      },
    },

    "/cdnserver/config-version": {
      method: "POST", action: "cdn.publish",
      run(body, actor) {
        if (body !== undefined && body !== null && typeof body !== "object") return bad("body must be an object");
        const version = body?.version;
        if (version !== undefined && !isInt(version, 1, 2_147_483_647)) return bad("version must be a whole number from 1 to 2147483647");
        let r: { before: number; after: number; persisted: boolean };
        try { r = store.bumpConfigVersion(version); } catch (err) { return bad((err as Error).message); }
        log(`boot config version ${r.before} -> ${r.after}${r.persisted ? "" : " (not saved)"}`, actor);
        return { status: 200, json: r };
      },
    },

    "/cdnserver/debug-errors": {
      method: "POST", action: "cdn.edit",
      run(body, actor) {
        if (!body || typeof body !== "object" || typeof body.enabled !== "boolean") return bad("enabled (true or false) required");
        const minutes = body.minutes === undefined ? DEFAULT_DEBUG_MINUTES : body.minutes;
        if (body.enabled && !isInt(minutes, 1, MAX_DEBUG_MINUTES)) return bad(`minutes must be 1-${MAX_DEBUG_MINUTES}`);
        const r = store.setDebugErrors(body.enabled, minutes);
        log(`debug error pages ${r.enabled ? `on until ${r.until}` : "off"}`, actor);
        return { status: 200, json: r };
      },
    },
  };
}

export function startAdminListener(secret: string, port: number, store: CdnServerStore): http.Server {
  const routes = { ...cdnServerRoutes(store), ...(store.cdn ? cdnRoutes(store.cdn) : {}) };
  return startSignedListener("cdn-server", secret, port, routes);
}