// Dailies page: which daily challenges run on which day. One schedule for
// every player, one list per month-day, repeating every year; the web API
// stores it (services/dailySchedule.ts) and only today's listed tasks count
// and pay. Admins view it; owners edit one day at a time. Odd shapes (not
// 6 tasks, unknown or repeated ids) are saved and shown as warnings, so
// custom days stay possible. A save made from a stale page is refused.
import { can } from "../../shared/permissions.ts";
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, type SafeHtml } from "../web.ts";
import { page, errorPage } from "./layout.ts";

interface Schedule { version: 1; days: Record<string, string[]> }
interface Warning { key: string; warning: string }
interface PoolTask { id: string; group: number; mascot: string | null }
interface Data { schedule: Schedule; warnings: Warning[]; pool: PoolTask[] }

const GROUPS = ["individual", "teamwork", "community"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_SLOTS = 6;
const KEY = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const staleCopy = "This day changed since you opened it (another owner may have edited it). Go back to Dailies and try again.";
const pad = (n: number) => String(n).padStart(2, "0");
const daysIn = (month: number) => new Date(Date.UTC(2024, month, 0)).getUTCDate(); // 2024: Feb has 29

export function dailiesRoutes(clients: Clients, store: Store): Record<string, RouteDef> {
  const load = async (ctx: RouteCtx): Promise<{ ok: true; data: Data } | { ok: false; res: Response }> => {
    const r = await clients.callWebApi(ctx.actor, "dailies.view", "GET", "/dailies");
    if (r.ok && r.status === 200 && r.json?.schedule) return { ok: true, data: r.json as Data };
    const why = r.ok ? `HTTP ${r.status}` : r.detail;
    return { ok: false, res: htmlResponse(page({ title: "Dailies", staff: ctx.staff, csrf: ctx.csrf, body: html`<p class="error">Couldn't load the daily schedule: ${why}</p>` }), 502) };
  };

  function month(ctx: RouteCtx, d: Data, m: number): SafeHtml {
    const today = new Date().toISOString().slice(5, 10);
    const warned = new Set(d.warnings.map((w) => w.key));
    const cells = Array.from({ length: daysIn(m) }, (_, i) => {
      const key = `${pad(m)}-${pad(i + 1)}`;
      const cls = `day${key === today ? " today" : ""}${warned.has(key) ? " warn" : ""}`;
      return html`<li class="${cls}"><a href="/dailies/day?key=${key}"><b>${i + 1}</b></a><ul>${(d.schedule.days[key] ?? []).map((id) => html`<li>${id}</li>`)}</ul></li>`;
    });
    const nav = MONTHS.map((name, i) => (i + 1 === m ? html`<b>${name.slice(0, 3)}</b> ` : html`<a href="/dailies?month=${pad(i + 1)}">${name.slice(0, 3)}</a> `));
    return page({
      title: "Dailies", staff: ctx.staff, csrf: ctx.csrf,
      body: html`<p class="muted">One list per day for every player, repeating every year. Only today's tasks count and pay. A day is normally 4 tasks, ClothingCatalogSubmission and TaskCompletion_5.</p>
<p>${nav}</p><h2>${MONTHS[m - 1]}</h2><ol class="cal">${cells}</ol>
<p class="muted">${d.warnings.length} warning(s) across the year.</p>`,
    });
  }

  function day(ctx: RouteCtx, d: Data, key: string, banner?: SafeHtml): SafeHtml {
    const edit = can(ctx.staff.role, ctx.staff.extras, "dailies.edit");
    const ids = d.schedule.days[key] ?? [];
    const known = new Set(d.pool.map((t) => t.id));
    const picker = (current: string | undefined) => {
      const extra = current && !known.has(current) ? html`<option value="${current}" selected>${current} · unknown</option>` : html``;
      return html`<p><select name="ids"${edit ? html`` : html` disabled`}><option value=""></option>${extra}${d.pool.map((t) =>
        t.id === current
          ? html`<option value="${t.id}" selected>${t.id} · ${GROUPS[t.group] ?? t.group}${t.mascot ? ` · ${t.mascot}` : ""}</option>`
          : html`<option value="${t.id}">${t.id} · ${GROUPS[t.group] ?? t.group}${t.mascot ? ` · ${t.mascot}` : ""}</option>`)}</select></p>`;
    };
    const slots = Array.from({ length: Math.max(DAY_SLOTS, ids.length) }, (_, i) => picker(ids[i]));
    const warnings = d.warnings.filter((w) => w.key === key);
    const [mm, dd] = key.split("-").map(Number);
    return page({
      title: `Dailies ${key}`, staff: ctx.staff, csrf: ctx.csrf,
      body: html`${banner ?? html``}<p><a href="/dailies?month=${pad(mm!)}">← ${MONTHS[mm! - 1]}</a></p><h2>${MONTHS[mm! - 1]} ${dd}</h2>
${warnings.length ? html`<ul class="warn">${warnings.map((w) => html`<li>${w.warning}</li>`)}</ul>` : html``}
<form method="post" action="/dailies/day"><input type="hidden" name="_csrf" value="${ctx.csrf}"><input type="hidden" name="key" value="${key}"><input type="hidden" name="expect" value="${JSON.stringify(ids)}">
${slots}${edit ? html`<button>Save</button>` : html``}</form>
<p class="muted">Changes reach the game server within 5 minutes and players on their next room join. A task new to the client also needs its definitions shipped in a content release.</p>`,
    });
  }

  return {
    "GET /dailies": {
      action: "dailies.view", method: "GET",
      async run(ctx) {
        const l = await load(ctx);
        if (!l.ok) return l.res;
        const q = Number(ctx.url.searchParams.get("month"));
        const m = Number.isInteger(q) && q >= 1 && q <= 12 ? q : new Date().getUTCMonth() + 1;
        return month(ctx, l.data, m);
      },
    },
    "GET /dailies/day": {
      action: "dailies.view", method: "GET",
      async run(ctx) {
        const key = String(ctx.url.searchParams.get("key") ?? "");
        if (!KEY.test(key)) return htmlResponse(errorPage(400, "Not a month-day (MM-DD)."), 400);
        const l = await load(ctx);
        return l.ok ? day(ctx, l.data, key) : l.res;
      },
    },
    "POST /dailies/day": {
      action: "dailies.edit", method: "POST",
      async run(ctx) {
        const f = ctx.form!;
        const key = String(f.get("key") ?? "");
        const ids = f.getAll("ids").map((v) => String(v).trim()).filter((v) => v !== "");
        const expect = String(f.get("expect") ?? "");
        const r = await clients.callWebApi(ctx.actor, "dailies.edit", "POST", "/dailies/day", { key, ids, expect });
        if (!r.ok) return htmlResponse(errorPage(502, `Couldn't reach the web API: ${r.detail}`), 502);
        if (r.status === 409) return htmlResponse(errorPage(409, staleCopy), 409);
        if (r.status === 400) return htmlResponse(errorPage(400, String(r.json?.error ?? "Refused.")), 400);
        if (r.status !== 200 || !r.json?.schedule) return htmlResponse(errorPage(502, `The web API answered HTTP ${r.status}.`), 502);
        let before: string[] = [];
        try { const b = JSON.parse(expect); if (Array.isArray(b)) before = b.map(String); } catch { /* the web API already checked it */ }
        appendAudit(store, {
          actor: ctx.staff.email, role: ctx.staff.role, action: "dailies.edit", target: `daily_schedule:${key}`,
          params: { before, after: r.json.schedule.days[key] ?? [] }, reason: null, result: "ok", detail: null,
        });
        const l = await load(ctx);
        const data: Data = l.ok ? l.data : { schedule: r.json.schedule, warnings: r.json.warnings ?? [], pool: [] };
        return day(ctx, data, key, html`<p class="muted">Saved.</p>`);
      },
    },
  };
}
