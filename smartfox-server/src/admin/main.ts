// The admin module, loaded by index.ts (the preload shim).
// The supervisor's child inherits BUN_OPTIONS, so this only starts inside
// the game server process itself. It reaches the server's session registry
// through process.cwd() (same module instance the server uses). It must
// never throw.
import { startSignedListener, badRequest, type Route } from "../../../admin-panel/shared/listener.ts";

export const SECRET_OK = /^[0-9a-f]{64,}$/i.test(process.env.ADMIN_PANEL_SECRET ?? "");
export const IS_GAME_SERVER = /[\\/]handshake-server\.ts$/.test(Bun.main);
const GAME_ROLES = new Set(["player", "moderator", "admin"]);

interface Registered { session: { signedLogin: boolean; accountName: string | undefined; role: string } }

try {
  if (IS_GAME_SERVER) {
    if (!SECRET_OK) console.error("[ADMIN] disabled: ADMIN_PANEL_SECRET missing or short");
    else {
      const registry: { getAll(): Registered[] } = await import(`${process.cwd()}/src/session-registry.ts`);
      const signedIn = () => registry.getAll().filter((e) => e.session.signedLogin);
      const routes: Record<string, Route> = {
        "/health": { method: "GET", action: "dashboard.view", run: () => ({ status: 200, json: { ok: true, online: signedIn().length } }) },
        // Same rule as changeRole in commands/role-admin.ts: only sessions
        // whose identity came from a signed login get a staff role.
        "/session-role": {
          method: "POST", action: "role.sync",
          run(body) {
            const { username, role } = body ?? {};
            if (typeof username !== "string" || !GAME_ROLES.has(role)) return badRequest("username and role (player|moderator|admin) required");
            // Exact match: accounts that differ only in case are different
            // accounts. The panel sends the canonical name from the web API.
            let updated = 0;
            for (const e of signedIn()) {
              if (e.session.accountName === username) { e.session.role = role; updated++; }
            }
            return { status: 200, json: { updated } };
          },
        },
      };
      startSignedListener("game-server", process.env.ADMIN_PANEL_SECRET!, Number(process.env.SFS_ADMIN_PORT ?? 8092), routes);
      console.log("[ADMIN] game-server module loaded");
    }
  }
} catch (err) {
  console.error(`[ADMIN] game-server module failed to start: ${(err as Error).message}`);
}
