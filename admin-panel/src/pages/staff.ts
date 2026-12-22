// Staff page: the staff list for admins, edits for owners. Every change
// goes through a confirm page that states exactly what will happen, then
// saves, audits, and syncs the linked game account's role.
import { ACTIONS, can, isRole, type Role } from "../../shared/permissions.ts";
import type { Actor } from "../../shared/signing.ts";
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import { expectedGameRole, type RoleSync, type Resolved } from "../role-sync.ts";
import { normEmail, type Store, type StaffRow } from "../store.ts";
import { html, playerText, type SafeHtml } from "../web.ts";
import { page, errorPage } from "./layout.ts";
import { redirect } from "./shared.ts";

const ROLES: Role[] = ["moderator", "admin", "owner"];
// Extras a staff row may be granted: never an owner-minimum action.
const GRANTABLE = Object.values(ACTIONS).filter((a) => a.minRole !== "owner").map((a) => a.action);

class Refusal extends Error {}
const refuse = (msg: string): never => { throw new Refusal(msg); };

interface Proposed {
  op: "add" | "update" | "disable" | "enable" | "sync" | "remove";
  email: string;
  before: StaffRow | null;
  after: { role: Role; extras: string[]; linkedSwid: string | null; disabled: boolean };
  link: Resolved | null; // the new link, resolved
  oldLink: Resolved | null; // the previous link when it changes
}

function hidden(form: FormData): SafeHtml[] {
  const out: SafeHtml[] = [];
  for (const [k, v] of form.entries()) if (k !== "_csrf" && k !== "confirm" && k !== "rev" && typeof v === "string") out.push(html`<input type="hidden" name="${k}" value="${v}">`);
  return out;
}

// The row's revision when the confirm page was shown; a confirm whose
// revision no longer matches came from a stale page.
const revision = (row: StaffRow | null) => (row ? String(row.updatedAt) : "new");

const linkName = (r: Resolved | null, swid: string | null) => (r && r.ok ? playerText(r.username) : playerText(swid ?? "none"));

function describe(p: Proposed): SafeHtml {
  const game = p.link && p.link.ok ? html`; in-game role of ${playerText(p.link.username)} → <b>${p.after.disabled ? "player" : expectedGameRole({ ...p.before!, ...p.after, isConfigOwner: false } as StaffRow)}</b>` : html``;
  const old = p.oldLink && p.oldLink.ok ? html`; old account ${playerText(p.oldLink.username)} → <b>player</b> and unlocked` : html``;
  switch (p.op) {
    case "remove": return html`Remove <b>${p.email}</b> from staff (they lose panel access)${p.link && p.link.ok ? html`; game account ${playerText(p.link.username)} keeps game role <b>${playerText(p.link.role)}</b>, unlocked` : html``}.`;
    case "add":
      return html`Add <b>${p.email}</b> as <b>${p.after.role}</b> (extras: ${p.after.extras.join(", ") || "none"}); link ${linkName(p.link, p.after.linkedSwid)}${game}.`;
    case "update": {
      const b = p.before!;
      return html`Change <b>${p.email}</b>: role ${b.role} → <b>${p.after.role}</b>; extras ${b.extras.join(", ") || "none"} → <b>${p.after.extras.join(", ") || "none"}</b>; link ${linkName(p.oldLink ?? null, b.linkedSwid)} → <b>${linkName(p.link, p.after.linkedSwid)}</b>${game}${old}.`;
    }
    case "disable": return html`Disable <b>${p.email}</b> (they lose panel access)${game}.`;
    case "enable": return html`Enable <b>${p.email}</b> again${game}.`;
    case "sync": return html`Re-apply <b>${p.email}</b>'s role to their game account${game}.`;
  }
}

