// The player directory (all players: search, status filter, sort, paging)
// shown on /players below the online list, the sessions list at /sessions
// (Club Penguin Island game sessions + Disney Mix sessions), and the penguin
// pictures the directory rows show. Ported from admin-panel.bak's
// playerAdmin.ts, minus the player editor: the data comes from the web API's
// signed admin listener (/players/directory, /players/sessions, /player/avatar
// there), not a direct import.
import type { Clients } from "../clients.ts";
import { htmlResponse, withHeaders, type RouteCtx, type RouteDef } from "../pipeline.ts";
import { html, playerText, visible, type SafeHtml } from "../web.ts";
import { when } from "./fmt.ts";
import { page } from "./layout.ts";
import { SWID, playerPath, DOWN } from "./shared.ts";

const STATUSES = ["online", "muted", "banned"];
const NOTICES_DELETED = "Account deleted.";

const qs = (o: Record<string, string | number | undefined>) => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return p.length ? `?${p.join("&")}` : "";
};
const num = (n: number) => n.toLocaleString("en-US");
const playtime = (s: number | null | undefined) => {
  if (s === null || s === undefined || !Number.isFinite(Number(s))) return "–";
  const t = Math.max(0, Math.floor(Number(s)));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60);
  return h > 0 ? `${num(h)}h ${m}m` : `${m}m`;
};
const option = (value: string | number, label: string, current: string | number) =>
  html`<option value="${value}"${String(value) === String(current) ? html` selected` : html``}>${label}</option>`;

/** Returns a builder for sortable column headers of the table at `base`. */
const sortHeader = (base: string, keep: Record<string, string | number | undefined>, sort: string, dir: "asc" | "desc") =>
  (key: string, label: string, descFirst = false) => {
    const on = sort === key;
    const next = on ? (dir === "asc" ? "desc" : "asc") : descFirst ? "desc" : "asc";
    return html`<th${on ? html` aria-sort="${dir === "asc" ? "ascending" : "descending"}"` : html``}><a href="${base}${qs({ ...keep, sort: key, dir: next })}">${label}${on ? (dir === "asc" ? " ▲" : " ▼") : ""}</a></th>`;
  };

// ---- directory -------------------------------------------------------------

interface DirectoryPlayer {
  swid: string; username: string; displayName: string;
  email: string | null; parentEmail: string | null;
  coins: number; playtimeSeconds: number | null; role: string;
  banned: boolean; muted: boolean; online: boolean;
  createdAt: string | null; lastLoginAt: string | null;
  avatarImageVersion?: string | number | null;
  avatarThumbVersion?: string | number | null;
}
interface DirectoryData { players: DirectoryPlayer[]; total: number; page: number; pageSize: number; totalPages: number }

/** A player's penguin picture, when the row knows one exists (36px in the directory, 72px in the player header). */
export const penguin = (
  p: { swid: string; avatarImageVersion?: string | number | null; avatarThumbVersion?: string | number | null },
  size = 36,
): SafeHtml => {
  const rawSwid = String(p.swid ?? "").trim();
  const swid = rawSwid && !rawSwid.startsWith("{") ? `{${rawSwid}}` : rawSwid;
  const thumbVer = Number(p.avatarThumbVersion ?? 0);
  const imgVer = Number(p.avatarImageVersion ?? 0);
  if (!thumbVer && !imgVer) return html``;
  const thumb = (size <= 36 || !imgVer) && thumbVer > 0 ? 1 : 0;
  const v = thumb ? thumbVer : imgVer;
  return html`<span class="pavatar${size > 36 ? " lg" : ""}"><img src="/players/avatar${qs({ swid, thumb, v: String(v) })}" alt="" width="${size}" height="${size}" loading="lazy" decoding="async"></span>`;
};

