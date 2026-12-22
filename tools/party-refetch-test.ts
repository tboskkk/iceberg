// POST /parties/refresh on the game server's admin listener: refreshes the party
// state, then sends party.refetch to every signed-in session (and to no one else).
// If the refresh fails, it answers 502 and sends nothing.
import { makeChecker } from "./lib/harness.ts";
import { startSignedListener } from "../admin-panel/shared/listener.ts";
import { signHeaders, type Actor } from "../admin-panel/shared/signing.ts";
import { gameRoutes, type GameDeps } from "../smartfox-server/src/admin/routes.ts";
import { refetchPacket } from "../smartfox-server/src/parties.ts";

const { check, finish } = makeChecker();
const SECRET = "f".repeat(64);
const PORT = 18892 + (process.pid % 300);
const owner: Actor = { email: "owner@x.com", role: "owner", extras: [] };
const admin: Actor = { email: "admin@x.com", role: "admin", extras: [] };

const sent: string[] = [];
const mk = (id: string, signedLogin: boolean) => ({ session: { signedLogin } as any, send: (p: unknown) => { sent.push(`${id}:${(p as any)?.tag ?? "packet"}`); }, close() {} });
let refreshes = 0;
let refreshOk = true;
let order: string[] = [];
const deps = {
  getAll: () => [mk("a", true), mk("b", true), mk("u", false)],
  refreshParties: async () => { order.push("refresh-start"); await Bun.sleep(30); refreshes++; order.push("refresh-done"); return refreshOk; },
  refetchPacket: () => ({ tag: "refetch" }),
} as unknown as GameDeps;
const wrapped = deps as any;
const origGetAll = wrapped.getAll;
wrapped.getAll = () => { order.push("send"); return origGetAll(); };

const server = startSignedListener("game-server", SECRET, PORT, gameRoutes(deps));
const call = async (actor: Actor, action: string) => {
  const path = "/parties/refresh", raw = JSON.stringify({});
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...signHeaders(SECRET, "POST", path, raw, actor, action) }, body: raw });
      return { status: res.status, json: await res.json().catch(() => null) as any };
    } catch { await Bun.sleep(100); }
  }
  throw new Error("listener never came up");
};

try {
  let r = await call(owner, "parties.edit");
  check(r.status === 200 && r.json?.sent === 2, `owner: 200, sent to 2 (${JSON.stringify(r)})`);
  check(refreshes === 1, "party state refreshed once");
  check(sent.join() === "a:refetch,b:refetch", `one packet per signed-in session, none to unsigned (${sent})`);
  check(order.join() === "refresh-start,refresh-done,send", `refreshes first, then sends (${order})`);
  r = await call(admin, "parties.edit");
  check(r.status === 403 && refreshes === 1 && sent.length === 2, "admin refused by the listener permission; nothing sent");
  r = await call(owner, "parties.view");
  check(r.status === 403, "signed for another action: 403");
  refreshOk = false;
  r = await call(owner, "parties.edit");
  check(r.status === 502 && refreshes === 2 && sent.length === 2, `a failed refresh answers 502 and sends nothing (${JSON.stringify(r)}, ${sent.length} sent)`);
  const bytes = refetchPacket() as any;
  check(bytes !== undefined && bytes !== null, "refetchPacket builds a packet");
} finally {
  server.close();
}
finish();
