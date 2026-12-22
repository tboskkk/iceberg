// The web API's admin routes, served by the shared signed listener
// (admin-panel/shared/listener.ts) on 127.0.0.1:8091.
import http from "node:http";
import type { Database } from "bun:sqlite";
import { startSignedListener, badRequest as bad, type Reply, type Route } from "../../../admin-panel/shared/listener.ts";
import { dailiesRoutes, type DailiesStore } from "./routes-dailies.ts";
import { partiesRoutes, type PartiesStore } from "./routes-parties.ts";
import { cfcRoutes, type CfcStore } from "./routes-cfc.ts";
import { unlockRole } from "./role-lock.ts";
import type { Actor } from "../../../admin-panel/shared/signing.ts";
import { authRoutes } from "./routes-auth.ts";
import { playerRoutes } from "./routes-players.ts";
import { moderationRoutes } from "./routes-moderation.ts";
import { reportRoutes } from "./routes-reports.ts";
import { chatRoutes } from "./routes-chat.ts";

const GAME_ROLES = new Set(["player", "moderator", "admin"]);

export interface WebApiDeps {
  rawDb: Database;
  findUsernameNoCase(name: string): string | null;
  getPlayerIdentityAndRole(swid: string): { username: string; role: string | null } | null;
  effectiveRole(username: string, stored: string | null): string;
  isStaffAdmin(username: string): boolean;
  /** The server's own services/moderation.ts (same module instance). */
  mod: typeof import("../services/moderation.ts");
  /** The server's own services/chatLog.ts (same module instance). */
  chat: typeof import("../services/chatLog.ts");
  getActiveSessionBySwid(swid: string): unknown;
  /** The server's own services/playerData.ts (same module instance): playtime for directory rows. */
  playerData: typeof import("../services/playerData.ts");
  /** The server's own services/lastLogin.ts (same module instance): the last-login column for directory rows. */
  lastLogin: typeof import("../services/lastLogin.ts");
  // Database helpers for player-admin.ts (the server's own database.ts).
  getPlayerBySwid(swid: string): any;
  getFullPlayerData(username: string): any;
  getPlayerProfile(username: string): any;
  updatePlayerProfile(username: string, colour: number, daysOld: number): any;
  setPlayerDisplayName(swid: string, name: string): boolean;
  setPlayerEmails(swid: string, emails: { email?: string | null; parentEmail?: string | null }): any;
  usernameTakenNoCase(name: string): boolean;
  isDisplayNameTaken(name: string, swid: string): boolean;
  setMascotXP(username: string, mascot: string, xp: number): any;
  getOrCreateQuest(username: string, questId: string): any;
  updateQuestStatus(username: string, questId: string, status: number, timesCompleted: number, when: string): any;
  setPlayerRole(username: string, role: string): boolean;
  isReservedStaffName(name: string): boolean;
  isStaffRole(v: unknown): boolean;
  notifyRoleUpdate(username: string, role: string): unknown;
  checkName(name: string): { ok: boolean; name: string; reason?: string };
  normalizeEmail(value: unknown): string | null;
  isValidEmail(email: string): boolean;
  logSafe(value: unknown, max?: number): string;
  /** Mix client tokens (config.mix.lobby.clientTokens), hashed in player-admin.ts. */
  mixClientTokens: string[];
  getPlayerPassword(swid: string): string | null;
  /** The server's own utils/passwords.ts (same module instance). */
  passwords: typeof import("../utils/passwords.ts");
  /** The server's own services/avatarImages.ts (same module instance): penguin pictures for the directory. */
  avatarImages: typeof import("../services/avatarImages.ts");
  dailies: DailiesStore;
  parties: PartiesStore;
  cfc: CfcStore;
}

export type Handler = (body: any, deps: WebApiDeps, actor: Actor) => Reply | Promise<Reply>;
export type RouteTable = Record<string, { method: "GET" | "POST"; action: string; maxBody?: number; run: Handler }>;


const roleRoutes: RouteTable = {
  "/health": { method: "GET", action: "dashboard.view", run: () => ({ status: 200, json: { ok: true } }) },

  // Read-only lookup, so admins viewing the Staff page can use it.
  "/player/resolve": {
    method: "POST", action: "staff.view",
    run(body, d) {
      const q = body?.query;
      if (typeof q !== "string" || q.length === 0 || q.length > 128) return bad("query must be a username or swid");
      let swid: string | null = null, username: string | null = null;
      if (q.startsWith("{")) {
        swid = q;
        username = d.getPlayerIdentityAndRole(q)?.username ?? null;
      } else {
        username = d.findUsernameNoCase(q);
        if (username) swid = (d.rawDb.query("SELECT swid FROM player_identity WHERE username = ? LIMIT 1").get(username) as { swid: string } | null)?.swid ?? null;
      }
      if (!username || !swid) return { status: 404, json: { error: "unknown player" } };
      const stored = (d.rawDb.query("SELECT role FROM players WHERE username = ?").get(username) as { role: string | null } | null)?.role ?? null;
      return { status: 200, json: { swid, username, role: d.effectiveRole(username, stored), configAdmin: d.isStaffAdmin(username) } };
    },
  },

  "/role": {
    method: "POST", action: "role.sync",
    run(body, d) {
      const { username, role } = body ?? {};
      if (typeof username !== "string" || !GAME_ROLES.has(role)) return bad("username and role (player|moderator|admin) required");
      const canonical = d.findUsernameNoCase(username);
      if (!canonical) return { status: 404, json: { error: "unknown username" } };
      if (d.isStaffAdmin(canonical)) return { status: 409, json: { error: "config admin" } };
      // Panel syncs never lock a role: clear any legacy lock, then set the
      // role plainly so it stays changeable in-game and on the Players page.
      unlockRole(d.rawDb, canonical);
      d.setPlayerRole(canonical, role);
      return { status: 200, json: { username: canonical, role } };
    },
  },

  "/role/unlock": {
    method: "POST", action: "role.sync",
    run(body, d) {
      const username = body?.username;
      if (typeof username !== "string") return bad("username required");
      unlockRole(d.rawDb, d.findUsernameNoCase(username) ?? username);
      return { status: 200, json: { ok: true } };
    },
  },
};

export function startAdminListener(secret: string, port: number, deps: WebApiDeps): http.Server {
  const bound: Record<string, Route> = {};
  const routes: RouteTable = { ...roleRoutes, ...authRoutes, ...playerRoutes, ...moderationRoutes, ...reportRoutes, ...chatRoutes };
  for (const [path, r] of Object.entries(routes)) bound[path] = { method: r.method, action: r.action, ...(r.maxBody ? { maxBody: r.maxBody } : {}), run: (body, actor) => r.run(body, deps, actor) };
  Object.assign(bound, dailiesRoutes(deps.dailies), partiesRoutes(deps.parties), cfcRoutes(deps.cfc));
  return startSignedListener("web-api", secret, port, bound);
}
