import { can } from "../../shared/permissions.ts";
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, type SafeHtml } from "../web.ts";
import { when } from "./fmt.ts";
import { page, errorPage } from "./layout.ts";
import { playerPath, redirect } from "./shared.ts";

interface Donor { username: string; coins: number; swid: string | null; displayName: string | null }
interface LogRow { id: number; kind: "donation" | "reset"; username: string; coins: number; totalAfter: number; at: string; swid: string | null; displayName: string | null }
interface Data {
  total: number; donors: number; lastReset: { username: string; coins: number; at: string } | null; top: Donor[];
  log: LogRow[]; count: number; page: number; pageSize: number; player: string | null;
}

const BANNERS: Record<string, string> = { reset: "The Coins For Change total was reset to 0." };
const staleCopy = "Someone donated since you opened this page, so the total changed. Go back to Coins For Change and try again.";
const coins = (n: number) => n.toLocaleString("en-US");

export function cfcRoutes(clients: Clients, store: Store): Record<string, RouteDef> {
  const who = (r: { username: string; swid: string | null; displayName: string | null }) =>
    r.swid ? html`<a href="${playerPath(r.swid)}">${r.displayName || r.username}</a>${r.displayName && r.displayName !== r.username ? html` <span class="muted">${r.username}</span>` : html``}` : html`${r.username}`;

  function view(ctx: RouteCtx, d: Data, msg: string | null): SafeHtml {
    const owner = can(ctx.staff.role, ctx.staff.extras, "cfc.reset");
    const pages = Math.max(1, Math.ceil(d.count / d.pageSize));
    const q = (p: number) => `/cfc?page=${p}${d.player ? `&player=${encodeURIComponent(d.player)}` : ""}`;
    const rows = d.log.map((r) => r.kind === "reset"
      ? html`<tr class="warn"><td>${when(r.at)}</td><td>Reset by ${r.username}</td><td>−${coins(r.coins)}</td><td>0</td></tr>`
      : html`<tr><td>${when(r.at)}</td><td>${who(r)}</td><td>${coins(r.coins)}</td><td>${coins(r.totalAfter)}</td></tr>`);
    const top = d.top.map((t) => html`<li>${who(t)} - ${coins(t.coins)}</li>`);
    const reset = owner
      ? html`<form method="post" action="/cfc/reset" class="inline"><input type="hidden" name="_csrf" value="${ctx.csrf}"><input type="hidden" name="expectTotal" value="${d.total}"><label><input type="checkbox" name="confirm" value="1" required> Clear every player's donations</label> <button>Reset total to 0</button></form>`
      : html``;
    return page({
      title: "Coins For Change", staff: ctx.staff, csrf: ctx.csrf,
      body: html`${msg && BANNERS[msg] ? html`<p class="flash">${BANNERS[msg]}</p>` : html``}
<h2>Total</h2><p><b>${coins(d.total)}</b> coins from ${coins(d.donors)} player${d.donors === 1 ? "" : "s"}.</p>
${d.lastReset ? html`<p class="muted">Last reset ${when(d.lastReset.at)} by ${d.lastReset.username} (${coins(d.lastReset.coins)} coins cleared).</p>` : html``}
<p>${reset}</p>
${top.length ? html`<h2>Top donors</h2><ol>${top}</ol>` : html``}
<h2>Donations log</h2>
<form method="get" action="/cfc" class="inline">Player <input name="player" value="${d.player ?? ""}" size="20"> <button>Filter</button>${d.player ? html` <a href="/cfc">Show everyone</a>` : html``}</form>
${rows.length ? html`<table><thead><tr><th>When</th><th>Player</th><th>Coins</th><th>Total after</th></tr></thead><tbody>${rows}</tbody></table>
<p>${d.page > 0 ? html`<a href="${q(d.page - 1)}">← Newer</a> ` : html``}<span class="muted">Page ${d.page + 1} of ${pages} · ${coins(d.count)} entries</span>${d.page + 1 < pages ? html` <a href="${q(d.page + 1)}">Older →</a>` : html``}</p>`
        : html`<p class="muted">No donations logged yet.</p>`}`,
    });
  }

  return {
    "GET /cfc": {
      action: "cfc.view", method: "GET",
      async run(ctx) {
        const p = Number(ctx.url.searchParams.get("page") ?? 0);
        const pageNo = Number.isInteger(p) && p >= 0 ? p : 0;
        const player = String(ctx.url.searchParams.get("player") ?? "").trim().slice(0, 64);
        const r = await clients.callWebApi(ctx.actor, "cfc.view", "POST", "/cfc/view", { page: pageNo, ...(player ? { player } : {}) });
        if (!r.ok) return htmlResponse(errorPage(502, `Couldn't reach the web API: ${r.detail}`), 502);
        if (r.status === 404) return htmlResponse(page({ title: "Coins For Change", staff: ctx.staff, csrf: ctx.csrf, body: html`<p class="error">No player called ${player}.</p><p><a href="/cfc">← Coins For Change</a></p>` }), 404);
        if (r.status !== 200 || !Array.isArray(r.json?.log)) return htmlResponse(errorPage(502, `The web API answered HTTP ${r.status}.`), 502);
        return view(ctx, r.json as Data, ctx.url.searchParams.get("msg"));
      },
    },
    "POST /cfc/reset": {
      action: "cfc.reset", method: "POST",
      async run(ctx) {
        const f = ctx.form!;
        if (String(f.get("confirm") ?? "") !== "1") return htmlResponse(errorPage(400, "Tick the box to confirm the reset."), 400);
        const expectTotal = Number(f.get("expectTotal"));
        if (!Number.isInteger(expectTotal)) return htmlResponse(errorPage(400, "Missing total. Reload the page."), 400);
        const r = await clients.callWebApi(ctx.actor, "cfc.reset", "POST", "/cfc/reset", { expectTotal });
        if (!r.ok) return htmlResponse(errorPage(502, `Couldn't reach the web API: ${r.detail}`), 502);
        if (r.status === 409) return htmlResponse(errorPage(409, staleCopy), 409);
        if (r.status !== 200) return htmlResponse(errorPage(502, `The web API answered HTTP ${r.status}.`), 502);
        appendAudit(store, {
          actor: ctx.staff.email, role: ctx.staff.role, action: "cfc.reset", target: "cfc_total",
          params: { cleared: r.json?.cleared ?? expectTotal }, reason: null, result: "ok", detail: null,
        });
        return redirect("/cfc?msg=reset");
      },
    },
  };
}
