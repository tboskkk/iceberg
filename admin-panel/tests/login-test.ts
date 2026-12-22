// Fallback (non-Cloudflare) login: with CF_ACCESS_TEAM/AUD unset, the panel
// signs staff in with their game username/password (checked by the web API),
// but only when a staff row already exists for that username. CSRF is still
// required on POSTs, attempts are rate limited, and logins are audited.
import { Database } from "bun:sqlite";
import { makeChecker } from "../../tools/lib/harness.ts";
import { createPlayer } from "../../tools/lib/mix-client.ts";
import { openStore } from "../src/store.ts";
import { queryAudit } from "../src/audit.ts";
import { hashPassword } from "../../web-api/src/utils/passwords.ts";
import { startStack } from "./lib/panel.ts";

const { check, finish } = makeChecker();
const s = await startStack(["boss@x.com"]);
const api = s.servers.api;

const ADM = "{login-admin}", MODU = "{login-mod}", PLAIN = "{login-plain}", NOROW = "{login-norow}", RATE = "{login-rate}";
for (const [swid, name] of [[ADM, "LoginAdmin"], [MODU, "LoginMod"], [PLAIN, "LoginPlain"], [NOROW, "LoginNorow"], [RATE, "LoginRate"]] as const) {
  await createPlayer(api.base, api.dbPath, swid, name);
}

const db = new Database(api.dbPath);
const usernameOf = (swid: string) => (db.query("SELECT username FROM player_identity WHERE swid = ?").get(swid) as { username: string }).username;
const names: Record<string, string> = Object.fromEntries([ADM, MODU, PLAIN, NOROW, RATE].map((swid) => [swid, usernameOf(swid)]));
for (const [swid, pw] of [[ADM, "admin-pass-1"], [MODU, "mod-pass-1234"], [PLAIN, "plain-pass-1"], [NOROW, "norow-pass-1"], [RATE, "rate-pass-123"]] as const) {
  db.query("UPDATE player_identity SET password_hash = ? WHERE swid = ?").run(await hashPassword(pw), swid);
}
db.query("UPDATE players SET role = 'admin' WHERE username = ?").run(names[ADM]);
db.query("UPDATE players SET role = 'admin' WHERE username = ?").run(names[NOROW]);
db.query("UPDATE players SET role = 'admin' WHERE username = ?").run(names[RATE]);
db.query("UPDATE players SET role = 'moderator' WHERE username = ?").run(names[MODU]);
db.close();

// Restart the panel in fallback mode. ADM/MODU/RATE are config owners (their
// lowercased game usernames); NOROW deliberately is not.
await s.restartPanel({
  CF_ACCESS_TEAM: "", CF_ACCESS_AUD: "",
  PANEL_OWNERS: `boss@x.com,${names[ADM].toLowerCase()},${names[MODU].toLowerCase()},${names[RATE].toLowerCase()}`,
});

const panel = s.panel;
const port = new URL(panel).port;
const get = (path: string, cookie?: string) => fetch(panel + path, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });
const postLogin = (username: string, password: string) =>
  fetch(panel + "/login", { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username, password }) });
const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0]!;

