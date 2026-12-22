// CDN server page (/cdn-server): what the CDN server (iceberg) is running
// and serves, plus four controls. All of it is relayed to the CDN server's
// own admin listener (src/admin/, "cdn-server", 127.0.0.1:8093); this file
// only renders it and relays actions.
//   cdn.view     see status and the bundle list
//   cdn.publish  check for / apply new bundles, bump the boot config version
//   cdn.edit     (owner) switch debug error pages on or off
import { can } from "../../shared/permissions.ts";
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, type SafeHtml } from "../web.ts";
import { page, errorPage } from "./layout.ts";

interface Status {
  pid: number; runtime: string; startedAt: string; uptimeSeconds: number; memoryMb: number;
  listen: { host: string; port: number };
  content: { clientVersion: string; contentVersion: string; abTestGroup: string };
  cpipeConfigVersion: number;
  configVersionSource: "env" | "file" | "new";
  bootConfig: { path: string; current: BootEntry; next: BootEntry };
  bundles: number;
  bundlesByPlatform: Record<string, number>;
  debugErrors: { enabled: boolean; until: string | null };
}
interface Entry { path: string; crc: string; v: number }
interface BootEntry { v: number; [key: string]: unknown }
interface Diff { added: string[]; removed: string[]; changed: string[] }
interface FileRow { name: string; type: "dir" | "file" | "link" | "other"; size: number | null; modified: string }