export function staffRoutes(store: Store, sync: RoleSync, clients: Clients): Record<string, RouteDef> {
  async function resolveLink(actor: Actor, raw: string): Promise<Resolved | null> {
    const q = raw.trim();
    if (!q) return null;
    const r = await sync.resolve(actor, q);
    if (!r.ok) refuse(r.notFound ? `No game account "${q}".` : `Couldn't look up the game account: ${r.detail}`);
    return r;
  }

  async function propose(op: Proposed["op"], ctx: RouteCtx): Promise<Proposed> {
    const f = ctx.form!;
    // A new row is keyed by the game username, which is what they sign in with.
    let email = normEmail(String(f.get("email") ?? ""));
    if (op === "add") {
      const account = await resolveLink(ctx.actor, String(f.get("link") ?? ""));
      if (!account || !account.ok) refuse("Pick a game account.");
      else if (account.role !== "admin" && account.role !== "moderator") refuse("That account isn't a game admin or moderator.");
      else email = normEmail(account.username);
    }
    if (!email) refuse("No staff member given.");
    const before = store.getStaff(email);
    const self = email === ctx.staff.email;

    if (op === "add") {
      if (before) refuse(`${email} is already staff; change their row instead.`);
    } else if (!before) refuse(`${email} is not staff.`);

    let role: Role = before?.role ?? "moderator";
    let extras = before?.extras ?? [];
    let linkedSwid = before?.linkedSwid ?? null;
    let disabled = before?.disabled ?? false;
    let link: Resolved | null = null, oldLink: Resolved | null = null;

    if (op === "add" || op === "update") {
      const picked = op === "add" ? await resolveLink(ctx.actor, String(f.get("link") ?? "")) : null;
      const submitted = String(f.get("role") ?? "");
      // Add may pick a panel role explicitly (incl. owner); without one it
      // inherits the game account's role, as before.
      const r = isRole(submitted) ? submitted : picked && picked.ok ? picked.role : submitted;
      if (!isRole(r)) refuse("Pick a role.");
      role = r as Role;
      extras = [...new Set(f.getAll("extras").map(String))].sort();
      for (const x of extras) if (!GRANTABLE.includes(x)) refuse(`"${x}" can't be granted as an extra.`);
      if (before?.isConfigOwner && role !== "owner") refuse(`${email} is in PANEL_OWNERS; change that in the panel's env file.`);
      if (self && role !== before!.role) refuse("You can't change your own role.");
      if (before?.isConfigOwner) extras = [];
      link = await resolveLink(ctx.actor, String(f.get("link") ?? ""));
      linkedSwid = link && link.ok ? link.swid : null;
      const holder = linkedSwid ? store.listStaff().find((r) => r.email !== email && r.linkedSwid === linkedSwid) : undefined;
      if (holder) refuse(`That game account is already linked to ${holder.email}. One game account, one staff row.`);
      if (before?.linkedSwid && before.linkedSwid !== linkedSwid) {
        const o = await sync.resolve(ctx.actor, before.linkedSwid);
        oldLink = o.ok ? o : null;
      }
    } else if (op === "disable") {
      if (self) refuse("You can't disable yourself.");
      if (before!.isConfigOwner) refuse(`${email} is in PANEL_OWNERS; remove them there.`);
      disabled = true;
    } else if (op === "remove") {
      if (self) refuse("You can't remove yourself.");
      if (before!.isConfigOwner) refuse(`${email} is in PANEL_OWNERS; remove them there.`);
    } else if (op === "enable") {
      disabled = false;
    }
    if ((op === "disable" || op === "enable" || op === "sync" || op === "remove") && linkedSwid) {
      const r = await sync.resolve(ctx.actor, linkedSwid);
      link = r.ok ? r : null;
    }
    return { op, email, before, after: { role, extras, linkedSwid, disabled }, link, oldLink };
  }

  // The only way to add staff: pick from the game admins/moderators in the
  // player database who are not already in admin.db (removal does not
  // demote their game role, so removed staff reappear here for re-adding).
  // The account is linked; the panel role comes from the role select (any
  // owner - config or database - may grant owner here). They sign in with
  // their game username and password.
  async function addPicker(ctx: RouteCtx, rows: StaffRow[], tokens: SafeHtml): Promise<SafeHtml> {
    const heading = html`<h2>Add staff</h2>`;
    const r = await clients.callWebApi(ctx.actor, "staff.view", "POST", "/players/staff", {});
    if (!r.ok || r.status !== 200 || !Array.isArray(r.json?.players)) return html`${heading}<p class="warn">Couldn't load the list from the web API (${r.ok ? `status ${r.status}` : "unreachable"}).</p>`;
    const taken = new Set(rows.flatMap((s) => [s.email, s.linkedSwid?.toLowerCase() ?? ""]));
    const free = (r.json.players as { swid: string; username: string; role: string }[]).filter((p) => !taken.has(String(p.swid).toLowerCase()) && !taken.has(normEmail(p.username)));
    if (!free.length) return html`${heading}<p class="muted">Every game admin and moderator is already staff.</p>`;
    const group = (role: string, label: string) => html`<optgroup label="${label}">${free.filter((p) => p.role === role).map((p) => html`<option value="${p.swid}">${playerText(p.username)}</option>`)}</optgroup>`;
    const roleOptions = ROLES.map((r) => html`<option value="${r}"${r === "admin" ? html` selected` : html``}>${r}</option>`);
    return html`${heading}<form method="post" action="/staff/add">${tokens}<select name="link" aria-label="Game account" required><option value="">Choose…</option>${group("admin", "Admins")}${group("moderator", "Moderators")}</select> <select name="role" aria-label="Panel role">${roleOptions}</select> <button>Add</button></form>`;
  }

  async function listing(ctx: RouteCtx, banner?: SafeHtml): Promise<SafeHtml> {
    // Post/Redirect/Get: mutations 303 here with a done/msg code (see
    // change()); render that outcome as the banner.
    if (!banner) {
      const q = ctx.url.searchParams;
      if (q.get("msg") === "removed") banner = html`<p class="muted">Removed.</p>`;
      else if (q.get("done") === "saved") banner = html`<p class="muted">Saved.</p>`;
      else if (q.get("done") === "synced") banner = html`<p class="muted">Saved and synced to the game.</p>`;
      else if (q.get("done") === "warn") banner = html`<p class="warn">Saved, but the game account is out of sync (${q.get("step") ?? "?"}): ${q.get("detail") ?? ""}</p>`;
    }
    const owner = ctx.staff.role === "owner";
    const rows = store.listStaff();
    const resolved = await Promise.all(
      rows.map((r) => (r.linkedSwid ? sync.resolve(ctx.actor, r.linkedSwid) : Promise.resolve(null)))
    );

    type SortKey = "username" | "role" | "extras" | "account" | "inGame" | "sync";
    const sortParam = ctx.url.searchParams.get("sort") ?? "username";
    const sortKey: SortKey = ["username", "role", "extras", "account", "inGame", "sync"].includes(sortParam)
      ? (sortParam as SortKey)
      : "username";
    const sortDir: "asc" | "desc" = ctx.url.searchParams.get("dir") === "desc" ? "desc" : "asc";

    const entries = rows.map((r, i) => {
      const res = resolved[i];
      let state: SafeHtml;
      let stateText: string;
      if (!r.linkedSwid) {
        state = html`no link`;
        stateText = "no link";
      } else if (!res || !res.ok) {
        stateText = res && res.notFound ? "game account missing" : "unknown (web API down)";
        state = html`<span class="error">${stateText}</span>`;
      } else if (res.configAdmin && expectedGameRole(r) !== "admin") {
        stateText = "STAFF_ADMINS conflict: always admin in game";
        state = html`<span class="warn">${stateText}</span>`;
      } else if (res.role === expectedGameRole(r)) {
        stateText = "ok";
        state = html`ok`;
      } else {
        stateText = "out of sync";
        state = html`<span class="warn">out of sync</span>`;
      }

      const accountText = r.linkedSwid ? (res && res.ok ? res.username : r.linkedSwid) : "";
      const account = r.linkedSwid
        ? (res && res.ok ? playerText(res.username) : playerText(r.linkedSwid))
        : html`<span class="muted">none</span>`;
      const inGameText = res && res.ok ? res.role : "";
      const inGame = res && res.ok ? playerText(res.role) : html`<span class="muted">-</span>`;
      const extrasText = r.extras.join(", ");

      return { r, res, state, stateText, account, accountText, inGame, inGameText, extrasText };
    });

    const ROLE_RANK: Record<string, number> = { player: 0, moderator: 1, admin: 2, owner: 3 };
    const mul = sortDir === "asc" ? 1 : -1;
    entries.sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case "username": cmp = a.r.email.localeCompare(b.r.email); break;
        case "role": cmp = (ROLE_RANK[a.r.role] ?? -1) - (ROLE_RANK[b.r.role] ?? -1); break;
        case "extras": cmp = a.extrasText.localeCompare(b.extrasText); break;
        case "account": cmp = a.accountText.localeCompare(b.accountText); break;
        case "inGame": cmp = (ROLE_RANK[a.inGameText] ?? -1) - (ROLE_RANK[b.inGameText] ?? -1); break;
        case "sync": cmp = a.stateText.localeCompare(b.stateText); break;
      }
      return (cmp || a.r.email.localeCompare(b.r.email)) * mul;
    });

    const tokens = html`<input type="hidden" name="_csrf" value="${ctx.csrf}">`;
    const roleSelect = (cur: Role) => html`<select name="role">${ROLES.map((r) => html`<option value="${r}"${r === cur ? html` selected` : html``}>${r}</option>`)}</select>`;
    // Ticked and greyed: comes with the role. Greyed boxes aren't submitted, so
    // saving never turns a role permission into an extra.
    const extrasBoxes = (role: Role, cur: string[]) => GRANTABLE.map((x) => {
      const fromRole = can(role, [], x);
      return html`<label><input type="checkbox" name="extras" value="${x}"${fromRole || cur.includes(x) ? html` checked` : html``}${fromRole ? html` disabled` : html``}> ${x}</label> `;
    });

    const body = entries.map(({ r, res, state, account, inGame }) => {
      const actions = owner ? html`
<form method="post" action="/staff/update">${tokens}<input type="hidden" name="email" value="${r.email}">${roleSelect(r.role)} ${extrasBoxes(r.role, r.extras)}
<input type="hidden" name="link" value="${res && res.ok ? res.username : r.linkedSwid ?? (r.email.includes("@") ? "" : r.email)}"> <button>Change…</button></form>
<form method="post" action="/staff/${r.disabled ? "enable" : "disable"}">${tokens}<input type="hidden" name="email" value="${r.email}"><button>${r.disabled ? "Enable…" : "Disable…"}</button></form>
${r.isConfigOwner || r.email === ctx.staff.email ? html`` : html`<form method="post" action="/staff/remove">${tokens}<input type="hidden" name="email" value="${r.email}"><button>Remove…</button></form>`}
${r.linkedSwid ? html`<form method="post" action="/staff/sync">${tokens}<input type="hidden" name="email" value="${r.email}"><button>Sync role…</button></form>` : html``}` : html``;
      const same = !!res && res.ok && res.username.toLowerCase() === r.email;
      const who = same ? account : html`${r.email}`;
      return html`<tr><td>${who}${r.isConfigOwner ? html` <span class="muted">(PANEL_OWNERS)</span>` : html``}${r.disabled ? html` <span class="error">disabled</span>` : html``}</td>
<td>${r.role}</td><td>${r.extras.join(", ") || html`<span class="muted">none</span>`}</td><td>${account}</td><td>${inGame}</td><td>${state}</td>${owner ? html`<td>${actions}</td>` : html``}</tr>`;
    });

    const th = (key: SortKey, label: string) => {
      const active = sortKey === key;
      const nextDir = active && sortDir === "asc" ? "desc" : "asc";
      const arrow = active ? (sortDir === "asc" ? " ▲" : " ▼") : "";
      return html`<th><a href="/staff?sort=${key}&dir=${nextDir}">${label}${arrow}</a></th>`;
    };

    const admins = owner ? await addPicker(ctx, rows, tokens) : html``;
    return page({
      title: "Staff", staff: ctx.staff, csrf: ctx.csrf,
      body: html`${banner ?? html``}<table class="stafftable"><thead><tr>${th("username", "Username")}${th("role", "Panel role")}${th("extras", "Extras")}${th("account", "Game account")}${th("inGame", "In-game role")}${th("sync", "Sync")}${owner ? html`<th>Actions</th>` : html``}</tr></thead><tbody>${body}</tbody></table>${admins}`,
    });
  }

  function confirmPage(ctx: RouteCtx, p: Proposed): SafeHtml {
    return page({
      title: "Confirm", staff: ctx.staff, csrf: ctx.csrf,
      body: html`<p>${describe(p)}</p><form method="post" action="${ctx.url.pathname}"><input type="hidden" name="_csrf" value="${ctx.csrf}">${hidden(ctx.form!)}
<input type="hidden" name="rev" value="${revision(p.before)}"><input type="hidden" name="confirm" value="1"><button>Confirm</button> <a href="/staff">Cancel</a></form>`,
    });
  }

  function change(op: Proposed["op"], action: "staff.edit" | "role.sync"): RouteDef {
    return {
      action, method: "POST",
      async run(ctx) {
        let p: Proposed;
        try { p = await propose(op, ctx); } catch (err) {
          if (err instanceof Refusal) return htmlResponse(errorPage(400, err.message), 400);
          throw err;
        }
        if (op !== "add" && ctx.form!.get("confirm") !== "1") return confirmPage(ctx, p);
        if (op !== "add" && ctx.form!.get("rev") !== revision(p.before)) {
          return htmlResponse(errorPage(409, "This staff row changed since you opened the confirm page (another owner may have edited it). Go back to Staff and try again."), 409);
        }

        if (op === "remove") {
          const before = p.before!;
          // Remove deletes the admin.db row only: the game account keeps
          // its game role (so it reappears in the Add dropdown, ready to
          // re-add). Clear any legacy panel lock so its role stays freely
          // changeable; best-effort - the row goes regardless.
          let unlocked = false;
          if (before.linkedSwid) {
            const who = await sync.resolve(ctx.actor, before.linkedSwid);
            if (who.ok) {
              const u = await clients.callWebApi(ctx.actor, "role.sync", "POST", "/role/unlock", { username: who.username });
              unlocked = u.ok && u.status === 200;
            }
          }
          store.removeStaff(p.email);
          appendAudit(store, {
            actor: ctx.staff.email, role: ctx.staff.role, action: "staff.edit", target: p.email,
            params: { op, before: { role: before.role, extras: before.extras, link: before.linkedSwid, disabled: before.disabled }, unlocked },
            reason: null, result: "ok", detail: before.linkedSwid && !unlocked ? "game account lock could not be cleared" : null,
          });
          return redirect("/staff?msg=removed");
        }

        if (op !== "sync") {
          if (op === "disable" || op === "enable") store.setDisabled(ctx.staff.email, p.email, p.after.disabled);
          else store.upsertStaff(ctx.staff.email, { email: p.email, role: p.after.role, extras: p.after.extras, linkedSwid: p.after.linkedSwid });
          const after = store.getStaff(p.email)!;
          appendAudit(store, {
            actor: ctx.staff.email, role: ctx.staff.role, action: "staff.edit", target: p.email,
            params: { op, before: p.before && { role: p.before.role, extras: p.before.extras, link: p.before.linkedSwid, disabled: p.before.disabled }, after: { role: after.role, extras: after.extras, link: after.linkedSwid, disabled: after.disabled } },
            reason: null, result: "ok", detail: null,
          });
        }
        const row = store.getStaff(p.email)!;
        const needsSync = row.linkedSwid || (p.before?.linkedSwid && p.before.linkedSwid !== row.linkedSwid);
        let dest = "/staff?done=saved";
        if (needsSync && !(op === "add" && p.link?.ok && p.link.configAdmin)) {
          const r = await sync.syncRole(ctx.actor, row, p.before?.linkedSwid ?? null);
          dest = r.ok ? "/staff?done=synced" : "/staff?" + new URLSearchParams({ done: "warn", step: r.step, detail: r.detail });
        }
        return redirect(dest);
      },
    };
  }

  return {
    "GET /staff": { action: "staff.view", method: "GET", run: (ctx) => listing(ctx) },
    "POST /staff/add": change("add", "staff.edit"),
    "POST /staff/update": change("update", "staff.edit"),
    "POST /staff/disable": change("disable", "staff.edit"),
    "POST /staff/enable": change("enable", "staff.edit"),
    "POST /staff/sync": change("sync", "role.sync"),
    "POST /staff/remove": change("remove", "staff.edit"),
  };
}

