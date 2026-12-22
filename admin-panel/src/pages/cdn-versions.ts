// CDN page, versions section: one group per client version with each
// platform's content (Offline/embedded, Base content, or a live release),
// the releases ready to go live, and the packs an Online build must
// download first. Admins go live, withdraw and pick required packs
// (cdn.publish); owners delete releases (cdn.edit). The web API builds the
// groups (/cdn/overview); this file only renders them and relays actions.
import { can } from "../../shared/permissions.ts";
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, type SafeHtml } from "../web.ts";
import { errorPage } from "./layout.ts";

export interface VersionView {
  clientVersion: string;
  online: boolean;
  platforms: { platform: string; row: boolean; base: boolean; release?: string; liveSince?: string }[];
  releases: { id: string; platforms: string[]; live: boolean; liveSince?: string; importedAt: string }[];
  packs: { label: string; bytes: number }[];
  required: string[];
  baseDeletable?: boolean;
}

export const STALE_COPY = "The CDN settings changed since you opened this page (another owner may have edited them). Go back to CDN and try again.";
const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function contentLabel(v: VersionView, p: VersionView["platforms"][number]): string {
  if (p.release) return p.liveSince ? `Release ${p.release} (live since ${p.liveSince})` : `Release ${p.release}`;
  if (!v.online) return "Offline/embedded";
  if (!p.base) return "Base content (missing)";
  return p.row ? "Base content" : "Base content (no row)";
}

export function versionsSection(ctx: RouteCtx, versions: VersionView[], rev: string): SafeHtml {
  if (!versions.length) return html`<h2>Client versions</h2><p class="muted">No client versions yet.</p>`;
  const publish = can(ctx.staff.role, ctx.staff.extras, "cdn.publish");
  const owner = can(ctx.staff.role, ctx.staff.extras, "cdn.edit");
  const hidden = html`<input type="hidden" name="_csrf" value="${ctx.csrf}"><input type="hidden" name="rev" value="${rev}">`;
  const group = (v: VersionView) => {
    const anyLive = v.platforms.some((p) => p.release);
    const platforms = html`<table><thead><tr><th>Platform</th><th>Content</th></tr></thead><tbody>${v.platforms.map((p) => html`<tr><td>${p.platform}</td><td>${contentLabel(v, p)}</td></tr>`)}</tbody></table>`;
    const withdraw = publish && anyLive ? html`<form method="post" action="/cdn/withdraw">${hidden}<input type="hidden" name="clientVersion" value="${v.clientVersion}"><button>Withdraw</button> <span class="muted">every platform of ${v.clientVersion} goes back to ${v.online ? "base content" : "embedded content"}</span></form>` : html``;
    const releases = v.releases.length ? html`<table><thead><tr><th>Release</th><th>Platforms</th><th>Imported</th><th>State</th><th></th></tr></thead><tbody>${v.releases.map((r) => html`<tr><td>${r.id}</td><td>${r.platforms.join(", ")}</td><td>${r.importedAt}</td><td>${r.live ? (r.liveSince ? `live since ${r.liveSince}` : "live") : "ready"}</td><td>${
      !r.live && publish && v.clientVersion !== "legacy" ? html`<form method="post" action="/cdn/golive">${hidden}<input type="hidden" name="id" value="${r.id}"><button>Go live</button></form>` : html``
    }${owner && !r.live ? html`<form method="post" action="/cdn/releases/delete">${hidden}<input type="hidden" name="id" value="${r.id}"><label><input type="checkbox" name="sure" value="1"> I'm sure</label> <button>Delete release</button></form>` : html``}</td></tr>`)}</tbody></table>` : html`<p class="muted">No releases for this version.</p>`;
    const packs = v.online && v.packs.length ? (publish
      ? html`<form method="post" action="/cdn/required-packs">${hidden}<input type="hidden" name="clientVersion" value="${v.clientVersion}"><p>Required before play: ${v.packs.map((p) => html`<label><input type="checkbox" name="packs" value="${p.label}"${v.required.includes(p.label) ? html` checked` : html``}> ${p.label} (${mb(p.bytes)})</label> `)}</p><button>Save required packs</button></form>`
      : html`<p>Required before play: ${v.required.length ? v.required.join(", ") : "none"}</p>`) : html``;
    const deleteBase = owner && v.baseDeletable ? html`<form method="post" action="/cdn/releases/delete">${hidden}<input type="hidden" name="id" value="client-${v.clientVersion}"><label><input type="checkbox" name="sure" value="1"> I'm sure</label> <button>Delete base content</button> <span class="muted">no rows or releases use it</span></form>` : html``;
    return html`<h3>${v.clientVersion === "legacy" ? "Older manifest-bundle releases" : v.clientVersion}${v.online ? html` <span class="muted">Online</span>` : html``}</h3>${platforms}${withdraw}${releases}${packs}${deleteBase}`;
  };
  return html`<h2>Client versions</h2>${versions.map(group)}`;
}

