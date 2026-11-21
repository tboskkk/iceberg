// The party schedule for the panel: GET /parties (parties.view) and
// POST /parties/change (parties.edit, owner). The store comes in through
// deps so the server's own module instances (services/partyStore.ts) are used.
import { badRequest as bad, type Route } from "../../../admin-panel/shared/listener.ts";
// Types only: on the box this folder is a separate copy (deploy-admin.sh).
import type { ChangeResult, StoredSchedule } from "../services/partyStore.ts";
import type { LiveCatalog } from "../services/partyCatalog.ts";
import type { Resolved } from "../services/partySchedule.ts";

export interface PartiesStore {
  view(): { schedule: StoredSchedule; resolved: Resolved; catalog: LiveCatalog; orphans: number[] };
  change(change: any, expectRev: number, actor: string, opts: { runAnyway: boolean }): ChangeResult;
}

const oneLine = (s: string, max: number) => String(s).slice(0, max).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

export function partiesRoutes(store: PartiesStore): Record<string, Route> {
  return {
    "/parties": {
      method: "GET", action: "parties.view",
      run: () => ({ status: 200, json: { ...store.view(), now: new Date().toISOString() } }),
    },
    "/parties/change": {
      method: "POST", action: "parties.edit",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const { change, expectRev, runAnyway } = body;
        if (!change || typeof change !== "object" || Array.isArray(change) || typeof change.op !== "string") return bad("change.op required");
        if (!Number.isInteger(expectRev)) return bad("expectRev must be a whole number");
        // "Run anyway" is the owner's override of the content guard; an extras grant never reaches it.
        const override = runAnyway === true && actor.role === "owner";
        const r = store.change(change, expectRev, actor.email, { runAnyway: override });
        console.log(`[${new Date().toISOString()}] [PARTIES] ${oneLine(change.op, 20)} party=${oneLine(String(change.partyId ?? "-"), 10)} -> ${r.ok ? 200 : r.status}${override ? " runAnyway" : ""} by ${oneLine(actor.email, 64)}`);
        if (!r.ok) return { status: r.status, json: { error: r.error } };
        return { status: 200, json: { schedule: r.schedule, resolved: r.resolved } };
      },
    },
  };
}
