// CDN page, upload tokens (owners only, cdn.edit): what the Unity release
// tools and tools/cdn-upload.ts use for /cdn-upload/*. A new token is shown
// once, on the page that creates it; the web API keeps only its hash and
// the panel never stores or audits it. Also lists recent upload use.
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, type SafeHtml } from "../web.ts";
import { errorPage, page } from "./layout.ts";

export interface TokenRow { id: number; label: string; createdBy: string; createdAt: string; revokedAt: string | null; lastUsedAt: string | null }
export interface UploadRow { at: string; label: string | null; address: string; action: string; detail: string | null; result: string }

export function tokensSection(ctx: RouteCtx, tokens: TokenRow[], uploads: UploadRow[]): SafeHtml {
  const hidden = html`<input type="hidden" name="_csrf" value="${ctx.csrf}">`;
  const list = tokens.length
    ? html`<table><thead><tr><th>Label</th><th>Created</th><th>Last used</th><th>State</th><th></th></tr></thead><tbody>${tokens.map((t) => html`<tr><td>${t.label}</td><td>${t.createdAt} by ${t.createdBy}</td><td>${t.lastUsedAt ?? "never"}</td><td>${t.revokedAt ? `revoked ${t.revokedAt}` : "live"}</td><td>${
      t.revokedAt ? html`` : html`<form method="post" action="/cdn/tokens/revoke">${hidden}<input type="hidden" name="id" value="${String(t.id)}"><button>Revoke</button></form>`}</td></tr>`)}</tbody></table>`
    : html`<p class="muted">No upload tokens yet.</p>`;
  const log = uploads.length
    ? html`<h3>Recent uploads</h3><table><thead><tr><th>When</th><th>Token</th><th>From</th><th>Action</th><th>Result</th><th>Detail</th></tr></thead><tbody>${uploads.map((u) => html`<tr><td>${u.at}</td><td>${u.label ?? "(none)"}</td><td>${u.address}</td><td>${u.action}</td><td>${u.result}</td><td>${u.detail ?? ""}</td></tr>`)}</tbody></table>`
    : html``;
  return html`<h2>Upload tokens</h2><p class="muted">For the Unity release tools and tools/cdn-upload.ts. A token can upload base content and releases (which land ready, not live) and read content state files. It can't go live, delete, or change rows, except that a new base adds rows for its own new version.</p>
${list}<form method="post" action="/cdn/tokens/create">${hidden}<label>Label <input name="label" maxlength="40" placeholder="tyler-laptop"></label> <button>Create token</button></form>${log}`;
}

export function cdnTokenRoutes(clients: Clients, store: Store): Record<string, RouteDef> {
  const audit = (ctx: RouteCtx, target: string, params: Record<string, unknown>, result: "ok" | "error", detail: string | null) =>
    appendAudit(store, { actor: ctx.staff.email, role: ctx.staff.role, action: "cdn.edit", target, params, reason: null, result, detail });
  return {
    "POST /cdn/tokens/create": {
      action: "cdn.edit", method: "POST",
      async run(ctx) {
        const label = String(ctx.form!.get("label") ?? "").trim().slice(0, 60);
        const r = await clients.callCdnServer(ctx.actor, "cdn.edit", "POST", "/cdn/tokens/create", { label });
        if (!r.ok) { audit(ctx, "cdn_token:new", { label }, "error", r.detail.slice(0, 300)); return htmlResponse(errorPage(502, `Couldn't reach the CDN server: ${r.detail}`), 502); }
        if (r.status !== 200 || typeof r.json?.token !== "string") {
          const msg = String(r.json?.error ?? `The CDN server answered HTTP ${r.status}.`);
          audit(ctx, "cdn_token:new", { label }, "error", msg.slice(0, 300));
          return htmlResponse(errorPage(r.status === 400 ? 400 : 502, msg), r.status === 400 ? 400 : 502);
        }
        audit(ctx, `cdn_token:${r.json.id}`, { label }, "ok", null);
        // The panel sends no-store on every page, so this one isn't cached either.
        return page({
          title: "Upload token", staff: ctx.staff, csrf: ctx.csrf,
          body: html`<p>Upload token <b>${label}</b> created.</p><p><code>${r.json.token}</code></p><p class="warn">Copy this token now. It won't be shown again.</p><p class="muted">Put it in the Unity tools' Glacier/Server Settings, or in ICEBERG_UPLOAD_TOKEN for tools/cdn-upload.ts. Revoke it on the CDN page if it leaks.</p><p><a href="/cdn">Back to CDN</a></p>`,
        });
      },
    },
    "POST /cdn/tokens/revoke": {
      action: "cdn.edit", method: "POST",
      async run(ctx) {
        const id = Number(ctx.form!.get("id"));
        if (!Number.isSafeInteger(id) || id < 1) return htmlResponse(errorPage(400, "Bad token id."), 400);
        const r = await clients.callCdnServer(ctx.actor, "cdn.edit", "POST", "/cdn/tokens/revoke", { id });
        if (!r.ok) { audit(ctx, `cdn_token:${id}`, { revoke: true }, "error", r.detail.slice(0, 300)); return htmlResponse(errorPage(502, `Couldn't reach the CDN server: ${r.detail}`), 502); }
        if (r.status !== 200) { audit(ctx, `cdn_token:${id}`, { revoke: true }, "error", `HTTP ${r.status}`); return htmlResponse(errorPage(r.status === 404 ? 404 : 502, r.status === 404 ? "That token is unknown or already revoked." : `The CDN server answered HTTP ${r.status}.`), r.status === 404 ? 404 : 502); }
        audit(ctx, `cdn_token:${id}`, { revoke: true }, "ok", null);
        return page({ title: "Upload token", staff: ctx.staff, csrf: ctx.csrf, body: html`<p>Token ${String(id)} revoked. Uploads with it stop at once.</p><p><a href="/cdn">Back to CDN</a></p>` });
      },
    },
  };
}
