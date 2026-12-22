// Fallback (non-Cloudflare) login routes, active only when no
// CF_ACCESS_TEAM/CF_ACCESS_AUD is configured. The login page and its
// credential check necessarily run before the pipeline (there is no staff
// identity yet); everything after sign-in - including POST /logout - goes
// through the pipeline like any other route. Credential verification is
// delegated to the web API's signed /login/verify route; a pre-existing
// staff row for the username is required before a session is issued.
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { PanelConfig } from "../config.ts";
import { htmlResponse, withHeaders, type RouteDef } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { ADMIN_SESSION_COOKIE, SESSION_TTL_S, loginPage, safeNext, sessionSecretFor, signAdminSession, verifyAdminSession } from "../session.ts";
import { RateLimiter } from "../web.ts";

export interface FallbackLogin {
  /** Pipeline routes for fallback mode (sign-out). */
  routes: Record<string, RouteDef>;
  /**
   * Pre-pipeline handling for GET/POST /login and, before sign-in, the fixed
   * /static/* files (so the login page's CSS/fonts load). Returns null to
   * fall through to the normal pipeline.
   */
  handle(req: Request, url: URL, staticRoutes: Record<string, RouteDef>): Promise<Response | null>;
}

export function makeFallbackLogin(cfg: PanelConfig, clients: Clients, store: Store): FallbackLogin | null {
  if (cfg.team) return null;

  const attempts = new RateLimiter(5);
  const auditLogin = (actor: string, role: string, result: "ok" | "denied", detail: string) => {
    try { appendAudit(store, { actor, role, action: "panel.login", target: null, params: null, reason: null, result, detail }); }
    catch (err) { console.error(`[PANEL] audit write failed (panel.login): ${(err as Error).message}`); }
  };

  const routes: Record<string, RouteDef> = {
    // Sign-out goes through the pipeline like every other POST (CSRF
    // included); it just clears the cookie.
    "POST /logout": {
      action: "dashboard.view", method: "POST",
      async run() {
        return withHeaders(new Response(null, {
          status: 303,
          headers: { Location: "/login", "Set-Cookie": `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` },
        }));
      },
    },
  };

  async function handle(req: Request, url: URL, staticRoutes: Record<string, RouteDef>): Promise<Response | null> {
    const loginDest = safeNext(url.searchParams.get("next"));
    if (req.method === "GET" && url.pathname === "/login") {
      if (verifyAdminSession(sessionSecretFor(cfg.csrfKey), req.headers.get("cookie"))) {
        return withHeaders(new Response(null, { status: 303, headers: { Location: loginDest } }));
      }
      return htmlResponse(loginPage(undefined, loginDest), 200);
    }
    if (req.method === "POST" && url.pathname === "/login") {
      const failed = (actor: string, role: string) => {
        auditLogin(actor || "login", role, "denied", "login failed");
        return htmlResponse(loginPage("Invalid username, password, or not an admin.", loginDest), 401);
      };
      let form: FormData;
      try { form = await req.formData(); } catch { return failed("", "none"); }
      const username = String(form.get("username") ?? "").trim();
      const password = String(form.get("password") ?? "");
      const next = safeNext(String(form.get("next") ?? "") || null);
      if (username && !attempts.hit(username.toLowerCase())) {
        auditLogin(username.toLowerCase(), "none", "denied", "login rate limited");
        return htmlResponse(loginPage("Too many sign-in attempts. Wait a minute and try again.", loginDest), 429);
      }
      // The web API checks the game password and staff role; the panel signs
      // as a plain moderator (dashboard.view) because there is no staff
      // identity yet. A failure here covers unknown user, wrong password
      // and non-staff game account alike.
      const verified = await clients.callWebApi({ email: "login", role: "moderator", extras: [] }, "dashboard.view", "POST", "/login/verify", { username, password });
      if (!verified.ok || verified.status !== 200 || typeof verified.json?.username !== "string" || typeof verified.json?.swid !== "string") {
        return failed(username.toLowerCase(), "none");
      }
      const canonical: string = verified.json.username;
      const swid: string = verified.json.swid;
      const email = canonical.toLowerCase();
      // Whoever the game account belongs to does not become a panel owner
      // here: a staff row must already exist (PANEL_OWNERS or created by an
      // owner) and the panel role is its.
      const staff = store.getStaff(email);
      if (!staff || staff.disabled) return failed(email, staff?.role ?? "none");
      if (staff.linkedSwid && staff.linkedSwid.toLowerCase() !== swid.toLowerCase()) return failed(email, staff.role);
      if (!staff.linkedSwid) {
        // Direct write: upsertStaff insists on an email-shaped address,
        // which a game username may not be.
        const now = Date.now();
        store.db.query(`INSERT INTO staff (email, role, extras, linked_swid, disabled, added_by, added_at, updated_at, config_owner)
          VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)
          ON CONFLICT(email) DO UPDATE SET linked_swid = excluded.linked_swid, updated_at = excluded.updated_at`)
          .run(email, staff.role, JSON.stringify(staff.extras), swid, email, now, now, staff.isConfigOwner ? 1 : 0);
      }
      auditLogin(email, staff.role, "ok", "login");
      const token = signAdminSession(sessionSecretFor(cfg.csrfKey), canonical);
      const secure = url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
      return withHeaders(new Response(null, {
        status: 303,
        headers: {
          Location: next,
          "Set-Cookie": `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_S}${secure ? "; Secure" : ""}`,
        },
      }));
    }
    // The login page (and fonts) must load before anyone is signed in.
    if (req.method === "GET" && url.pathname.startsWith("/static/")) {
      const def = staticRoutes[`${req.method} ${url.pathname}`];
      if (def) return withHeaders(await def.run({} as any));
    }
    return null;
  }

  return { routes, handle };
}
