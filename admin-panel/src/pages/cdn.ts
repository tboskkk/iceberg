// CDN page: the switch and the list of client builds the island client's
// boot files are served for. Admins view it; owners change it. A change
// goes dry run → confirm page → save → audit, and a confirm made from a
// stale page (the list changed meanwhile) is refused.
import { can } from "../../shared/permissions.ts";
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, type SafeHtml } from "../web.ts";
import { page, errorPage } from "./layout.ts";

const PLATFORMS = ["standalonewindows64", "standaloneosx", "standalonelinux64", "android", "ios", "webgl"];
const WARNING = "Builds not on this list get the forced-upgrade screen. Turning the CDN off fixes it on their next boot.";

interface Entry { client: string; platform: string; contentVersion: string }
interface Config { enabled: boolean; entries: Entry[]; setBy?: string; setAt?: string }

const key = (e: Entry) => `${e.client}|${e.platform}|${e.contentVersion}`;
const label = (e: Entry) => `${e.client} ${e.platform} ${e.contentVersion.slice(0, 8)}`;

export function cdnRoutes(clients: Clients, store: Store): Record<string, RouteDef> {
  const load = async (ctx: RouteCtx): Promise<{ ok: true; config: Config } | { ok: false; res: Response }> => {
    const r = await clients.callWebApi(ctx.actor, "cdn.view", "GET", "/cdn");
    if (r.ok && r.status === 200 && r.json?.config) return { ok: true, config: r.json.config };
    const why = r.ok ? `HTTP ${r.status}` : r.detail;
    return { ok: false, res: htmlResponse(page({ title: "CDN", staff: ctx.staff, csrf: ctx.csrf, body: html`<p class="error">Couldn't load the CDN settings: ${why}</p>` }), 502) };
  };

  function listing(ctx: RouteCtx, c: Config, banner?: SafeHtml): SafeHtml {
    const edit = can(ctx.staff.role, ctx.staff.extras, "cdn.edit");
    const status = html`<p>The CDN is <b>${c.enabled ? "on" : "off"}</b> (${c.setAt ? html`set by ${c.setBy ?? "?"} at ${c.setAt}` : html`never set`}).</p><p class="warn">${WARNING}</p>`;
    if (!edit) {
      return page({
        title: "CDN", staff: ctx.staff, csrf: ctx.csrf,
        body: html`${banner ?? html``}${status}<table><thead><tr><th>Client</th><th>Platform</th><th>Content version</th></tr></thead><tbody>${c.entries.map((e) => html`<tr><td>${e.client}</td><td>${e.platform}</td><td><code>${e.contentVersion}</code></td></tr>`)}</tbody></table>`,
      });
    }
    const select = (cur: string) => html`<select name="platform">${PLATFORMS.map((p) => html`<option value="${p}"${p === cur ? html` selected` : html``}>${p}</option>`)}</select>`;
    const rows = [...c.entries.map((e, i) => html`<tr><td><input name="client" value="${e.client}"></td><td>${select(e.platform)}</td><td><input name="contentVersion" value="${e.contentVersion}" size="42"></td><td><label><input type="checkbox" name="remove" value="${i}"> remove</label></td></tr>`),
      html`<tr><td><input name="client" placeholder="1.15.0"></td><td>${select("")}</td><td><input name="contentVersion" size="42" placeholder="40 hex characters"></td><td class="muted">new row</td></tr>`];
    return page({
      title: "CDN", staff: ctx.staff, csrf: ctx.csrf,
      body: html`${banner ?? html``}${status}<form method="post" action="/cdn/save"><input type="hidden" name="_csrf" value="${ctx.csrf}"><input type="hidden" name="rev" value="${c.setAt ?? "none"}">
<p><label><input type="checkbox" name="enabled" value="1"${c.enabled ? html` checked` : html``}> CDN on</label></p>
<table><thead><tr><th>Client</th><th>Platform</th><th>Content version</th><th></th></tr></thead><tbody>${rows}</tbody></table>
<p><label>Import rows (JSON printed by tools/cdn-seed-versions.ts)<br><textarea name="import" rows="4" cols="80"></textarea></label></p>
<button>Review…</button></form>`,
    });
  }

  const staleCopy = "The CDN settings changed since you opened this page (another owner may have edited them). Go back to CDN and try again.";

  return {
    "GET /cdn": {
      action: "cdn.view", method: "GET",
      async run(ctx) { const l = await load(ctx); return l.ok ? listing(ctx, l.config) : l.res; },
    },
    "POST /cdn/save": {
      action: "cdn.edit", method: "POST",
      async run(ctx) {
        const f = ctx.form!;
        const l = await load(ctx);
        if (!l.ok) return l.res;
        const current = l.config;

        const [cl, pl, cv] = [f.getAll("client"), f.getAll("platform"), f.getAll("contentVersion")].map((a) => a.map(String));
        const removed = new Set(f.getAll("remove").map(String));
        const proposed: Entry[] = [];
        for (let i = 0; i < cl!.length; i++) {
          if (removed.has(String(i))) continue;
          const e = { client: cl![i]!.trim(), platform: pl![i] ?? "", contentVersion: (cv![i] ?? "").trim() };
          if (!e.client && !e.contentVersion) continue; // the blank add row
          proposed.push(e);
        }
        const imp = String(f.get("import") ?? "").trim();
        if (imp) {
          let parsed: unknown;
          try { parsed = JSON.parse(imp); } catch { parsed = null; }
          if (!Array.isArray(parsed) || parsed.some((e) => !e || typeof e !== "object")) return htmlResponse(errorPage(400, "Import isn't a JSON array of rows."), 400);
          for (const e of parsed as any[]) {
            const row = { client: String(e.client ?? ""), platform: String(e.platform ?? ""), contentVersion: String(e.contentVersion ?? "") };
            if (!proposed.some((p) => key(p) === key(row))) proposed.push(row);
          }
        }
        const enabled = f.get("enabled") === "1";
        const rev = String(f.get("rev") ?? "none");
        const body = { enabled, entries: proposed, expectSetAt: rev === "none" ? null : rev };
        const confirmed = f.get("confirm") === "1";

        const r = await clients.callWebApi(ctx.actor, "cdn.edit", "POST", "/cdn/save", { ...body, dryRun: !confirmed });
        if (!r.ok) return htmlResponse(errorPage(502, `Couldn't reach the web API: ${r.detail}`), 502);
        if (r.status === 409) return htmlResponse(errorPage(409, staleCopy), 409);
        if (r.status === 400) return htmlResponse(errorPage(400, String(r.json?.error ?? "Refused.")), 400);
        if (r.status !== 200 || !r.json?.config) return htmlResponse(errorPage(502, `The web API answered HTTP ${r.status}.`), 502);
        const after: Config = r.json.config;

        const before = new Map(current.entries.map((e) => [key(e), e]));
        const next = new Map(after.entries.map((e) => [key(e), e]));
        const added = after.entries.filter((e) => !before.has(key(e)));
        const gone = current.entries.filter((e) => !next.has(key(e)));

        if (!confirmed) {
          const headline = current.enabled === after.enabled ? (after.enabled ? "Keep the CDN on" : "Keep the CDN off") : after.enabled ? "Turn the CDN on" : "Turn the CDN off";
          return page({
            title: "Confirm", staff: ctx.staff, csrf: ctx.csrf,
            body: html`<p><b>${headline}</b> with ${after.entries.length} build(s).</p>
<p>Added: ${added.length ? added.map((e) => html`<code>${label(e)}</code> `) : html`none`}</p>
<p>Removed: ${gone.length ? gone.map((e) => html`<code>${label(e)}</code> `) : html`none`}</p>
${after.enabled ? html`<p class="warn">${WARNING}</p>` : html``}
<form method="post" action="/cdn/save"><input type="hidden" name="_csrf" value="${ctx.csrf}"><input type="hidden" name="rev" value="${rev}">
${after.enabled ? html`<input type="hidden" name="enabled" value="1">` : html``}
${after.entries.map((e) => html`<input type="hidden" name="client" value="${e.client}"><input type="hidden" name="platform" value="${e.platform}"><input type="hidden" name="contentVersion" value="${e.contentVersion}">`)}
<input type="hidden" name="confirm" value="1"><button>Confirm</button> <a href="/cdn">Cancel</a></form>`,
          });
        }

        appendAudit(store, {
          actor: ctx.staff.email, role: ctx.staff.role, action: "cdn.edit", target: "cdn_config",
          params: { before: { enabled: current.enabled, entries: current.entries.length }, after: { enabled: after.enabled, entries: after.entries.length }, added: added.map(label), removed: gone.map(label) },
          reason: null, result: "ok", detail: null,
        });
        return listing(ctx, after, html`<p class="muted">Saved. Clients pick this up on their next boot.</p>`);
      },
    },
  };
}
