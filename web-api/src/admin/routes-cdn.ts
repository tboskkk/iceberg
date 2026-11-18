// The CDN list for the panel: GET /cdn (cdn.view) and POST /cdn/save
// (cdn.edit, full replacement). The storage functions come in through deps
// so the server's own module instance is used.
import { badRequest as bad, type Route } from "../../../admin-panel/shared/listener.ts";
// Nothing here may import from outside admin/ at run time: on the box this
// folder is a separate copy (deploy-admin.sh). The server's own validator
// comes in through deps, like the storage functions.
import type { CdnConfig } from "../services/cdnManifest.ts";

export interface CdnStore {
  get(): CdnConfig;
  set(c: CdnConfig): void;
  validate(v: unknown): { ok: true; config: CdnConfig } | { ok: false; error: string };
  /** Imported content releases, newest first. */
  listReleases(): unknown[];
  /** Imports a zip the panel staged (by its own random name) as a release; deletes the staged file. */
  importStaged(staged: unknown, id: unknown): { status: number; json: unknown };
  /** Copies each row's online flag from the stored config: a save can't add or drop it. */
  mergeModes(next: CdnConfig, current: CdnConfig): CdnConfig;
  overview(): unknown;
  goLive(id: unknown, expectSetAt: unknown, actor: string): { status: number; json: unknown };
  withdraw(clientVersion: unknown, expectSetAt: unknown, actor: string): { status: number; json: unknown };
  deleteRelease(id: unknown): { status: number; json: unknown };
  setRequiredPacks(clientVersion: unknown, packs: unknown): { ok: true } | { ok: false; error: string };
  tokens: {
    create(label: string, createdBy: string): { id: number; token: string };
    revoke(id: unknown): boolean;
    list(): unknown[];
    uploads(limit?: number): unknown[];
  };
}

const oneLine = (s: string, max: number) => s.slice(0, max).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

export function cdnRoutes(cdn: CdnStore): Record<string, Route> {
  return {
    "/cdn": { method: "GET", action: "cdn.view", run: () => ({ status: 200, json: { config: cdn.get() } }) },
    "/cdn/releases": { method: "GET", action: "cdn.view", run: () => ({ status: 200, json: { releases: cdn.listReleases() } }) },
    "/cdn/releases/import": {
      method: "POST", action: "cdn.edit",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const r = cdn.importStaged(body.staged, body.id);
        console.log(`[${new Date().toISOString()}] [CDN] release import id=${oneLine(String(body.id), 40)} → ${r.status} by ${oneLine(actor.email, 64)}`);
        return r;
      },
    },
    "/cdn/overview": { method: "GET", action: "cdn.view", run: () => ({ status: 200, json: cdn.overview() }) },
    "/cdn/golive": {
      method: "POST", action: "cdn.publish",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const r = cdn.goLive(body.id, body.expectSetAt, actor.email);
        console.log(`[${new Date().toISOString()}] [CDN] go live ${oneLine(String(body.id), 40)} → ${r.status} by ${oneLine(actor.email, 64)}`);
        return r;
      },
    },
    "/cdn/withdraw": {
      method: "POST", action: "cdn.publish",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const r = cdn.withdraw(body.clientVersion, body.expectSetAt, actor.email);
        console.log(`[${new Date().toISOString()}] [CDN] withdraw ${oneLine(String(body.clientVersion), 20)} → ${r.status} by ${oneLine(actor.email, 64)}`);
        return r;
      },
    },
    "/cdn/required-packs": {
      method: "POST", action: "cdn.publish",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const r = cdn.setRequiredPacks(body.clientVersion, body.packs);
        console.log(`[${new Date().toISOString()}] [CDN] required packs ${oneLine(String(body.clientVersion), 20)} → ${r.ok ? "ok" : "refused"} by ${oneLine(actor.email, 64)}`);
        return r.ok ? { status: 200, json: { ok: true } } : bad(r.error);
      },
    },
    "/cdn/releases/delete": {
      method: "POST", action: "cdn.edit",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const r = cdn.deleteRelease(body.id);
        console.log(`[${new Date().toISOString()}] [CDN] delete ${oneLine(String(body.id), 40)} → ${r.status} by ${oneLine(actor.email, 64)}`);
        return r;
      },
    },
    "/cdn/tokens": { method: "GET", action: "cdn.edit", run: () => ({ status: 200, json: { tokens: cdn.tokens.list(), uploads: cdn.tokens.uploads(50) } }) },
    "/cdn/tokens/create": {
      method: "POST", action: "cdn.edit",
      run(body, actor) {
        if (!body || typeof body !== "object" || typeof body.label !== "string") return bad("label required");
        let t: { id: number; token: string };
        try { t = cdn.tokens.create(body.label, actor.email); } catch (e) { return bad((e as Error).message); }
        console.log(`[${new Date().toISOString()}] [CDN] upload token ${t.id} (${oneLine(body.label, 40)}) created by ${oneLine(actor.email, 64)}`);
        return { status: 200, json: t };
      },
    },
    "/cdn/tokens/revoke": {
      method: "POST", action: "cdn.edit",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const ok = cdn.tokens.revoke(body.id);
        console.log(`[${new Date().toISOString()}] [CDN] upload token ${oneLine(String(body.id), 12)} revoke → ${ok} by ${oneLine(actor.email, 64)}`);
        return ok ? { status: 200, json: { ok: true } } : { status: 404, json: { error: "no live token with that id" } };
      },
    },
    "/cdn/save": {
      method: "POST", action: "cdn.edit",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const current = cdn.get();
        const expect = body.expectSetAt ?? null;
        if (expect !== (current.setAt ?? null)) return { status: 409, json: { error: "stale" } };
        const v = cdn.validate({ enabled: body.enabled, entries: body.entries });
        if (!v.ok) return bad(v.error);
        const next = cdn.mergeModes(v.config, current);
        if (body.dryRun === true) return { status: 200, json: { config: next } };
        const config: CdnConfig = { ...next, setBy: actor.email, setAt: new Date().toISOString() };
        cdn.set(config);
        console.log(`[${new Date().toISOString()}] [CDN] config set enabled=${config.enabled} entries=${config.entries.length} by ${oneLine(actor.email, 64)}`);
        return { status: 200, json: { config } };
      },
    },
  };
}
