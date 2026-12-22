// The Edit tab of the player page: profile/names/emails/igloo/colour, mascot
// levels, quests, role, data export/import, password reset and delete.
// Ported from admin-panel.bak's playerAdmin.ts editor; the rules live in the
// web API (routes/dashboard.ts operations, called over the signed listener),
// so the panel and the game dashboard can't drift apart. Every change is
// audited as players.edit.
import { outranks } from "../../shared/rank.ts";
import { appendAudit } from "../audit.ts";
import type { CallResult, Clients } from "../clients.ts";
import { htmlResponse, withHeaders, type RouteCtx, type RouteDef } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, playerText, visible, type SafeHtml } from "../web.ts";
import { when } from "./fmt.ts";
import { parseRoom } from "../live.ts";
import { page } from "./layout.ts";
import { SWID, playerPath, DOWN, redirect, noPlayer } from "./shared.ts";

// The real penguin colour table (ids 0-47), as the dashboard's swatches use it.
const COLOURS: [string, string][] = [
  ["teal", "#47b6d1"], ["red", "#f45a58"], ["purple", "#9264f8"], ["pink", "#e259ff"], ["darkblue", "#5b76eb"], ["magenta", "#e632b9"],
  ["lightblue", "#49bcfb"], ["mint", "#59eccf"], ["limegreen", "#bced08"], ["green", "#87e400"], ["yellow", "#f4f671"], ["white", "#f8f1e7"],
  ["orange", "#f27e43"], ["brown", "#c28333"], ["grey", "#9691a5"], ["black", "#49434d"], ["red", "#ae092b"], ["black", "#1c0aaa"],
  ["Old Blue", "#2e47aa"], ["blue", "#003366"], ["Navy Blue", "#2a60bd"], ["Blueberry", "#1a8cff"], ["Baby Blue", "#6ca2ff"], ["Arctic Blue", "#88a5e1"],
  ["blurple", "#768ad4"], ["Aqua", "#00ffff"], ["aqua", "#1c96a3"], ["aqua", "#02a797"], ["Dark Green", "#006600"], ["Sand Green", "#38985c"],
  ["Spooky Lime", "#2bfba7"], ["Spooky Purple", "#4f3598"], ["Dark Purple", "#660099"], ["Spooky Plum", "#7f16ff"], ["Light Purple", "#9400fd"],
  ["Pastel Blueberry", "#8a8cff"], ["lilac", "#cdbbf0"], ["lavender", "#ae9fc8"], ["blossom", "#f7d1ea"], ["Valentine's Pink", "#f796b3"],
  ["pink", "#ff3399"], ["maroon", "#80214b"], ["Dark Red", "#830005"], ["peach", "#ff6666"], ["orange", "#ff6600"], ["mocha", "#e4bc98"],
  ["yellow", "#ffcc00"], ["Hot Cocoa", "#6f3a2a"],
];
const MASCOT_LABEL: Record<string, string> = { AuntArctic: "Aunt Arctic", Rockhopper: "Rockhopper", Rookie: "Rookie", DJCadence: "DJ Cadence" };
// Matches XP_PER_LEVEL in the web API (routes/dashboard.ts).
const XP_PER_LEVEL = 1_000_000;
// Matches MIN_PASSWORD/MAX_PASSWORD in the web API (utils/passwords.ts); the
// web API re-checks them on the password route.
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 128;
const NOTICES: Record<string, string> = {
  saved: "Player saved.",
  nochange: "Nothing to save: no field was changed.",
  role: "Role changed.",
  questdone: "Quest marked completed.",
  questgone: "Quest removed.",
  imported: "Data imported.",
  deleted: "Account deleted.",
  password: "Password changed. The player's game and Mix sessions were ended.",
};
const IMPORT_MAX_BYTES = 16 * 1024 * 1024;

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
const colourLabel = (id: number) => (COLOURS[id] ? `${id} · ${COLOURS[id]![0]} (${COLOURS[id]![1]})` : String(id));
const option = (value: string | number, label: string, current: string | number) =>
  html`<option value="${value}"${String(value) === String(current) ? html` selected` : html``}>${label}</option>`;