/** The directory section of /players. Its filters use dq/status/sort/dir/ps/page, so they don't clash with the page's ?q= search. */
export async function directorySection(clients: Clients, ctx: RouteCtx): Promise<SafeHtml> {
  const sp = ctx.url.searchParams;
  const q = (sp.get("dq") ?? "").trim().slice(0, 100);
  const status = STATUSES.includes(sp.get("status") ?? "") ? sp.get("status")! : "";
  const sort = sp.get("sort") ?? "joined";
  const dir = sp.get("dir") === "asc" ? "asc" : "desc";
  const ps = [10, 25, 50, 100].includes(Number(sp.get("ps"))) ? Number(sp.get("ps")) : 25;
  const base = "/players";

  const r = await clients.callWebApi(ctx.actor, "players.view", "POST", "/players/directory", { q, status, sort, dir, page: sp.get("page"), pageSize: ps });
  if (!r.ok || r.status !== 200 || !Array.isArray(r.json?.players)) {
    console.error(`[PANEL] player directory failed: ${r.ok ? `HTTP ${r.status}` : r.detail}`);
    return html`<h2>All players</h2>${DOWN}`;
  }
  const data = r.json as DirectoryData;
  const keep = { dq: q, status, sort, dir, ps: ps === 25 ? undefined : ps };
  const head = sortHeader(base, keep, sort, dir);
  const form = html`<form method="get" action="${base}" class="search" role="search"><input type="search" name="dq" value="${visible(q)}" maxlength="100" placeholder="Search username, display name, email" aria-label="Search the directory">
<select name="status" aria-label="Status">${option("", "All players", status)}${option("online", "Online now", status)}${option("muted", "Muted", status)}${option("banned", "Banned", status)}</select>
<select name="ps" aria-label="Rows per page">${[10, 25, 50, 100].map((n) => option(String(n), `${n} / page`, String(ps)))}</select>
<input type="hidden" name="sort" value="${sort}"><input type="hidden" name="dir" value="${dir}">
<button type="submit">Search</button>${q || status ? html` <a href="${base}">Clear</a>` : ""}</form>`;

  const rows = data.players.map((p) => html`<tr>
<td><div class="pcell">${penguin(p)}<a href="${playerPath(p.swid)}">${playerText(p.username)}</a></div></td><td>${playerText(p.displayName)}</td>
<td>${p.email ? playerText(p.email) : p.parentEmail ? html`${playerText(p.parentEmail)} <span class="muted">(parent)</span>` : html`<span class="muted">–</span>`}</td>
<td>${num(p.coins)}</td><td>${playtime(p.playtimeSeconds)}</td><td>${playerText(p.role)}</td>
<td>${p.banned ? html`<span class="pill bad">Banned</span> ` : ""}${p.muted ? html`<span class="pill warn">Muted</span> ` : ""}${p.online ? html`<span class="pill ok">Online</span>` : html`<span class="pill">Offline</span>`}</td>
<td>${when(p.createdAt)}</td><td>${p.lastLoginAt ? when(p.lastLoginAt) : html`<span class="muted">Never</span>`}</td><td><a href="${playerPath(p.swid)}?tab=edit">Edit</a></td></tr>`);

  const from = data.total === 0 ? 0 : (data.page - 1) * data.pageSize + 1, to = Math.min(data.total, data.page * data.pageSize);
  const link = (p: number, label: string) => html`<a class="btn" href="${base}${qs({ ...keep, page: p })}">${label}</a>`;
  const pager = html`<p class="muted">${data.total === 0 ? "No players" : `Showing ${from}–${to} of ${num(data.total)}`} · Page ${data.page} of ${data.totalPages}</p>
<p>${data.page > 1 ? link(data.page - 1, "Previous") : ""} ${data.page < data.totalPages ? link(data.page + 1, "Next") : ""}</p>`;

  // The editor's delete lands back here with ?gmsg=deleted.
  const notice = sp.get("gmsg") === "deleted" ? NOTICES_DELETED : "";
  return html`${notice ? html`<p class="banner ok" role="status">${notice}</p>` : ""}<h2>All players</h2>${form}${data.total === 0
    ? html`<p class="muted">${q || status ? "No players match your search or filter." : "No players yet."}</p>`
    : html`<table><thead><tr>${head("username", "Username")}${head("displayName", "Display name")}${head("email", "Email")}${head("coins", "Coins", true)}<th>Play time</th>${head("role", "Role")}${head("status", "Status", true)}${head("joined", "Joined", true)}${head("lastLogin", "Last login", true)}<th></th></tr></thead><tbody>${rows}</tbody></table>`}${pager}`;
}

// ---- sessions --------------------------------------------------------------

