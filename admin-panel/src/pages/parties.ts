// Parties page: what runs now, a year timeline, and one card per party.
// The web API owns the schedule (services/partyStore.ts); this page shows it
// and posts changes. Admins view, owners edit. Every dated field the
// operator types is the LAST day (inclusive); the store wants an exclusive
// end, so we add a day on the way out. A save from a stale page is refused.
// After a save we tell the game server to refetch; if it's down the change
// is still saved and players get it within 15 minutes.
import { can } from "../../shared/permissions.ts";
import { appendAudit } from "../audit.ts";
import type { Clients } from "../clients.ts";
import type { RouteCtx, RouteDef } from "../pipeline.ts";
import { htmlResponse } from "../pipeline.ts";
import type { Store } from "../store.ts";
import { html, type SafeHtml } from "../web.ts";
import { page, errorPage } from "./layout.ts";
import { redirect } from "./shared.ts";

interface Phase { id: number; name: string; label: string; defaultDay: number }
interface Party { id: number; name: string; displayName: string; kind: "main" | "side"; phases: Phase[]; packs: string[]; defaultStart: string; defaultEnd: string; inRotation?: boolean; calendar?: boolean }
interface Occ { phaseDays?: Record<string, number>; partyId: number; year: number; start: string; end: string; source: "default" | "moved" | "run" | "forced"; skipped: boolean; kind: "main" | "side" }
interface Win { partyId: number; dateId: number; name: string; kind: "party" | "phase"; start: string; end: string }
interface View {
  now: string;
  schedule: { rev: number; defaults: Record<string, { inRotation: boolean; start: string; end: string }>; edits: unknown[]; allOff: boolean; forced?: { partyId: number; start: string; setBy: string; setAt: string } | null; undo?: { at: string; by: string; what: string } };
  resolved: { occurrences: Occ[]; windows: Win[]; warnings: string[] };
  catalog: { source: "release" | "calendar"; parties: Party[]; packStatus: Record<string, Record<string, boolean>>; olderVersionsMissing: Record<string, string[]> };
  orphans: number[];
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY = 86_400_000;
const UNDO_MS = 10 * 60_000;
const ISO = /^\d{4}-\d\d-\d\d$/;
const MD = /^\d\d-\d\d$/;
const OPS = new Set(["run", "force", "unforce", "endEarly", "move", "skip", "unskip", "phaseDay", "default", "allOff", "undo", "deleteOrphan"]);
const staleCopy = "The party schedule changed since you opened this page (another owner may have edited it). Go back to Parties and try again.";
const BANNERS: Record<string, string> = {
  saved: "Saved. Players see this as they change rooms (~1 min).",
  savedLate: "Saved. The game server couldn't be reached, so players get it within 15 minutes.",
};

const ms = (iso: string) => Date.parse(`${iso}T00:00:00.000Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const pretty = (s: string) => `${MON[Number(s.slice(5, 7)) - 1]} ${Number(s.slice(8, 10))}`;
const validIso = (s: string) => ISO.test(s) && !Number.isNaN(ms(s)) && iso(ms(s)) === s;
const plusDay = (s: string, n: number) => iso(ms(s) + n * DAY);
/** Month-day plus n days (2024 so Feb 29 exists). */
const mdPlus = (md: string, n: number) => plusDay(`2024-${md}`, n).slice(5);
const validMd = (s: string) => MD.test(s) && iso(ms(`2024-${s}`)) === `2024-${s}`;
const lastDay = (end: string) => plusDay(end, -1);
const dateOf = (w: string) => w.slice(0, 10);
const onCalendar = (p: Party | undefined) => p?.calendar !== false;

export function partiesRoutes(clients: Clients, store: Store): Record<string, RouteDef> {
  const load = async (ctx: RouteCtx): Promise<{ ok: true; v: View } | { ok: false; res: Response }> => {
    const r = await clients.callWebApi(ctx.actor, "parties.view", "GET", "/parties");
    if (r.ok && r.status === 200 && r.json?.schedule && r.json?.resolved && r.json?.catalog) return { ok: true, v: r.json as View };
    const why = r.ok ? `HTTP ${r.status}` : r.detail;
    return { ok: false, res: htmlResponse(page({ title: "Parties", staff: ctx.staff, csrf: ctx.csrf, body: html`<p class="error">Couldn't load the party schedule: ${why}</p>` }), 502) };
  };