/** Admins and owners edit fully; moderators with players.edit may only change the basic fields. */
const privileged = (ctx: RouteCtx) => ctx.staff.role !== "moderator";
const isSelf = (ctx: RouteCtx, swid: string) => ctx.staff.linkedSwid !== null && ctx.staff.linkedSwid.toLowerCase() === swid.toLowerCase();
const mayEdit = (ctx: RouteCtx, swid: string, role: string) => isSelf(ctx, swid) || outranks(ctx.staff.role, role);

// The dashboard user payload (web-api buildDashboardUserPayload), loosely typed.
type Payload = any;
interface Target { swid: string; username: string; role: string; u: Payload }

async function loadTarget(clients: Clients, ctx: RouteCtx, swid: string): Promise<Target | null | "down"> {
  const r = await clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/admin-payload", { swid });
  if (!r.ok || r.status !== 200) {
    if (r.ok && r.status === 404) return null;
    console.error(`[PANEL] player editor load failed: ${r.ok ? `HTTP ${r.status}` : r.detail}`);
    return "down";
  }
  const u = r.json?.user;
  return u ? { swid: u.identity.swid, username: u.identity.username, role: u.identity.role, u } : null;
}

// ---- editor cards ------------------------------------------------------------

function profileCard(swid: string, u: Payload, priv: boolean): SafeHtml {
  const colour = Number(u.profile.colour);
  return html`<section class="gcard"><h2>Profile</h2><div class="fgrid">
<label>Username ${priv ? html`<input name="username" value="${visible(u.identity.username)}" maxlength="20" required>` : html`<input value="${visible(u.identity.username)}" disabled>`}</label>
<label>Display name <input name="display_name" value="${visible(u.identity.displayName)}" maxlength="20" required></label>
<label>Email <input type="email" name="email" value="${visible(u.identity.email ?? "")}" placeholder="Not set"></label>
<label>Parent email <input type="email" name="parent_email" value="${visible(u.identity.parentEmail ?? "")}" placeholder="Not set"></label>
<label>Igloo visibility <select name="igloo">${[["2", "Public (everyone)"], ["1", "Friends only"], ["0", "Private"]].map(([v, l]) => option(v!, l!, Number(u.igloo.visibility)))}</select></label>
<label>Penguin colour <select name="colour">${COLOURS.map((_, i) => option(i, colourLabel(i), colour))}</select></label></div>
${priv ? html`<p class="muted">A rename isn't possible while the player is in game.</p>` : ""}</section>`;
}

function mascotCard(u: Payload, priv: boolean): SafeHtml {
  const names = Object.keys(u.mascotXP ?? {});
  if (!priv) {
    return html`<section class="gcard gwide"><h2>Mascot levels</h2><div class="gqlist">${names.map((m) => html`<div class="gquest"><strong>${MASCOT_LABEL[m] ?? m}</strong><span class="pill">Level ${Math.floor(Number(u.mascotXP[m] ?? 0) / XP_PER_LEVEL)} / ${u.mascotMaxLevels[m] ?? 0}</span></div>`)}</div></section>`;
  }
  return html`<section class="gcard gwide"><h2>Mascot levels</h2>
<p class="muted">${num(XP_PER_LEVEL)} XP per level. Change the level, or the total XP for a part-way value.</p>
<div class="gqlist">${names.map((m) => {
    const xp = Number(u.mascotXP[m] ?? 0), cap = u.mascotMaxLevels[m] ?? 0;
    const lvl = Math.floor(xp / XP_PER_LEVEL);
    return html`<div class="gmascot"><div class="ghead"><strong>${MASCOT_LABEL[m] ?? m}</strong><span class="pill">Level ${lvl} / ${cap}</span></div>
<progress value="${lvl >= cap ? XP_PER_LEVEL : xp % XP_PER_LEVEL}" max="${XP_PER_LEVEL}" aria-label="${MASCOT_LABEL[m] ?? m} progress"></progress>
<div class="fgrid"><label>Level <input type="number" name="level_${m}" min="0" max="${cap}" step="1" value="${lvl}"></label>
<label>Total XP <input type="number" name="xp_${m}" min="0" max="${cap * XP_PER_LEVEL}" step="1" value="${xp}"></label></div></div>`;
  })}</div></section>`;
}