type Show = (ctx: RouteCtx, banner: SafeHtml) => Promise<Response | SafeHtml>;

export function cdnVersionRoutes(clients: Clients, store: Store, show: Show): Record<string, RouteDef> {
  const expect = (f: FormData) => { const r = String(f.get("rev") ?? "none"); return r === "none" ? null : r; };
  const relay = async (ctx: RouteCtx, action: "cdn.publish" | "cdn.edit", path: string, body: Record<string, unknown>, target: string, done: string): Promise<Response | SafeHtml> => {
    const audit = (result: "ok" | "error", detail: string | null) => appendAudit(store, { actor: ctx.staff.email, role: ctx.staff.role, action, target, params: { route: path, ...body }, reason: null, result, detail });
    const r = await clients.callCdnServer(ctx.actor, action, "POST", path, body);
    if (!r.ok) { audit("error", r.detail.slice(0, 300)); return htmlResponse(errorPage(502, `Couldn't reach the CDN server: ${r.detail}`), 502); }
    if (r.status !== 200) {
      const msg = r.json?.error === "stale" ? STALE_COPY : String(r.json?.error ?? `The CDN server answered HTTP ${r.status}.`);
      audit("error", msg.slice(0, 300));
      const status = [400, 404, 409].includes(r.status) ? r.status : 502;
      return htmlResponse(errorPage(status, msg), status);
    }
    audit("ok", null);
    return show(ctx, html`<p class="muted">${done}</p>`);
  };
  return {
    "POST /cdn/golive": {
      action: "cdn.publish", method: "POST",
      run(ctx) {
        const id = String(ctx.form!.get("id") ?? "").slice(0, 40);
        return relay(ctx, "cdn.publish", "/cdn/golive", { id, expectSetAt: expect(ctx.form!) }, `cdn_release:${id}`, `Release ${id} is live. Clients pick it up on their next boot.`);
      },
    },
    "POST /cdn/withdraw": {
      action: "cdn.publish", method: "POST",
      run(ctx) {
        const clientVersion = String(ctx.form!.get("clientVersion") ?? "").slice(0, 20);
        return relay(ctx, "cdn.publish", "/cdn/withdraw", { clientVersion, expectSetAt: expect(ctx.form!) }, `cdn_version:${clientVersion}`, `Withdrawn: ${clientVersion} is back on its base or embedded content.`);
      },
    },
    "POST /cdn/required-packs": {
      action: "cdn.publish", method: "POST",
      run(ctx) {
        const clientVersion = String(ctx.form!.get("clientVersion") ?? "").slice(0, 20);
        const packs = ctx.form!.getAll("packs").map(String).slice(0, 200);
        return relay(ctx, "cdn.publish", "/cdn/required-packs", { clientVersion, packs }, `cdn_version:${clientVersion}`, `Required packs for ${clientVersion} saved.`);
      },
    },
    "POST /cdn/releases/delete": {
      action: "cdn.edit", method: "POST",
      async run(ctx) {
        const id = String(ctx.form!.get("id") ?? "").slice(0, 40);
        if (ctx.form!.get("sure") !== "1") return htmlResponse(errorPage(400, "Tick \"I'm sure\" to delete a release. It can't be undone."), 400);
        return relay(ctx, "cdn.edit", "/cdn/releases/delete", { id }, `cdn_release:${id}`, `Deleted release ${id}.`);
      },
    },
  };
}
