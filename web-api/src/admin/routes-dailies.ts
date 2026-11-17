// The daily challenge schedule for the panel: GET /dailies (dailies.view)
// and POST /dailies/day (dailies.edit, one month-day at a time). The
// storage functions come in through deps so the server's own module
// instance (services/dailySchedule.ts) is used.
import { badRequest as bad, type Route } from "../../../admin-panel/shared/listener.ts";
// Types only: on the box this folder is a separate copy (deploy-admin.sh).
import type { DailySchedule, ScheduleWarning } from "../services/dailySchedule.ts";

export interface DailiesStore {
  get(): DailySchedule;
  /** Replaces one month-day's ids; throws on a bad key or a non-string id. */
  setDay(key: string, ids: string[]): DailySchedule;
  validate(s: DailySchedule): ScheduleWarning[];
  pool(): { id: string; group: number; mascot: string | null }[];
}

const oneLine = (s: string, max: number) => s.slice(0, max).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

export function dailiesRoutes(store: DailiesStore): Record<string, Route> {
  return {
    "/dailies": {
      method: "GET", action: "dailies.view",
      run: () => {
        const schedule = store.get();
        return { status: 200, json: { schedule, warnings: store.validate(schedule), pool: store.pool() } };
      },
    },
    "/dailies/day": {
      method: "POST", action: "dailies.edit",
      run(body, actor) {
        if (!body || typeof body !== "object") return bad("body must be an object");
        const { key, ids, expect } = body;
        if (typeof key !== "string" || !Array.isArray(ids)) return bad("key and ids required");
        const before = store.get().days[key] ?? [];
        if (expect !== JSON.stringify(before)) return { status: 409, json: { error: "stale" } };
        let schedule: DailySchedule;
        try { schedule = store.setDay(key, ids); } catch (err) { return bad((err as Error).message); }
        const after = schedule.days[key] ?? [];
        console.log(`[${new Date().toISOString()}] [DAILIES] ${oneLine(key, 5)} [${oneLine(before.join(","), 400)}] -> [${oneLine(after.join(","), 400)}] by ${oneLine(actor.email, 64)}`);
        return { status: 200, json: { schedule, warnings: store.validate(schedule) } };
      },
    },
  };
}