const SHOWN = 50;
const uptime = (s: number) => {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const bytes = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const filesHref = (p: string) => (p ? `/cdn-server/files?path=${encodeURIComponent(p)}` : "/cdn-server/files");
const pretty = (o: unknown) => JSON.stringify(o, null, 2);
const when = (unixSeconds: number) => { try { return new Date(unixSeconds * 1000).toISOString(); } catch { return String(unixSeconds); } };

function sectionDiffHtml(d: Diff): SafeHtml {
  const list = (label: string, a: string[]) => a.length
    ? html`<p>${label}: ${a.slice(0, SHOWN).map((p) => html`<code>${p}</code> `)}${a.length > SHOWN ? html`and ${String(a.length - SHOWN)} more` : html``}</p>`
    : html``;
  return html`${list("New", d.added)}${list("Changed", d.changed)}${list("Gone", d.removed)}`;
}

/** The CDN-server section's HTML (status, bundles, boot config, debug-errors), without the page shell. */
function sectionHtml(ctx: RouteCtx, s: Status, entries: Entry[], banner?: SafeHtml): SafeHtml {
    const publish = can(ctx.staff.role, ctx.staff.extras, "cdn.publish");
    const owner = can(ctx.staff.role, ctx.staff.extras, "cdn.edit");
    const hidden = html`<input type="hidden" name="_csrf" value="${ctx.csrf}">`;
    const platforms = Object.entries(s.bundlesByPlatform).map(([p, n]) => `${p}: ${n}`).join(", ") || "none";

    const statusTable = html`<table><tbody>
<tr><th>Runtime</th><td>${s.runtime} (pid ${s.pid}), up ${uptime(s.uptimeSeconds)} since ${s.startedAt}, ${s.memoryMb} MB</td></tr>
<tr><th>Listening</th><td>${s.listen.host}:${s.listen.port}</td></tr>
<tr><th>Client version</th><td>${s.content.clientVersion}</td></tr>
<tr><th>Content version</th><td>${s.content.contentVersion}</td></tr>
<tr><th>A/B test group</th><td>${s.content.abTestGroup}</td></tr>
</tbody></table>`;

    const content = html`<h2>Desktop bundles</h2>
<p>${s.bundles} listed in the manifest (${platforms}). <a href="/cdn-server/files">Browse the cpipe files</a></p>
${publish ? html`<form method="post" action="/cdn-server/check">${hidden}<button>Check for changes</button> <span class="muted">compares the folder with what is served; changes nothing</span></form>
<form method="post" action="/cdn-server/rescan">${hidden}<button>Rescan bundles</button> <span class="muted">makes new, changed and removed bundles live in the manifest now. The server pauses while it hashes the files.</span></form>` : html``}
${entries.length ? html`<details><summary>Bundle list (${entries.length})</summary><table><thead><tr><th>Path</th><th>CRC32</th><th>Version</th></tr></thead><tbody>${entries.map((e) => html`<tr><td>${e.path}</td><td><code>${e.crc}</code></td><td>${e.v}</td></tr>`)}</tbody></table></details>` : html`<p class="muted">No bundles listed.</p>`}`;

    const bc = s.bootConfig;
    const boot = html`<h2>Boot config</h2>
<p>The Mix app refetches its boot config file (<code>${bc.path}</code>) when its version number changes. The number stays as it is, also across restarts, until someone pushes a new one.</p>
${s.configVersionSource === "env"
  ? html`<p class="warn">MIX_CPIPE_CONFIG_VERSION is set in the CDN server's environment, so a restart goes back to that number. Remove it to keep pushed versions.</p>`
  : html`<p class="muted">The number is saved in src/mix-state.json on the CDN server.</p>`}
<table><thead><tr><th>Now</th><th>After "Push new boot config"</th></tr></thead><tbody><tr>
<td><pre>${pretty(bc.current)}</pre><span class="muted">version ${when(bc.current.v)}</span></td>
<td><pre>${pretty(bc.next)}</pre><span class="muted">version ${when(bc.next.v)}</span></td>
</tr></tbody></table>
${publish ? html`<form method="post" action="/cdn-server/config-version">${hidden}<button>Push new boot config</button> <span class="muted">sets the version to the time of the press (shown above as an estimate)</span></form>` : html``}`;

    const dbg = s.debugErrors.enabled
      ? html`<p class="warn">Error pages are showing error details (stack traces) to anyone who hits an error, ${s.debugErrors.until ? html`until ${s.debugErrors.until}` : html`until the server restarts`}.</p>${owner ? html`<form method="post" action="/cdn-server/debug-errors">${hidden}<input type="hidden" name="enabled" value="0"><button>Turn off</button></form>` : html``}`
      : html`<p>Off. Error pages show no details.</p>${owner ? html`<form method="post" action="/cdn-server/debug-errors">${hidden}<input type="hidden" name="enabled" value="1"><label>Minutes <input name="minutes" value="15" size="4"></label> <button>Turn on</button> <span class="muted">switches itself off again (1-240 minutes)</span></form>` : html``}`;

    return html`<h2>CDN server</h2>${banner ?? html``}${statusTable}${content}${boot}<h2>Debug error pages</h2>${dbg}`;
}

/**
 * The CDN-server section for the merged /cdn page: loads status + content
 * and renders just the section. A failure renders an inline error instead
 * of failing the whole page, so each half of /cdn works independently.
 */
export async function cdnServerSection(clients: Clients, ctx: RouteCtx): Promise<SafeHtml> {
  const [s, c] = await Promise.all([
    clients.callCdnServer(ctx.actor, "cdn.view", "GET", "/cdnserver/status"),
    clients.callCdnServer(ctx.actor, "cdn.view", "GET", "/cdnserver/content"),
  ]);
  if (!(s.ok && s.status === 200 && s.json?.listen)) {
    const why = s.ok ? `HTTP ${s.status}` : s.detail;
    return html`<h2>CDN server</h2><p class="error">Couldn't reach the CDN server's admin listener: ${why}</p>`;
  }
  const entries: Entry[] = c.ok && c.status === 200 && Array.isArray(c.json?.entries) ? c.json.entries : [];
  return sectionHtml(ctx, s.json as Status, entries);
}

export function cdnServerRoutes(clients: Clients, store: Store): Record<string, RouteDef> {
  const load = async (ctx: RouteCtx): Promise<{ ok: true; status: Status; entries: Entry[] } | { ok: false; res: Response }> => {
    const [s, c] = await Promise.all([
      clients.callCdnServer(ctx.actor, "cdn.view", "GET", "/cdnserver/status"),
      clients.callCdnServer(ctx.actor, "cdn.view", "GET", "/cdnserver/content"),
    ]);
    if (s.ok && s.status === 200 && s.json?.listen) {
      const entries: Entry[] = c.ok && c.status === 200 && Array.isArray(c.json?.entries) ? c.json.entries : [];
      return { ok: true, status: s.json as Status, entries };
    }
    const why = s.ok ? `HTTP ${s.status}` : s.detail;
    return { ok: false, res: htmlResponse(page({ title: "CDN server", staff: ctx.staff, csrf: ctx.csrf, body: html`<p class="error">Couldn't reach the CDN server's admin listener: ${why}</p>` }), 502) };
  };

  const diffHtml = (d: Diff): SafeHtml => sectionDiffHtml(d);

  function listing(ctx: RouteCtx, s: Status, entries: Entry[], banner?: SafeHtml): SafeHtml {
    return page({
      title: "CDN server", staff: ctx.staff, csrf: ctx.csrf,
      body: html`<p><a href="/cdn">&larr; CDN</a></p>${sectionHtml(ctx, s, entries, banner)}`,
    });
  }

  const show = async (ctx: RouteCtx, banner?: SafeHtml): Promise<Response | SafeHtml> => {
    const l = await load(ctx);
    return l.ok ? listing(ctx, l.status, l.entries, banner) : l.res;
  };

  const relay = async (ctx: RouteCtx, action: "cdn.publish" | "cdn.edit", path: string, body: Record<string, unknown>, target: string, done: (json: any) => SafeHtml): Promise<Response | SafeHtml> => {
    const audit = (result: "ok" | "error", detail: string | null) =>
      appendAudit(store, { actor: ctx.staff.email, role: ctx.staff.role, action, target, params: { route: path, ...body }, reason: null, result, detail });
    const r = await clients.callCdnServer(ctx.actor, action, "POST", path, body);
    if (!r.ok) { audit("error", r.detail.slice(0, 300)); return htmlResponse(errorPage(502, `Couldn't reach the CDN server's admin listener: ${r.detail}`), 502); }
    if (r.status !== 200) {
      const msg = String(r.json?.error ?? `The CDN server answered HTTP ${r.status}.`);
      audit("error", msg.slice(0, 300));
      const status = r.status === 400 ? 400 : 502;
      return htmlResponse(errorPage(status, msg), status);
    }
    audit("ok", null);
    return show(ctx, done(r.json));
  };

  const rescanBanner = (j: any, applied: boolean): SafeHtml => {
    const d: Diff = j?.diff ?? { added: [], removed: [], changed: [] };
    const n = d.added.length + d.removed.length + d.changed.length;
    if (n === 0) return html`<p class="muted">No changes: the folder matches what is served (${j?.count ?? 0} bundles).</p>`;
    return html`<p class="muted">${applied ? `Rescanned: ${n} change(s) are live now.` : `${n} change(s) found. Press "Rescan bundles" to make them live.`}</p>${diffHtml(d)}`;
  };

  return {
    "GET /cdn-server": {
      action: "cdn.view", method: "GET",
      run: (ctx) => show(ctx),
    },
    "GET /cdn-server/files": {
      action: "cdn.view", method: "GET",
      async run(ctx) {
        const path = new URL(ctx.req.url).searchParams.get("path") ?? "";
        const r = await clients.callCdnServer(ctx.actor, "cdn.view", "POST", "/cdnserver/files", { path });
        if (!r.ok) return htmlResponse(errorPage(502, `Couldn't reach the CDN server's admin listener: ${r.detail}`), 502);
        if (r.status !== 200 || !Array.isArray(r.json?.entries)) {
          const status = r.status === 400 || r.status === 404 ? r.status : 502;
          return htmlResponse(errorPage(status, String(r.json?.error ?? `The CDN server answered HTTP ${r.status}.`)), status);
        }
        const here: string = String(r.json.path ?? "");
        const rows: FileRow[] = r.json.entries;
        const segs = here ? here.split("/") : [];
        const crumbs = segs.map((seg, i) => html` / <a href="${filesHref(segs.slice(0, i + 1).join("/"))}">${seg}</a>`);
        const table = rows.length
          ? html`<table><thead><tr><th>Name</th><th>Size</th><th>Modified</th></tr></thead><tbody>${rows.map((f) => html`<tr><td>${f.type === "dir" ? html`<a href="${filesHref(here ? `${here}/${f.name}` : f.name)}">${f.name}/</a>` : html`${f.name}${f.type === "link" ? html` <span class="muted">(link)</span>` : html``}`}</td><td>${f.size === null ? "" : bytes(f.size)}</td><td>${f.modified}</td></tr>`)}</tbody></table>`
          : html`<p class="muted">Empty folder.</p>`;
        return page({
          title: "CDN server files", staff: ctx.staff, csrf: ctx.csrf,
          body: html`<p><a href="/cdn-server">&larr; CDN server</a></p><p><b><a href="/cdn-server/files">www/mix/cpipe</a></b>${crumbs}</p>${table}${r.json.truncated ? html`<p class="muted">Showing the first ${rows.length} entries.</p>` : html``}<p class="muted">Read only.</p>`,
        });
      },
    },
    "POST /cdn-server/check": {
      action: "cdn.publish", method: "POST",
      run: (ctx) => relay(ctx, "cdn.publish", "/cdnserver/content/rescan", { dryRun: true }, "cdn_server:content", (j) => rescanBanner(j, false)),
    },
    "POST /cdn-server/rescan": {
      action: "cdn.publish", method: "POST",
      run: (ctx) => relay(ctx, "cdn.publish", "/cdnserver/content/rescan", { dryRun: false }, "cdn_server:content", (j) => rescanBanner(j, true)),
    },
    "POST /cdn-server/config-version": {
      action: "cdn.publish", method: "POST",
      run: (ctx) => relay(ctx, "cdn.publish", "/cdnserver/config-version", {}, "cdn_server:config", (j) => html`<p class="muted">Boot config version ${j?.before} → ${j?.after}. The Mix app picks it up on its next boot.${j?.persisted === false ? " This is not saved: after a restart the server goes back to the version from its environment (or couldn't write mix-state.json; see its log)." : ""}</p>`),
    },
    "POST /cdn-server/debug-errors": {
      action: "cdn.edit", method: "POST",
      run(ctx) {
        const enabled = ctx.form!.get("enabled") === "1";
        const minutes = Number(String(ctx.form!.get("minutes") ?? "15").trim());
        const body: Record<string, unknown> = enabled ? { enabled, minutes } : { enabled };
        return relay(ctx, "cdn.edit", "/cdnserver/debug-errors", body, "cdn_server:debug_errors", (j) =>
          j?.enabled ? html`<p class="muted">Debug error pages are on until ${j.until}.</p>` : html`<p class="muted">Debug error pages are off.</p>`);
      },
    },
  };
}