function roleSection(swid: string, u: Payload, priv: boolean, self: boolean, tokens: SafeHtml): SafeHtml {
  const roleLocked = self ? "You can't change your own account's role."
    : u.identity.roleSource === "config" ? "Admin through STAFF_ADMINS on the server."
    : u.identity.roleSource === "panel" ? "Managed by the admin panel."
    : !priv ? "Only admins can change roles." : "";
  return html`<section class="gcard"><h2>Role</h2><form method="post" action="${playerPath(swid)}/role" class="stack">${tokens}
<select name="role" aria-label="Role"${roleLocked ? html` disabled` : html``}>${["player", "moderator", "admin"].map((r) => option(r, r, u.identity.role))}</select>
${roleLocked ? html`<p class="muted">${roleLocked}</p>` : ""}<button type="submit"${roleLocked ? html` disabled` : html``}>Change role</button></form></section>`;
}

function questSection(swid: string, u: Payload, priv: boolean, tokens: SafeHtml): SafeHtml {
  const act = `${playerPath(swid)}/quest`;
  const questItems = u.quests.list.map((q: any) => {
    const done = q.status === 3 || q.timesCompleted > 0;
    const one = (op: string, label: string, cls = "") => html`<form method="post" action="${act}" class="inline">${tokens}<input type="hidden" name="op" value="${op}"><input type="hidden" name="quest" value="${q.questId}"><button type="submit" class="${cls}">${label}</button></form>`;
    return html`<div class="gquest"><code>${playerText(q.questId)}</code>${done ? html`<span class="pill ok">Completed</span>` : html`<span class="pill">${q.status === 2 ? "In progress" : `Status ${q.status}`}</span>`}<span class="muted">×${q.timesCompleted}</span>${priv ? html`<span class="gqact">${done ? "" : one("complete", "Complete")}${one("remove", "Remove", "ghost")}</span>` : ""}</div>`;
  });
  return html`<section class="gcard gwide"><h2>Quests (${u.quests.list.length})</h2>
${priv ? html`<p class="muted">Quest changes apply immediately. Removing a quest wipes its progress.</p><form method="post" action="${act}" class="inline">${tokens}<input type="hidden" name="op" value="complete"><input name="quest" maxlength="100" placeholder="e.g. AAC001Q001Intro" required aria-label="Quest ID"><button type="submit">Mark completed</button></form>` : ""}
${questItems.length ? html`<div class="gqlist">${questItems}</div>` : html`<p class="muted">No tracked quests.</p>`}</section>`;
}

function accountCards(swid: string, u: Payload, self: boolean, tokens: SafeHtml): SafeHtml {
  const base = playerPath(swid);
  const confirmField = (what: string) => html`<label><span>Type the username <b>${playerText(u.identity.username)}</b> to confirm ${what}</span> <input name="confirm" autocomplete="off" required></label>`;
  return html`
<section class="gcard"><h2>Player data</h2>
<p><a class="btn" href="${base}/export">Export data</a> <span class="muted">Same file as the game's Data.Export.</span></p>
<form method="post" action="${base}/import" enctype="multipart/form-data" class="stack">${tokens}
<p class="muted">Importing replaces ALL of this player's progress (clothes, items, coins, quests, igloos, outfits and more). Their login, names and role stay. They must be offline.</p>
<label>Data file <input type="file" name="file" accept=".txt,.json,text/plain,application/json" required></label>${confirmField("the import")}<button type="submit">Import data</button></form></section>
<section class="gcard"><h2>Password</h2><form method="post" action="${base}/password" class="stack">${tokens}
<label>New password (${MIN_PASSWORD}-${MAX_PASSWORD} characters) <input type="password" name="new_password" autocomplete="new-password" minlength="${MIN_PASSWORD}" maxlength="${MAX_PASSWORD}" required></label>
<p class="muted">Ends the player's other dashboard, game and Mix sessions.</p><button type="submit">Set password</button></form></section>
${self ? "" : html`<section class="gcard gdanger"><h2>Delete account</h2><form method="post" action="${base}/delete" class="stack">${tokens}
<p class="warn">This permanently deletes the account and all of its data. The player must be offline. Moderation records are kept.</p>${confirmField("the deletion")}<button type="submit" class="danger">Delete account</button></form></section>`}`;
}