try {
  let r = await get("/");
  check(r.status === 302 && (r.headers.get("location") ?? "").startsWith("/login"), "without a session, / redirects to /login");
  r = await get("/login");
  const loginText = await r.text();
  check(r.status === 200 && loginText.includes('name="username"') && loginText.includes('name="password"'), "the login page renders");
  check(!!r.headers.get("content-security-policy"), "the login page carries the security headers");
  check((await get("/static/panel.css")).status === 200, "panel.css loads before sign-in");
  r = await get("/static/avatar-bg.png");
  check(r.status === 200 && (r.headers.get("content-type") ?? "").includes("image/png"), "avatar-bg.png loads before sign-in");

  r = await postLogin(names[ADM], "wrong-password");
  check(r.status === 401 && (await r.text()).includes("Invalid username, password, or not an admin."), "a wrong password is refused generically");
  r = await postLogin(names[PLAIN], "plain-pass-1");
  check(r.status === 401, "a plain player's correct password still can't log in");
  r = await postLogin(names[NOROW], "norow-pass-1");
  check(r.status === 401, "a game admin with no staff row can't log in (no auto-provisioning)");

  // A pre-created staff row (disabled at first) is the way in; the panel
  // role comes from the row, and the game account gets linked on login.
  const db2 = new Database(s.dbPath);
  const now = Date.now();
  db2.query("INSERT INTO staff (email, role, extras, linked_swid, disabled, added_by, added_at, updated_at, config_owner) VALUES (?, 'admin', '[]', NULL, 1, 'boss@x.com', ?, ?, 0)").run(names[NOROW].toLowerCase(), now, now);
  db2.close();
  r = await postLogin(names[NOROW], "norow-pass-1");
  check(r.status === 401, "a disabled staff row can't log in");
  const db3 = new Database(s.dbPath);
  db3.query("UPDATE staff SET disabled = 0 WHERE email = ?").run(names[NOROW].toLowerCase());
  db3.close();
  r = await postLogin(names[NOROW], "norow-pass-1");
  check(r.status === 303, "an enabled staff row can log in");
  const norowCookie = cookieOf(r);
  const db4 = new Database(s.dbPath);
  const linked = (db4.query("SELECT linked_swid FROM staff WHERE email = ?").get(names[NOROW].toLowerCase()) as any)?.linked_swid;
  db4.close();
  check(linked === NOROW, "first login linked the game account");
  const norowMe = await (await get("/me", norowCookie)).text();
  check(norowMe.includes("<dd>admin</dd>"), "the panel role comes from the staff row, not the game account");

  // Config-owner moderator: full flow, CSRF still required (better than .bak).
  r = await postLogin(names[MODU], "mod-pass-1234");
  const setCookie = r.headers.get("set-cookie") ?? "";
  check(r.status === 303 && setCookie.includes("admin_panel_session=") && setCookie.includes("HttpOnly") && setCookie.includes("Max-Age=604800"), "a game moderator with a staff row gets an HttpOnly session cookie with a real expiry");
  const cookie = cookieOf(r);
  check((await get("/", cookie)).status === 200, "the session cookie opens the panel");
  check((await get("/login", cookie)).status === 303, "already signed in: /login redirects back to the panel");
  const meText = await (await get("/me", cookie)).text();
  const csrf = meText.match(/name="_csrf" value="([0-9a-f]{64})"/)?.[1] ?? "";
  check(csrf.length === 64, "pages carry a CSRF token in fallback mode too");
  const origin = `http://127.0.0.1:${port}`;
  const note = (token: string | null) => {
    const body = new URLSearchParams({ body: "fallback mode note" });
    if (token) body.set("_csrf", token);
    return fetch(panel + `/players/${encodeURIComponent(MODU)}/notes`, { method: "POST", redirect: "manual", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" }, body });
  };
  r = await note(null);
  check(r.status === 403, "a POST without the CSRF token is refused (no .bak-style waiver)");
  r = await note(csrf);
  check(r.status === 303, "a POST with the token works in fallback mode");

  r = await fetch(panel + "/logout", { method: "POST", redirect: "manual", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
  check(r.status === 303 && (r.headers.get("location") ?? "").startsWith("/login") && (r.headers.get("set-cookie") ?? "").includes("Max-Age=0"), "signing out clears the cookie");

  const store = openStore(s.dbPath, ["boss@x.com"]);
  check(queryAudit(store, { action: "panel.login", limit: 50 }).some((a) => a.result === "ok" && a.actor === names[MODU].toLowerCase()), "logins are audited");

  // Rate limiting last (it locks that username for a minute).
  for (let i = 0; i < 5; i++) r = await postLogin(names[RATE], "wrong-password");
  check(r.status === 401, "the first five bad attempts are ordinary failures");
  r = await postLogin(names[RATE], "wrong-password");
  check(r.status === 429, "the sixth attempt is rate limited");
} finally {
  await s.stop();
}
finish();
process.exit(0);
