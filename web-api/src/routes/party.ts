/**
 * Party Routes
 *
 * - GET  /cdn/party-schedule.json        public: v2 schedule (v1 fields + dated windows)
 * - GET  /api/internal/party             game server: mode, party, active keys
 * - POST /api/internal/party-override    game server: set mode / party (:admin-party)
 *
 * The schedule itself lives in services/partyStore.ts; the panel edits it
 * through the admin listener (admin/routes-parties.ts).
 */
import express from "express";
import { isInternalRequest } from "../utils/internalSecret.ts";
import { logSafe } from "../utils/logSafe.ts";
import { activeWindows, type Window } from "../services/partySchedule.ts";
import { applyChange, currentResolved, findParty, getSchedule, type StoredSchedule } from "../services/partyStore.ts";
import type { LiveCatalog } from "../services/partyCatalog.ts";

const router = express.Router();
const DAY = 86_400_000;
const MAX_DATES = 200;
const keyOf = (w: { dateId: number; name: string }) => `${w.dateId}|${w.name}`;
const partyKey = (p: { id: number; name: string }) => `${p.id}|${p.name}`;
const todayOf = (now: Date) => now.toISOString().slice(0, 10);

interface View { schedule: StoredSchedule; windows: Window[]; catalog: LiveCatalog }
let memo: { rev: number; bucket: number; v: View } | undefined;

/** The resolved schedule; recomputed at most every 5 s unless it was just edited. */
function view(now: Date): View {
    const schedule = getSchedule(now);
    const bucket = Math.floor(now.getTime() / 5000);
    if (memo && memo.rev === schedule.rev && memo.bucket === bucket) return memo.v;
    const { resolved, catalog } = currentResolved(now);
    const v = { schedule, windows: resolved.windows, catalog };
    memo = { rev: schedule.rev, bucket, v };
    return v;
}

function stateOf(v: View, now: Date) {
    const today = todayOf(now);
    const live = new Set(v.windows.filter((w) => w.kind === "party").map((w) => w.partyId));
    const run = v.schedule.edits.find((e) => e.action === "run" && e.start! <= today && today < e.end! && live.has(e.partyId));
    const party = run ? v.catalog.parties.find((p) => p.id === run.partyId) : undefined;
    return {
        mode: v.schedule.allOff ? "none" : party ? "party" : "auto",
        party: party ? partyKey(party) : null,
        active: activeWindows({ occurrences: [], windows: v.windows, warnings: [] }, now).filter((w) => w.kind === "party").map(keyOf),
    };
}

router.get("/cdn/party-schedule.json", (_req, res) => {
    const now = new Date();
    const v = view(now);
    const st = stateOf(v, now);
    const horizon = now.getTime() + 7 * DAY;
    const dates = v.windows
        .filter((w) => Date.parse(w.end) > now.getTime() && Date.parse(w.start) < horizon)
        .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.dateId - b.dateId)
        .slice(0, MAX_DATES);
    res.set("Cache-Control", "public, max-age=60");
    res.json({
        // Stays 1: clients before dated windows reject any other version. `dates` and `rev` are extra keys they ignore.
        version: 1,
        rev: v.schedule.rev,
        mode: st.mode,
        party: st.party,
        calendar: v.catalog.parties.map((p) => {
            const d = v.schedule.defaults[String(p.id)];
            return { id: p.id, name: p.name, start: d?.start ?? p.defaultStart, end: d?.end ?? p.defaultEnd, calendar: d ? d.inRotation : p.inRotation !== false };
        }),
        dates,
        serverTime: Date.now(),
    });
});

router.get("/api/internal/party", (req, res) => {
    if (!isInternalRequest(req)) return res.status(403).json({ error: "Forbidden" });
    const now = new Date();
    res.json(stateOf(view(now), now));
});

router.post("/api/internal/party-override", express.json(), (req, res) => {
    if (!isInternalRequest(req)) return res.status(403).json({ error: "Forbidden" });
    const body = req.body ?? {};
    const mode = body.mode;
    if (mode !== "auto" && mode !== "party" && mode !== "none") return res.status(400).json({ error: "bad mode" });
    const setBy = typeof body.setBy === "string" ? body.setBy.slice(0, 64) : undefined;
    const actor = setBy ?? "game-server";
    const now = new Date();
    // No "run anyway" here: that override is the owner's, in the panel. A party whose content packs aren't
    // on the live release is refused with the reason, which the in-game command shows.
    const opts = { runAnyway: false, now };
    const catalog = currentResolved(now).catalog;
    const party = mode === "party" ? findParty(catalog.parties, body.party) : undefined;
    if (mode === "party" && !party) return res.status(400).json({ error: "unknown party", valid: catalog.parties.map((p) => p.name) });

    const step = (change: Parameters<typeof applyChange>[0]) => applyChange(change, getSchedule(now).rev, actor, opts);
    const fail = (r: { status: number; error: string }) => res.status(r.status).json({ error: r.error });
    const startRev = getSchedule(now).rev;
    // End any run that's going now, so the override starts from "nothing forced".
    const clearRuns = () => {
        const today = todayOf(now);
        for (const e of getSchedule(now).edits.filter((x) => x.action === "run" && x.start! <= today && today < x.end!)) {
            const r = step({ op: "endEarly", partyId: e.partyId });
            if (!r.ok && r.status !== 400) return r; // 400: the run wasn't visible any more
        }
        return null;
    };
    let failed: { status: number; error: string } | null | undefined;
    if (mode === "none") { const r = step({ op: "allOff", on: true }); if (!r.ok) failed = r; }
    else {
        if (getSchedule(now).allOff) { const r = step({ op: "allOff", on: false }); if (!r.ok) failed = r; }
        failed ??= clearRuns();
        if (!failed && mode === "party") { const r = step({ op: "run", partyId: party!.id }); if (!r.ok) failed = r; }
    }
    if (failed) {
        // Put things back the way they were when the override can't be applied.
        if (getSchedule(now).rev !== startRev) step({ op: "undo" });
        return fail(failed);
    }
    const key = party ? partyKey(party) : undefined;
    console.log(`[${new Date().toISOString()}] [PARTY] override set mode=${mode} party=${key ?? "-"} by ${logSafe(setBy ?? "-", 64)}`);
    res.json(stateOf(view(now), now));
});

export default router;
