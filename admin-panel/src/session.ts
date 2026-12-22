// Fallback login (used only when CF_ACCESS_TEAM/CF_ACCESS_AUD are unset):
// a signed session cookie after the web API verifies the game account's
// password. Unlike admin-panel.bak's version, the cookie is signed with a
// key derived from (not equal to) the CSRF key, carries a real Max-Age, the
// login page is CSP-clean (panel.css classes, security headers applied by
// the caller), and the pipeline still requires a CSRF token on POSTs.
import crypto from "node:crypto";
import { html, type SafeHtml } from "./web.ts";

export const ADMIN_SESSION_COOKIE = "admin_panel_session";
export const SESSION_TTL_S = 7 * 24 * 60 * 60;

/** Domain-separated signing key for session cookies, derived from PANEL_CSRF_KEY. */
export const sessionSecretFor = (csrfKey: string): string =>
  crypto.createHash("sha256").update(`admin-panel-session:${csrfKey}`).digest("hex");

export function signAdminSession(secret: string, username: string): string {
  const exp = Date.now() + SESSION_TTL_S * 1000;
  const payload = Buffer.from(JSON.stringify({ u: username, exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyAdminSession(secret: string, cookieHeader: string | null): { username: string } | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${ADMIN_SESSION_COOKIE}=([^;]+)`));
  if (!match) return null;
  const parts = decodeURIComponent(match[1]!).split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac("sha256", secret).update(payload!).digest("base64url");
  if (sig!.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig!), Buffer.from(expected))) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
    if (!data.u || typeof data.exp !== "number" || Date.now() > data.exp) return null;
    return { username: String(data.u) };
  } catch {
    return null;
  }
}

/** A path on this panel, safe to send the browser to after login (no open redirects). */
export const safeNext = (v: string | null | undefined): string =>
  v && v.startsWith("/") && !v.startsWith("//") && !v.includes("\\") ? v : "/";

export function loginPage(error?: string, next?: string): SafeHtml {
  const dest = next && next !== "/" ? html`<input type="hidden" name="next" value="${next}">` : html``;
  const err = error ? html`<p class="error">${error}</p>` : html``;
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Admin Panel Login · Glacier</title>
  <link rel="stylesheet" href="/static/panel.css">
</head>
<body class="loginwrap">
  <form method="post" action="/login" class="logincard">
    <h1>Admin Panel Login</h1>
    ${err}${dest}
    <label>Username
      <input type="text" name="username" required autocomplete="username" maxlength="64">
    </label>
    <label>Password
      <input type="password" name="password" required autocomplete="current-password" maxlength="256">
    </label>
    <button type="submit">Sign in</button>
  </form>
</body>
</html>`;
}
