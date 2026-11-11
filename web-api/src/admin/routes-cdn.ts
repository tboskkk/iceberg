// The CDN list for the panel: GET /cdn (cdn.view) and POST /cdn/save
// (cdn.edit, full replacement). The storage functions come in through deps
// so the server's own module instance is used.
import { badRequest as bad, type Route } from "../../../admin-panel/shared/listener.ts";
import { validateCdnConfig, type CdnConfig } from "../services/cdnManifest.ts";
import { logSafe } from "../utils/logSafe.ts";

export interface CdnStore { get(): CdnConfig; set(c: CdnConfig): void }

export function cdnRoutes(cdn: CdnStore): Record<string, Route> {
  return {
    "/cdn": { method: "GET", action: "cdn.view", run: () => ({ status: 200, json: { config: cdn.get() } }) },
    "/cdn/save": {
      method: "POST", action: "cdn.edit",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const current = cdn.get();
        const expect = body.expectSetAt ?? null;
        if (expect !== (current.setAt ?? null)) return { status: 409, json: { error: "stale" } };
        const v = validateCdnConfig({ enabled: body.enabled, entries: body.entries });
        if (!v.ok) return bad(v.error);
        if (body.dryRun === true) return { status: 200, json: { config: v.config } };
        const config: CdnConfig = { ...v.config, setBy: actor.email, setAt: new Date().toISOString() };
        cdn.set(config);
        console.log(`[${new Date().toISOString()}] [CDN] config set enabled=${config.enabled} entries=${config.entries.length} by ${logSafe(actor.email, 64)}`);
        return { status: 200, json: { config } };
      },
    },
  };
}