type SessionRow = {
  platform: "cpi" | "mix"; platformLabel: string; swid: string; username: string | null; displayName: string | null;
  state: string; location: string; client: string; startedAt: string | null; lastSeenAt: string | null;
};
const STATE_LABEL: Record<string, string> = { active: "Active", opened: "Opened", open: "Open", expired: "Expired" };
const STATE_PILL: Record<string, string> = { active: " ok", opened: " warn", open: " ok", expired: "" };

function sessionsBody(ctx: RouteCtx, cpi: any[], mix: { available: boolean; rows: any[] }): SafeHtml {
  const sp = ctx.url.searchParams;
  const platform = sp.get("platform") === "cpi" || sp.get("platform") === "mix" ? sp.get("platform")! : "";
  const showExpired = sp.get("expired") === "1";
  const needle = (sp.get("p") ?? "").trim().toLowerCase().slice(0, 64);
  const sortKey = sp.get("sort") ?? "started";
  const dir = sp.get("dir") === "asc" ? "asc" : "desc";
  // The session id stays with admins and owners (the web API also strips it
  // for moderators, so this is not the only thing hiding it).
  const priv = ctx.staff.role !== "moderator";

  const all: SessionRow[] = [
    ...cpi.map((s): SessionRow => ({ ...s, platformLabel: "Club Penguin Island", location: [s.room, s.world].filter(Boolean).join(" · ") || "–", client: s.clientVersion || "–" })),
    ...mix.rows.map((s: any): SessionRow => ({
      ...s,
      platform: s.app === "island" ? "cpi" : "mix",
      platformLabel: s.app === "island" ? "Club Penguin Island · Mix SDK" : s.app === "unknown" ? "Mix SDK (app unknown)" : "Disney Mix",
      location: s.presence ? `Presence: ${s.presence}` : "–",
      client: priv && s.sessionId ? `Session ${s.sessionId}` : "–",
    })),
  ];
  let rows = all;
  if (platform) rows = rows.filter((s) => s.platform === platform);
  if (!showExpired) rows = rows.filter((s) => s.state !== "expired");
  if (needle) rows = rows.filter((s) => `${s.username ?? ""} ${s.displayName ?? ""} ${s.swid ?? ""}`.toLowerCase().includes(needle));

  const getters: Record<string, (s: SessionRow) => string | number | null> = {
    platform: (s) => s.platformLabel, player: (s) => (s.displayName || s.username || "").toLowerCase() || null, state: (s) => s.state,
    location: (s) => (s.location === "–" ? null : s.location.toLowerCase()), client: (s) => (s.client === "–" ? null : s.client.toLowerCase()),
    started: (s) => (s.startedAt ? Date.parse(s.startedAt) : null), seen: (s) => (s.lastSeenAt ? Date.parse(s.lastSeenAt) : null),
  };
  const get = getters[sortKey] ?? getters.started!;
  const sign = dir === "asc" ? 1 : -1;
  rows = rows.slice().sort((a, b) => {
    const x = get(a), y = get(b);
    if (x === y) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return (x < y ? -1 : 1) * sign;
  });

  const keep = { platform, expired: showExpired ? "1" : undefined, p: needle, sort: sortKey === "started" ? undefined : sortKey, dir: dir === "desc" ? undefined : dir };
  const sortCur = getters[sortKey] ? sortKey : "started";
  const filters = html`<form method="get" action="/sessions" class="search"><input type="search" name="p" value="${visible(needle)}" maxlength="64" placeholder="Filter by player" aria-label="Filter by player">
<select name="platform" aria-label="Platform">${option("", "All platforms", platform)}${option("cpi", "Club Penguin Island", platform)}${option("mix", "Disney Mix", platform)}</select>
<input type="hidden" name="sort" value="${sortCur}"><input type="hidden" name="dir" value="${dir}">
<label><input type="checkbox" name="expired" value="1"${showExpired ? html` checked` : html``}> Show expired</label>
<button type="submit">Apply</button> <a class="btn" href="/sessions">Reset</a> <a class="btn" href="/sessions${qs(keep)}">Refresh</a></form>`;

  const head = sortHeader("/sessions", keep, sortCur, dir);
  const list = rows.map((s) => {
    const name = playerText(s.displayName || s.username || "Unknown player");
    return html`<tr><td><span class="pill">${s.platformLabel}</span></td>
<td>${s.swid ? html`<a href="${playerPath(s.swid)}">${name}</a>` : name}${s.username && s.displayName && s.username !== s.displayName ? html` <span class="muted">@${playerText(s.username)}</span>` : ""}</td>
<td><span class="pill${STATE_PILL[s.state] ?? ""}">${STATE_LABEL[s.state] ?? s.state}</span></td><td>${playerText(s.location)}</td><td>${playerText(s.client)}</td>
<td>${s.startedAt ? when(s.startedAt) : html`<span class="muted">–</span>`}</td><td>${s.lastSeenAt ? when(s.lastSeenAt) : html`<span class="muted">–</span>`}</td></tr>`;
  });

  const counts = {
    cpiActive: cpi.filter((s) => s.state === "active").length,
    cpiOpened: cpi.filter((s) => s.state === "opened").length,
    mixOpen: mix.rows.filter((s: any) => s.state === "open" && s.app === "mix").length,
  };
  const tile = (n: number, label: string) => html`<div class="tile"><div class="num">${n}</div><div class="lbl">${label}</div></div>`;
  return html`<div class="tiles">${tile(counts.cpiActive, "Island · Active")}${tile(counts.cpiOpened, "Island · Opened")}${tile(counts.mixOpen, "Mix · Open")}</div>
<p class="muted">Island: <b>Active</b> is a player in game; <b>Opened</b> is a session started but not yet confirmed. Mix: <b>Open</b> is a live session, <b>Expired</b> has passed its expiry.</p>
${filters}${!mix.available && platform !== "cpi" ? html`<p class="warn">Disney Mix sessions aren't shown: no Mix sessions table was found in the database.</p>` : ""}
${rows.length ? html`<table><thead><tr>${head("platform", "Platform")}${head("player", "Player")}${head("state", "State")}${head("location", "Location / presence")}${head("client", "Client / session")}${head("started", "Started", true)}${head("seen", "Last activity", true)}</tr></thead><tbody>${list}</tbody></table>` : html`<p class="muted">No sessions to show.</p>`}`;
}

// ---- routes ----------------------------------------------------------------

export function directorySessionsRoutes(clients: Clients): Record<string, RouteDef> {
  return {
    "GET /sessions": {
      action: "players.view", method: "GET",
      async run(ctx) {
        const r = await clients.callWebApi(ctx.actor, "players.view", "POST", "/players/sessions", {});
        if (!r.ok || r.status !== 200 || !Array.isArray(r.json?.cpi) || !r.json?.mix) {
          console.error(`[PANEL] sessions failed: ${r.ok ? `HTTP ${r.status}` : r.detail}`);
          return htmlResponse(page({ title: "Sessions", staff: ctx.staff, csrf: ctx.csrf, body: DOWN }), 502);
        }
        return page({ title: "Sessions", staff: ctx.staff, csrf: ctx.csrf, body: sessionsBody(ctx, r.json.cpi, r.json.mix) });
      },
    },

    // A player's penguin picture (png). The version in the URL lets the browser keep it.
    "GET /players/avatar": {
      action: "players.view", method: "GET",
      async run(ctx) {
        const rawSwid = (ctx.url.searchParams.get("swid") ?? "").trim();
        const swid = rawSwid && !rawSwid.startsWith("{") ? `{${rawSwid}}` : rawSwid;
        const notFound = () => withHeaders(new Response("No penguin picture yet", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }));
        if (!SWID.test(swid)) return notFound();
        const thumb = ctx.url.searchParams.get("thumb") === "1";
        const r = await clients.callWebApi(ctx.actor, "players.view", "POST", "/player/avatar", { swid, thumb });
        if (!r.ok || r.status !== 200 || typeof r.json?.pngBase64 !== "string" || !r.json.pngBase64) return notFound();
        const png = Buffer.from(r.json.pngBase64, "base64");
        if (!png.length) return notFound();
        const vParam = Number(ctx.url.searchParams.get("v") ?? 0);
        const cacheControl = vParam > 1
          ? "private, max-age=31536000, immutable"
          : "private, max-age=60, must-revalidate";
        return withHeaders(new Response(png as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/png", "Cache-Control": cacheControl, "X-Content-Type-Options": "nosniff" },
        }));
      },
    },
  };
}
