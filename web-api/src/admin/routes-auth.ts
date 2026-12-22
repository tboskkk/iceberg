// Fallback (non-Cloudflare) panel login: is this a game staff account's
// password? The panel signs this as a moderator for dashboard.view (it has
// no staff identity yet - loopback + the shared secret are the protections
// here, same as every other route). Every failure is the same 401 so the
// response doesn't say which part was wrong. The panel still requires a
// pre-existing staff row before it issues a session.
import type { RouteTable } from "./routes.ts";

export const authRoutes: RouteTable = {
  "/login/verify": {
    method: "POST", action: "dashboard.view",
    async run(body, d) {
      const invalid = { status: 401, json: { error: "invalid username or password" } };
      const username = typeof body?.username === "string" ? body.username.trim() : "";
      const password = typeof body?.password === "string" ? body.password : "";
      if (!username || username.length > 64 || !password || password.length > 256) return invalid;
      const canonical = d.findUsernameNoCase(username);
      if (!canonical) return invalid;
      const idRow = d.rawDb.query("SELECT swid FROM player_identity WHERE username = ? LIMIT 1").get(canonical) as { swid: string } | null;
      if (!idRow) return invalid;
      const storedHash = d.getPlayerPassword(idRow.swid);
      if (!storedHash) return invalid;
      const verified = await d.passwords.verifyPassword(password, storedHash);
      if (!verified.ok) return invalid;
      const roleRow = d.rawDb.query("SELECT role FROM players WHERE username = ? LIMIT 1").get(canonical) as { role: string | null } | null;
      const gameRole = d.effectiveRole(canonical, roleRow?.role ?? null);
      if (gameRole !== "admin" && gameRole !== "moderator") return invalid;
      return { status: 200, json: { username: canonical, swid: idRow.swid, gameRole } };
    },
  },
};