/** The Edit tab of the player page. */
export async function editPlayerTab(clients: Clients, ctx: RouteCtx, swid: string): Promise<SafeHtml> {
  const t = await loadTarget(clients, ctx, swid);
  if (t === "down") return html`<p class="error">The player database isn't available.</p>`;
  if (!t) return html`<p class="muted">Player not found in the game database.</p>`;
  const u = t.u;
  const priv = privileged(ctx);
  const self = isSelf(ctx, swid);
  const notice = NOTICES[ctx.url.searchParams.get("gmsg") ?? ""];
  const banner = notice ? html`<p class="banner ok" role="status">${notice}</p>` : html``;

  const sess: any = u.session;
  // "Online: Glacier · Town · 1.21.1" - world, room, client version. The
  // world is the server parsed out of the raw "Server:Locale:Room::…"
  // string (sess.world is just the game zone name, e.g. "ClubPenguin").
  const parsedRoom = sess.roomName ? parseRoom(String(sess.roomName)) : null;
  const whereParts = [parsedRoom?.server || sess.world, parsedRoom?.server ? parsedRoom.name : sess.roomName, sess.clientVersion].filter(Boolean);
  const where = sess.online ? (whereParts.length ? `Online: ${whereParts.join(" · ")}` : "Online") : "Offline";
  const badges = html`<span class="pill">${u.identity.role}</span> ${sess.online ? html`<span class="pill ok">${playerText(where)}</span>` : html`<span class="pill">Offline</span>`}${u.moderation.banned ? html` <span class="pill bad">Banned</span>` : ""}${u.moderation.muted ? html` <span class="pill warn">Muted</span>` : ""}`;
  const stat = (label: string, value: SafeHtml | string) => html`<div class="gstat"><div class="gnum">${value}</div><div class="glbl">${label}</div></div>`;
  const summary = html`<section class="gcard gwide"><div class="ghead"><div><h2>${playerText(u.identity.displayName)} <span class="muted">@${playerText(u.identity.username)}</span></h2><div class="mono muted">${swid}</div></div><div>${badges}</div></div>
<div class="gstats">${stat("Coins (read only)", num(u.assets.coins))}${stat("Play time", playtime(u.identity.playtimeSeconds))}${stat("Quests completed", String(u.quests.completed))}${stat("Igloo layouts", String(u.igloo.layoutCount))}${stat("Days old", String(u.profile.daysOld))}${stat("Joined", when(u.identity.createdAt))}${stat("Last login", u.identity.lastLoginAt ? when(u.identity.lastLoginAt) : "Never")}</div></section>`;

  if (!mayEdit(ctx, swid, u.identity.role)) {
    return html`${banner}<div class="gcards">${summary}</div><p class="muted">You can't edit a player of this rank.</p>`;
  }

  const tokens = html`<input type="hidden" name="_csrf" value="${ctx.csrf}">`;
  const editForm = html`<form method="post" action="${playerPath(swid)}/edit" class="gform">${tokens}${profileCard(swid, u, priv)}${mascotCard(u, priv)}
<div class="gcard gwide gbar"><span class="muted">Only the fields you change are saved.</span><button type="submit">Save player changes</button></div></form>`;

  return html`${banner}<div class="gedit">${summary}<div class="gmain">${editForm}${questSection(swid, u, priv, tokens)}</div><div class="gside">${roleSection(swid, u, priv, self, tokens)}${priv ? accountCards(swid, u, self, tokens) : ""}</div></div>`;
}

// ---- actions ---------------------------------------------------------------

