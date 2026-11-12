// The admin panel service. Binds 127.0.0.1 only; cloudflared publishes it
// behind Cloudflare Access. See README.md / DEPLOY.md.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "./config.ts";
import { AccessVerifier } from "./access-jwt.ts";
import { openStore } from "./store.ts";
import { queryAudit } from "./audit.ts";
import { makeClients } from "./clients.ts";
import { makePipeline, withHeaders, type RouteDef } from "./pipeline.ts";
import { page, errorPage } from "./pages/layout.ts";
import { dashboardBody } from "./pages/dashboard.ts";
import { meBody } from "./pages/me.ts";
import { html } from "./web.ts";
import { makeRoleSync } from "./role-sync.ts";
import { staffRoutes } from "./pages/staff.ts";
import { auditRoutes } from "./pages/audit.ts";
import { cdnRoutes } from "./pages/cdn.ts";

let cfg;
try {
  cfg = loadConfig(process.env);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const store = openStore(cfg.dbPath, cfg.owners);
const verifier = new AccessVerifier({
  team: cfg.team, aud: cfg.aud,
  fetchKeys: cfg.testJwksFile ? async () => JSON.parse(readFileSync(cfg.testJwksFile!, "utf8")) : undefined,
});
const clients = makeClients(cfg.webapiUrl, cfg.gameUrl, cfg.secret);
const pipeline = makePipeline(cfg, verifier, store);

const STATIC_DIR = resolve(import.meta.dir, "../static");
const staticFile = (name: string, type: string): RouteDef => {
  const body = readFileSync(`${STATIC_DIR}/${name}`);
  return { action: "dashboard.view", method: "GET", run: async () => new Response(body, { headers: { "Content-Type": type, "Cache-Control": "private, max-age=300" } }) };
};

const SSE_TICK_MS = 5000;
const SSE_MAX_MS = 10 * 60_000; // the browser reconnects, which re-checks Access and the staff list

const routes: Record<string, RouteDef> = {
  "GET /": {
    action: "dashboard.view", method: "GET",
    run: async ({ staff, csrf }) => page({ title: "Dashboard", staff, csrf, body: dashboardBody() }),
  },
  "GET /live/dashboard": {
    action: "dashboard.view", method: "GET",
    async run({ actor, req }) {
      const enc = new TextEncoder();
      const started = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stream = new ReadableStream({
        start(ctl) {
          const close = () => { clearTimeout(timer); try { ctl.close(); } catch { /* already closed */ } };
          req.signal.addEventListener("abort", close);
          const tick = async () => {
            const staff = store.getStaff(actor.email);
            if (!staff || staff.disabled || Date.now() - started > SSE_MAX_MS) return close();
            const [w, g] = await Promise.all([
              clients.callWebApi(actor, "dashboard.view", "GET", "/health"),
              clients.callGameServer(actor, "dashboard.view", "GET", "/health"),
            ]);
            const up = (r: typeof w) => (r.ok && r.status === 200 && r.json?.ok === true ? "up" : "down");
            const event = { webapi: up(w), game: up(g), online: g.ok && typeof g.json?.online === "number" ? g.json.online : "?" };
            try { ctl.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`)); } catch { return close(); }
            timer = setTimeout(tick, SSE_TICK_MS);
          };
          tick();
        },
        cancel() { clearTimeout(timer); },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
    },
  },
  "GET /me": {
    action: "dashboard.view", method: "GET",
    run: async ({ staff, csrf }) => page({ title: "Me", staff, csrf, body: meBody(staff, queryAudit(store, { actor: staff.email, limit: 50 })) }),
  },
  "GET /static/live.js": staticFile("live.js", "text/javascript; charset=utf-8"),
  "GET /static/panel.css": staticFile("panel.css", "text/css; charset=utf-8"),
};

const roleSync = makeRoleSync(clients, store);
Object.assign(routes, staffRoutes(store, roleSync), auditRoutes(store), cdnRoutes(clients, store, { dir: cfg.uploadDir, maxBytes: cfg.uploadMaxBytes }));

// Disabled staff (incl. emails taken out of PANEL_OWNERS) lose their game
// role too: now, and every 10 minutes in case a server was down.
const RECONCILE_MS = 10 * 60_000;
const reconcile = () => roleSync.reconcileDisabled().catch((err) => console.error(`[PANEL] reconcile failed: ${(err as Error).message}`));
reconcile();
setInterval(reconcile, RECONCILE_MS);

// Unknown pages still go through the pipeline, so a non-staff request gets
// the same 403 and learns nothing about which pages exist.
const notFound: RouteDef = {
  action: "dashboard.view", method: "GET",
  run: async ({ staff, csrf }) => withHeaders(new Response(page({ title: "Not found", staff, csrf, body: html`<p>No such page.</p>` }).toString(), { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } })),
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: cfg.port,
  idleTimeout: 30,
  // Never Bun's development error page (it shows messages and stacks).
  development: false,
  error(err) {
    console.error(`[PANEL] unhandled: ${err.stack}`);
    return withHeaders(new Response(errorPage(500, "Something went wrong. It has been logged.").toString(), { status: 500, headers: { "Content-Type": "text/html; charset=utf-8" } }));
  },
  fetch(req) {
    const url = new URL(req.url);
    const route = routes[`${req.method} ${url.pathname}`] ?? notFound;
    return pipeline.handle(req, route);
  },
});
console.log(`[PANEL] admin panel on http://127.0.0.1:${server.port} for https://${cfg.host}`);
