import { badRequest as bad, type Route } from "../../../admin-panel/shared/listener.ts";

export interface CfcDonor { username: string; coins: number; swid: string | null; displayName: string | null }
export interface CfcLogRow { id: number; kind: "donation" | "reset"; username: string; coins: number; totalAfter: number; at: string; swid: string | null; displayName: string | null }
export interface CfcSummary { total: number; donors: number; lastReset: { username: string; coins: number; at: string } | null; top: CfcDonor[] }

export interface CfcStore {
  summary(): CfcSummary;
  log(page: number, pageSize: number, username: string | null): { count: number; rows: CfcLogRow[] };
  reset(by: string): number;
  findUsernameNoCase(name: string): string | null;
}

const PAGE_SIZE = 50;
const oneLine = (s: string, max: number) => String(s).slice(0, max).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

export function cfcRoutes(store: CfcStore): Record<string, Route> {
  return {
    "/cfc/view": {
      method: "POST", action: "cfc.view",
      run(body) {
        const page = body?.page ?? 0;
        if (!Number.isInteger(page) || page < 0 || page > 1_000_000) return bad("page must be a whole number");
        const player = body?.player;
        if (player !== undefined && player !== null && (typeof player !== "string" || player.length > 64)) return bad("player must be a username");
        let username: string | null = null;
        if (typeof player === "string" && player.trim()) {
          username = store.findUsernameNoCase(player.trim());
          if (!username) return { status: 404, json: { error: "unknown player" } };
        }
        const log = store.log(page, PAGE_SIZE, username);
        return { status: 200, json: { ...store.summary(), log: log.rows, count: log.count, page, pageSize: PAGE_SIZE, player: username } };
      },
    },
    "/cfc/reset": {
      method: "POST", action: "cfc.reset",
      run(body, actor) {
        const expectTotal = body?.expectTotal;
        if (!Number.isInteger(expectTotal)) return bad("expectTotal must be a whole number");
        if (store.summary().total !== expectTotal) return { status: 409, json: { error: "stale" } };
        const cleared = store.reset(actor.email);
        console.log(`[${new Date().toISOString()}] [CFC] total reset (${cleared} coins cleared) by ${oneLine(actor.email, 64)}`);
        return { status: 200, json: { cleared } };
      },
    },
  };
}