export function playerEditRoutes(clients: Clients, store: Store): { match(method: string, pathname: string): RouteDef | null } {
  const editUrl = (swid: string, gmsg?: string) => `${playerPath(swid)}${qs({ tab: "edit", gmsg })}`;

  const fail = (ctx: RouteCtx, text: string, status: number, swid?: string) =>
    htmlResponse(page({ title: "Player", staff: ctx.staff, csrf: ctx.csrf, active: "players", body: html`<p class="error">${text}</p><p><a href="${swid && SWID.test(swid) ? editUrl(swid) : "/players"}">Back</a></p>` }), status);

  const audit = (ctx: RouteCtx, swid: string, op: string, result: "ok" | "error", detail = "", params: Record<string, unknown> = {}) => {
    try { appendAudit(store, { actor: ctx.staff.email, role: ctx.staff.role, action: "players.edit", target: swid, params: { op, ...params }, reason: null, result, detail: detail || null }); }
    catch (err) { console.error(`[PANEL] audit write failed (players.edit ${op}): ${(err as Error).message}`); }
  };

  /** Finds the player and checks the staff member may touch them (and is privileged, when needed). */
  async function resolve(ctx: RouteCtx, swid: string, needPrivileged: boolean): Promise<{ t: Target } | { res: Response }> {
    const t = await loadTarget(clients, ctx, swid);
    if (t === "down") return { res: fail(ctx, "The player database isn't available.", 502) };
    if (!t) return { res: fail(ctx, "No such player.", 404) };
    if (needPrivileged && !privileged(ctx)) return { res: fail(ctx, "Only admins can do that.", 403, swid) };
    if (!mayEdit(ctx, swid, t.role)) return { res: fail(ctx, "You can't edit a player of this rank.", 403, swid) };
    return { t };
  }

  /** Runs one signed web-api call: audits it, then redirects or shows the refusal. */
  async function finish(ctx: RouteCtx, t: Target, op: string, call: Promise<CallResult>, gmsg: string, params: Record<string, unknown> = {}, back = editUrl(t.swid, gmsg)): Promise<Response> {
    const r = await call;
    if (!r.ok || r.status !== 200) {
      const text = typeof r.json?.error === "string" ? r.json.error : "That change was refused.";
      const status = r.ok && r.status >= 400 && r.status <= 599 ? r.status : 502;
      audit(ctx, t.swid, op, "error", text, params);
      return fail(ctx, text, status, t.swid);
    }
    audit(ctx, t.swid, op, "ok", "", params);
    return redirect(back);
  }

  const playerRoute = (method: "GET" | "POST", needPrivileged: boolean, run: (ctx: RouteCtx, t: Target) => Promise<Response>): RouteDef => ({
    action: "players.edit", method,
    async run(ctx) {
      const swid = decodeURIComponent(ctx.url.pathname.split("/")[2] ?? "");
      if (!SWID.test(swid)) return noPlayer(ctx);
      const r = await resolve(ctx, swid, needPrivileged);
      return "res" in r ? r.res : run(ctx, r.t);
    },
  });

  const confirmed = (ctx: RouteCtx, t: Target) => String(ctx.form?.get("confirm") ?? "").trim() === t.username;

  const update = playerRoute("POST", false, async (ctx, t) => {
    const u = t.u, f = ctx.form!;
    const text = (k: string) => (f.has(k) ? String(f.get(k) ?? "").trim() : undefined);

    // Only what changed is sent, like the dashboard's own editor.
    const changes: Record<string, unknown> = {};
    const username = text("username"); if (username !== undefined && username !== u.identity.username) changes.username = username;
    const displayName = text("display_name"); if (displayName !== undefined && displayName !== u.identity.displayName) changes.displayName = displayName;
    const email = text("email"); if (email !== undefined && email !== (u.identity.email ?? "")) changes.email = email;
    const parentEmail = text("parent_email"); if (parentEmail !== undefined && parentEmail !== (u.identity.parentEmail ?? "")) changes.parentEmail = parentEmail;
    const igloo = text("igloo"); if (igloo !== undefined && Number(igloo) !== Number(u.igloo.visibility)) changes.iglooVisibility = Number(igloo);
    const colour = text("colour"); if (colour !== undefined && Number(colour) !== Number(u.profile.colour)) changes.colour = Number(colour);
    const xpEdits: Record<string, number> = {};
    for (const m of Object.keys(u.mascotXP ?? {})) {
      const cur = Number(u.mascotXP[m] ?? 0);
      const xp = text(`xp_${m}`), level = text(`level_${m}`);
      if (xp !== undefined && xp !== "" && Number(xp) !== cur) xpEdits[m] = Number(xp);
      else if (level !== undefined && level !== "" && Number(level) !== Math.floor(cur / XP_PER_LEVEL)) xpEdits[m] = Number(level) * XP_PER_LEVEL;
    }
    if (Object.keys(xpEdits).length) changes.mascotXP = xpEdits;

    if (!Object.keys(changes).length) return redirect(editUrl(t.swid, "nochange"));
    const params = { fields: Object.keys(changes), ...(changes.username ? { from: t.username, to: changes.username } : {}) };
    return finish(ctx, t, "edit", clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/edit", { swid: t.swid, changes }), "saved", params, editUrl(t.swid, "saved"));
  });

  const role = playerRoute("POST", true, async (ctx, t) => {
    const to = String(ctx.form?.get("role") ?? "");
    return finish(ctx, t, "role", clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/role", { swid: t.swid, role: to, actorSwid: ctx.staff.linkedSwid }), "role", { from: t.role, to });
  });

  const quest = playerRoute("POST", true, async (ctx, t) => {
    const id = String(ctx.form?.get("quest") ?? "").trim();
    const op = String(ctx.form?.get("op")) === "remove" ? "remove" : "complete";
    return finish(ctx, t, op === "remove" ? "quest.remove" : "quest.complete",
      clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/quest", { swid: t.swid, op, quest: id }),
      op === "remove" ? "questgone" : "questdone", { quest: id });
  });

  const importData = playerRoute("POST", true, async (ctx, t) => {
    const file = ctx.form!.get("file");
    if (!confirmed(ctx, t)) return fail(ctx, "That didn't match the username. Nothing was imported.", 400, t.swid);
    if (!(file instanceof File) || file.size === 0) return fail(ctx, "Choose a data file to import.", 400, t.swid);
    if (file.size > IMPORT_MAX_BYTES) return fail(ctx, "That file is too large (16 MB at most).", 400, t.swid);
    return finish(ctx, t, "import", clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/import", { swid: t.swid, content: await file.text() }), "imported", { bytes: file.size });
  });

  const remove = playerRoute("POST", true, async (ctx, t) => {
    if (!confirmed(ctx, t)) return fail(ctx, "That didn't match the username. Nothing was deleted.", 400, t.swid);
    return finish(ctx, t, "delete", clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/delete", { swid: t.swid, actorSwid: ctx.staff.linkedSwid }), "deleted", { username: t.username }, `/players?gmsg=deleted`);
  });

  const password = playerRoute("POST", true, async (ctx, t) => {
    const pw = String(ctx.form?.get("new_password") ?? "");
    if (pw.length < MIN_PASSWORD || pw.length > MAX_PASSWORD) return fail(ctx, `The password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`, 400, t.swid);
    const r = await clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/password", { swid: t.swid, password: pw });
    if (!r.ok || r.status !== 200) {
      const text = typeof r.json?.error === "string" ? r.json.error : "The password could not be changed.";
      audit(ctx, t.swid, "password", "error", text);
      return fail(ctx, text, r.ok && r.status >= 400 && r.status <= 599 ? r.status : 500, t.swid);
    }
    audit(ctx, t.swid, "password", "ok");
    return redirect(editUrl(t.swid, "password"));
  });

  const exportRoute = playerRoute("GET", true, async (ctx, t) => {
    // Like the chat viewer: no audit row, no data.
    try {
      appendAudit(store, { actor: ctx.staff.email, role: ctx.staff.role, action: "players.edit", target: t.swid, params: { op: "export" }, reason: null, result: "ok", detail: null });
    } catch (err) {
      console.error(`[PANEL] audit write failed (players.edit export): ${(err as Error).message}`);
      return fail(ctx, "The audit log could not be written, so the export was not made. Try again.", 500, t.swid);
    }
    const r = await clients.callWebApi(ctx.actor, "players.edit", "POST", "/player/export", { swid: t.swid });
    if (!r.ok || r.status !== 200 || typeof r.json?.content !== "string") return fail(ctx, "The export could not be made.", 502, t.swid);
    const now = new Date();
    const stamp = `${now.getUTCMonth() + 1}-${now.getUTCDate()}-${now.getUTCFullYear()}`;
    const safe = t.username.replace(/[^A-Za-z0-9_-]/g, "_");
    return withHeaders(new Response(r.json.content, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="Data_${safe}_${stamp}.txt"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    }));
  });

  const posts: Record<string, RouteDef> = { edit: update, role, quest, import: importData, delete: remove, password };
  return {
    match(method, pathname) {
      const parts = pathname.split("/"); // ["", "players", swid, action]
      if (parts.length !== 4 || parts[1] !== "players") return null;
      if (method === "GET" && parts[3] === "export") return exportRoute;
      return method === "POST" ? (posts[parts[3]!] ?? null) : null;
    },
  };
}