  const banner = (msg: string | null) => (msg && BANNERS[msg] ? html`<p class="flash">${BANNERS[msg]}</p>` : html``);
  const hidden = (ctx: RouteCtx, v: View, op: string, partyId?: number) =>
    html`<input type="hidden" name="_csrf" value="${ctx.csrf}"><input type="hidden" name="expectRev" value="${v.schedule.rev}"><input type="hidden" name="op" value="${op}">${partyId === undefined ? html`` : html`<input type="hidden" name="partyId" value="${partyId}">`}`;
  const undoForm = (ctx: RouteCtx, v: View) => {
    const u = v.schedule.undo;
    if (!u || Date.parse(v.now) - Date.parse(u.at) > UNDO_MS) return html``;
    return html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "undo")}<button>Undo last change</button> <span class="muted">${u.what}</span></form>`;
  };
  const missingPacks = (p: Party, v: View) => p.packs.filter((l) => {
    const st = v.catalog.packStatus[l];
    return !st || Object.values(st).length === 0 || Object.values(st).some((x) => !x);
  });

  function strip(ctx: RouteCtx, v: View, msg: string | null): SafeHtml {
    const owner = can(ctx.staff.role, ctx.staff.extras, "parties.edit");
    const today = dateOf(v.now), nowMs = Date.parse(v.now);
    const byId = new Map(v.catalog.parties.map((p) => [p.id, p]));
    const nameOf = (id: number) => byId.get(id)?.displayName ?? `party ${id}`;
    const running = v.resolved.windows.filter((w) => w.kind === "party" && Date.parse(w.start) <= nowMs && nowMs < Date.parse(w.end));
    const nowRows = running.map((w) => {
      const total = Math.round((Date.parse(w.end) - Date.parse(w.start)) / DAY);
      const day = Math.floor((nowMs - Date.parse(w.start)) / DAY) + 1;
      const phases = v.resolved.windows.filter((x) => x.kind === "phase" && x.partyId === w.partyId && Date.parse(x.start) <= nowMs && nowMs < Date.parse(x.end));
      const names = phases.map((x) => byId.get(w.partyId)?.phases.find((p) => p.id === x.dateId)?.label ?? x.name);
      const isForced = v.schedule.forced?.partyId === w.partyId;
      return html`<li><a href="/parties/party?id=${w.partyId}"><b>${nameOf(w.partyId)}</b></a> - ${isForced ? html`day ${day}, forced on until turned off` : html`day ${day} of ${total}, last day ${pretty(lastDay(dateOf(w.end)))}`}${names.length ? html` · ${names.join(", ")}` : html``}</li>`;
    });
    const upcoming = v.resolved.occurrences.filter((o) => !o.skipped && o.kind === "main" && o.start > today && onCalendar(byId.get(o.partyId))).sort((a, b) => a.start.localeCompare(b.start))[0];
    const skipNext = owner && upcoming
      ? html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "skip", upcoming.partyId)}<input type="hidden" name="year" value="${upcoming.year}"><button>Skip ${nameOf(upcoming.partyId)} this year</button> <span class="muted">next main party, ${pretty(upcoming.start)}</span></form>`
      : html``;
    const forced = v.schedule.forced ?? null;
    const forcedLine = forced
      ? html`<p class="warn"><a href="/parties/party?id=${forced.partyId}"><b>${nameOf(forced.partyId)}</b></a> is forced on since ${pretty(forced.start)} (by ${forced.setBy}). It stays on until it is turned off.${owner ? html` <form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "unforce")}<button>Turn force off</button></form>` : html``}</p>`
      : html``;
    const allOff = owner
      ? html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "allOff")}<input type="hidden" name="on" value="${v.schedule.allOff ? "0" : "1"}"><button>${v.schedule.allOff ? "Turn parties back on" : "Turn all parties off"}</button></form>`
      : html``;

    // Timeline: one row per party, 12 month cells starting this month (CSS only: the page has no inline styles).
    const nd = new Date(nowMs);
    const months = Array.from({ length: 12 }, (_, i) => {
      const s = Date.UTC(nd.getUTCFullYear(), nd.getUTCMonth() + i, 1), e = Date.UTC(nd.getUTCFullYear(), nd.getUTCMonth() + i + 1, 1);
      return { s, e, label: MON[new Date(s).getUTCMonth()]! };
    });
    const startKey = (p: Party) => {
      const mine = v.resolved.occurrences.filter((o) => o.partyId === p.id && o.source !== "forced").sort((a, b) => a.start.localeCompare(b.start));
      const o = mine.find((x) => x.end > today) ?? mine.at(-1);
      return o ? o.start.slice(5) : (v.schedule.defaults[String(p.id)]?.start ?? p.defaultStart);
    };
    const ordered = v.catalog.parties.filter(onCalendar).sort((a, b) => startKey(a).localeCompare(startKey(b)) || a.id - b.id);
    const rows = ordered.map((p) => {
      const mine = v.resolved.occurrences.filter((o) => o.partyId === p.id);
      if (!mine.length) return html``;
      const cells = months.map((m) => {
        const hit = mine.filter((o) => ms(o.start) < m.e && ms(o.end) > m.s);
        const live = hit.find((o) => !o.skipped) ?? hit[0];
        const cls = live ? `on${live.skipped ? " skipped" : live.source !== "default" ? " moved" : ""}` : "";
        return html`<i class="${cls}" title="${m.label}"></i>`;
      });
      const tags = mine.map((o) => o.source === "forced" ? html`<li>${pretty(o.start)} onward <span class="pill warn">forced on</span></li>` : html`<li>${pretty(o.start)} – ${pretty(lastDay(o.end))} ${o.year}${o.skipped ? html` <span class="pill warn">skipped this year</span>` : o.source === "moved" ? html` <span class="pill warn">moved</span>` : o.source === "run" ? html` <span class="pill">run now</span>` : html``}</li>`);
      return html`<li class="party ${p.kind === "side" ? "sideparty" : "mainparty"}"><a href="/parties/party?id=${p.id}">${p.displayName}</a><span class="track">${cells}</span><ul class="dates">${tags}</ul></li>`;
    });
    const labels = months.map((m) => html`<i>${m.label}</i>`);
    const offCal = v.catalog.parties.filter((p) => !onCalendar(p)).sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id - b.id);
    const offRows = offCal.map((p) => {
      const isForced = forced?.partyId === p.id;
      const mine = v.resolved.occurrences.filter((o) => o.partyId === p.id && o.source !== "forced" && !o.skipped && o.end > today).sort((a, b) => a.start.localeCompare(b.start));
      const live = mine.find((o) => o.start <= today);
      const next = mine.find((o) => o.start > today);
      const status = isForced
        ? html`<span class="pill warn">forced on</span> since ${pretty(forced!.start)}`
        : live ? html`<span class="pill">running</span> until ${pretty(lastDay(live.end))}${next ? html`, then ${pretty(next.start)} – ${pretty(lastDay(next.end))}` : html``}`
        : next ? html`scheduled ${pretty(next.start)} – ${pretty(lastDay(next.end))} ${next.year}`
        : html`<span class="muted">not scheduled</span>`;
      const ctl = (op: string, label: string) => html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, op, op === "unforce" ? undefined : p.id)}<button>${label}</button></form>`;
      const controls = owner
        ? html` ${live && !isForced ? ctl("endEarly", "End it today") : ctl("run", "Run now")} ${isForced ? ctl("unforce", "Turn force off") : ctl("force", "Force on")}`
        : html``;
      return html`<li><a href="/parties/party?id=${p.id}"><b>${p.displayName}</b></a> <span class="muted">${p.kind === "side" ? "side event" : "main party"}</span> - ${status}${controls}</li>`;
    });
    const orphans = v.orphans.map((id) => html`<li>Party ${id} is not in the live release; its saved edits are kept.${owner ? html` <form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "deleteOrphan", id)}<button>Delete its edits</button></form>` : html``}</li>`);
    return page({
      title: "Parties", staff: ctx.staff, csrf: ctx.csrf,
      body: html`${banner(msg)}
${v.catalog.source === "calendar" ? html`<p class="warn">Party list comes from the old calendar. Ship a release to update it.</p>` : html``}
${v.schedule.allOff ? html`<p class="warn">All parties are switched off.</p>` : html``}
${forcedLine}
<h2>Now</h2>${nowRows.length ? html`<ul>${nowRows}</ul>` : html`<p class="muted">No party is running.</p>`}
<p>${skipNext} ${allOff} ${undoForm(ctx, v)}</p>
${v.resolved.warnings.length ? html`<ul class="warn">${v.resolved.warnings.map((w) => html`<li>${w}</li>`)}</ul>` : html``}
<h2>Next 12 months</h2><ul class="timeline"><li class="months"><span></span><span class="track">${labels}</span></li>${rows}</ul>
${offCal.length ? html`<h2>Not on the calendar</h2><p class="muted">These never get dates on their own. They only run when you run, schedule or force them.</p><ul class="offcalendar">${offRows}</ul>` : html``}
${v.orphans.length ? html`<h2>Not in the live release</h2><ul>${orphans}</ul>` : html``}`,
    });
  }

  function card(ctx: RouteCtx, v: View, id: number, q: URLSearchParams, msg: string | null, error?: { text: string; f: FormData }): SafeHtml | null {
    const p = v.catalog.parties.find((x) => x.id === id);
    if (!p) return null;
    const owner = can(ctx.staff.role, ctx.staff.extras, "parties.edit");
    const today = dateOf(v.now), nowMs = Date.parse(v.now);
    const forced = v.schedule.forced ?? null;
    const isForced = forced?.partyId === id;
    const mine = v.resolved.occurrences.filter((o) => o.partyId === id && o.source !== "forced").sort((a, b) => a.start.localeCompare(b.start));
    const occ = mine.find((o) => !o.skipped && o.start <= today && today < o.end) ?? mine.find((o) => o.end > today) ?? mine.at(-1);
    const runningNow = !!occ && !occ.skipped && occ.start <= today && today < occ.end;
    const missing = missingPacks(p, v);
    const def = v.schedule.defaults[String(id)] ?? { inRotation: p.inRotation !== false, start: p.defaultStart, end: p.defaultEnd };
    // The stored day (yearly default merged with this year's edits), also for a phase that has no window because it lands past the end.
    const phaseDay = (ph: Phase, o: Occ): number | null => o.phaseDays?.[String(ph.id)] ?? null;
    const pstart = q.get("pstart") ?? "", pend = q.get("pend") ?? "";
    const previewing = validIso(pstart) && validIso(pend) && ms(pend) >= ms(pstart);
    const shown = previewing && occ ? { ...occ, start: pstart, end: plusDay(pend, 1) } : occ;
    const phaseRows = occ && shown ? p.phases.map((ph) => {
      const day = phaseDay(ph, occ) ?? ph.defaultDay;
      const startsOn = plusDay(shown.start, day - 1);
      const runs = ms(startsOn) < ms(shown.end);
      const form = owner ? html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "phaseDay", id)}<input type="hidden" name="phaseId" value="${ph.id}"><input type="hidden" name="year" value="${occ.year}">day <input type="number" name="day" min="1" max="366" value="${day}" size="4"> <select name="scope"><option value="year">this year only</option><option value="default">every year</option></select> <button>Save</button></form>` : html``;
      return html`<li>${ph.label}: day ${day} → ${pretty(startsOn)}${runs ? html`` : html` <span class="pill bad">won't run this time</span>`}${previewing ? html` <span class="muted">(preview)</span>` : html``} ${form}</li>`;
    }) : [];
    const packs = p.packs.map((l) => {
      const st = v.catalog.packStatus[l] ?? {};
      const plats = Object.entries(st).map(([k, ok]) => html`${k} ${ok ? "✓" : "✗"} `);
      return html`<li>${l}: ${plats.length ? plats : html`not on the release`}</li>`;
    });
    const older = v.catalog.olderVersionsMissing[p.name] ?? [];
    const lastIso = (o: Occ) => lastDay(o.end);
    const control = (op: string, label: string, extra: SafeHtml = html``) => html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, op, id)}${extra}<button>${label}</button></form>`;
    const year = occ?.year ?? Number(today.slice(0, 4));
    const yearly = onCalendar(p);
    const moveYear = !yearly && previewing ? Number(pstart.slice(0, 4)) : year;
    const nameOf = (pid: number) => v.catalog.parties.find((x) => x.id === pid)?.displayName ?? `party ${pid}`;
    const forms = owner ? html`<h3>Change</h3>
<div class="forms">
${runningNow && !isForced ? control("endEarly", "End it today") : html``}
<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "run", id)}<button>Run now</button>${missing.length ? html` <button name="runAnyway" value="1">Run anyway</button>` : html``} <span class="muted">for its usual length, from today</span></form>
${isForced
  ? html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "unforce")}<button>Turn force off</button> <span class="muted">forced on since ${pretty(forced!.start)} by ${forced!.setBy}</span></form>`
  : html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "force", id)}<button>Force on</button>${missing.length ? html` <button name="runAnyway" value="1">Force on anyway</button>` : html``} <span class="muted">stays on until turned off${forced ? html`; replaces ${nameOf(forced.partyId)}, which is forced on now` : p.kind === "main" ? html`; other main parties wait until then` : html``}</span></form>`}
${occ ? control(occ.skipped ? "unskip" : "skip", occ.skipped ? `Un-skip ${year}` : `Skip ${year}`, html`<input type="hidden" name="year" value="${year}">`) : html``}
</div>
<h3>${yearly ? html`Move ${year}` : occ ? html`Reschedule` : html`Schedule`}</h3>
<form method="get" action="/parties/party" class="inline"><input type="hidden" name="id" value="${id}">First day <input type="date" name="pstart" value="${previewing ? pstart : occ?.start ?? ""}"> last day <input type="date" name="pend" value="${previewing ? pend : occ ? lastIso(occ) : ""}"> <button>Preview</button></form>
${previewing ? html`<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "move", id)}<input type="hidden" name="year" value="${moveYear}"><input type="hidden" name="start" value="${pstart}"><input type="hidden" name="end" value="${pend}"><button>Save this move</button></form>` : html``}
${yearly ? html`<h3>Yearly default</h3>
<form method="post" action="/parties/change" class="inline">${hidden(ctx, v, "default", id)}<label><input type="checkbox" name="inRotation" value="1"${def.inRotation ? html` checked` : html``}> runs every year</label> first day <input name="start" value="${def.start}" size="6" placeholder="MM-DD"> last day <input name="end" value="${mdPlus(def.end, -1)}" size="6" placeholder="MM-DD"> <button>Save default</button></form>` : html``}` : html``;
    const err = error
      ? html`<p class="error">${error.text}</p>${owner && error.text.startsWith("Not on the live release") ? html`<form method="post" action="/parties/change" class="inline">${[...error.f.entries()].filter(([k]) => !["runAnyway", "_csrf"].includes(k)).map(([k, val]) => k === "expectRev" || k === "op" || k === "partyId" || k === "year" || k === "start" || k === "end" || k === "inRotation" ? html`<input type="hidden" name="${k}" value="${String(val)}">` : html``)}<input type="hidden" name="_csrf" value="${ctx.csrf}"><button name="runAnyway" value="1">Run anyway</button></form>` : html``}`
      : html``;
    return page({
      title: p.displayName, staff: ctx.staff, csrf: ctx.csrf,
      body: html`${banner(msg)}${err}<p><a href="/parties">← Parties</a></p><h2>${p.displayName} <span class="muted">${p.kind === "side" ? "side event" : "main party"}</span></h2>
${isForced ? html`<p><span class="pill warn">forced on</span> since ${pretty(forced!.start)}: day ${Math.floor((nowMs - ms(forced!.start)) / DAY) + 1}, stays on until turned off. Its normal dates below come back after that.</p>` : html``}
${runningNow && occ ? html`<p>Running now: day ${Math.floor((nowMs - ms(occ.start)) / DAY) + 1} of ${Math.round((ms(occ.end) - ms(occ.start)) / DAY)}.</p>` : html``}
${occ ? html`<p>${occ.skipped ? html`<span class="pill warn">skipped this year</span> ` : html``}${pretty(occ.start)} – ${pretty(lastIso(occ))} ${occ.year}${occ.source === "moved" ? html` <span class="pill warn">moved</span>` : occ.source === "run" ? html` <span class="pill">run now</span>` : html``}</p>` : html`<p class="muted">Nothing scheduled in the next year.</p>`}
${phaseRows.length ? html`<h3>Phases</h3><ul>${phaseRows}</ul>` : html``}
${yearly ? html`<p class="muted">Yearly default: ${def.inRotation ? html`${pretty(`2024-${def.start}`)} – ${pretty(`2024-${mdPlus(def.end, -1)}`)}` : html`not in rotation`}.</p>` : html`<p class="muted">Not on the annual calendar: it never gets dates on its own, only when you run it, schedule it or force it on.</p>`}
<h3>Content</h3>${missing.length ? html`<p class="warn">Not on the live release: upload it on Releases (${missing.join(", ")}).</p>` : html``}
${packs.length ? html`<ul>${packs}</ul>` : html`<p class="muted">Needs no content packs.</p>`}
${older.length ? html`<p class="muted">Older live client versions without this party: ${older.join(", ")}.</p>` : html``}
${forms}
<p>${undoForm(ctx, v)}</p>`,
    });
  }

  return {
    "GET /parties": {
      action: "parties.view", method: "GET",
      async run(ctx) {
        const l = await load(ctx);
        return l.ok ? strip(ctx, l.v, ctx.url.searchParams.get("msg")) : l.res;
      },
    },
    "GET /parties/party": {
      action: "parties.view", method: "GET",
      async run(ctx) {
        const id = Number(ctx.url.searchParams.get("id"));
        if (!Number.isInteger(id)) return htmlResponse(errorPage(400, "Not a party id."), 400);
        const l = await load(ctx);
        if (!l.ok) return l.res;
        const out = card(ctx, l.v, id, ctx.url.searchParams, ctx.url.searchParams.get("msg"));
        return out ?? htmlResponse(errorPage(404, "That party isn't in the live release."), 404);
      },
    },
    "POST /parties/change": {
      action: "parties.edit", method: "POST",
      async run(ctx) {
        const f = ctx.form!;
        const bad = (text: string) => htmlResponse(errorPage(400, text), 400);
        const op = String(f.get("op") ?? "");
        if (!OPS.has(op)) return bad("Unknown change.");
        const expectRev = Number(f.get("expectRev"));
        if (!Number.isInteger(expectRev)) return bad("Missing schedule revision. Reload the page.");
        const str = (k: string) => String(f.get(k) ?? "").trim();
        const num = (k: string) => (/^-?\d+$/.test(str(k)) ? Number(str(k)) : NaN);
        const partyId = num("partyId");
        const needParty = op !== "allOff" && op !== "undo" && op !== "unforce";
        if (needParty && !Number.isInteger(partyId)) return bad("Missing party.");
        let change: Record<string, unknown> = { op, ...(needParty ? { partyId } : {}) };
        if (op === "run" && str("end") !== "") {
          if (!validIso(str("end"))) return bad("Dates must look like 2026-10-24.");
          change.end = plusDay(str("end"), 1);
        } else if (op === "skip" || op === "unskip") {
          if (!Number.isInteger(num("year"))) return bad("Missing year.");
          change.year = num("year");
        } else if (op === "move") {
          if (!Number.isInteger(num("year"))) return bad("Missing year.");
          if (!validIso(str("start")) || !validIso(str("end"))) return bad("Dates must look like 2026-10-24.");
          if (ms(str("end")) < ms(str("start"))) return bad("The last day can't be before the first day.");
          change = { ...change, year: num("year"), start: str("start"), end: plusDay(str("end"), 1) };
        } else if (op === "phaseDay") {
          const scope = str("scope");
          if (!Number.isInteger(num("phaseId")) || !Number.isInteger(num("day")) || (scope !== "year" && scope !== "default")) return bad("Missing phase, day or scope.");
          change = { ...change, phaseId: num("phaseId"), day: num("day"), scope, ...(scope === "year" ? { year: num("year") } : {}) };
        } else if (op === "default") {
          if (!validMd(str("start")) || !validMd(str("end"))) return bad("Dates must look like 10-24 (month-day).");
          change = { ...change, inRotation: str("inRotation") === "1", start: str("start"), end: mdPlus(str("end"), 1) };
        } else if (op === "allOff") {
          change = { op, on: str("on") === "1" };
        }
        const runAnyway = str("runAnyway") === "1";
        const r = await clients.callWebApi(ctx.actor, "parties.edit", "POST", "/parties/change", { change, expectRev, runAnyway });
        if (!r.ok) return htmlResponse(errorPage(502, `Couldn't reach the web API: ${r.detail}`), 502);
        if (r.status === 409) return htmlResponse(errorPage(409, staleCopy), 409);
        if (r.status === 400) return bad(String(r.json?.error ?? "Refused."));
        if (r.status === 422) {
          const l = await load(ctx);
          if (!l.ok) return l.res;
          const text = String(r.json?.error ?? "Refused.");
          const out = Number.isInteger(partyId) ? card(ctx, l.v, partyId, new URLSearchParams(), null, { text, f }) : null;
          return htmlResponse(out ?? page({ title: "Parties", staff: ctx.staff, csrf: ctx.csrf, body: html`<p class="error">${text}</p><p><a href="/parties">← Parties</a></p>` }), 422);
        }
        if (r.status !== 200) return htmlResponse(errorPage(502, `The web API answered HTTP ${r.status}.`), 502);
        appendAudit(store, {
          actor: ctx.staff.email, role: ctx.staff.role, action: "parties.edit", target: Number.isInteger(partyId) && needParty ? `party:${partyId}` : "party_schedule",
          params: { change, expectRev, runAnyway }, reason: null, result: "ok", detail: null,
        });
        const g = await clients.callGameServer(ctx.actor, "parties.edit", "POST", "/parties/refresh", {});
        const msg = g.ok && g.status === 200 ? "saved" : "savedLate";
        return redirect(needParty && Number.isInteger(partyId) && op !== "deleteOrphan" ? `/parties/party?id=${partyId}&msg=${msg}` : `/parties?msg=${msg}`);
      },
    },
  };
}