// Coins from the classic minigames: a finish needs its own one-time ticket,
// pays once however often it is repeated, and is capped by the time played
// on the server's clock, per ticket and per player per day. The server picks
// the double coins game and doubles after the caps.
import { Database } from "bun:sqlite";
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { createPlayer } from "./lib/mix-client.ts";

const { check, finish } = makeChecker();
const api = await startWebApi({ env: { ALLOW_SWID_AUTH: "1" } });
const sql = (q: string, ...p: any[]) => { const d = new Database(api.dbPath); try { d.exec("PRAGMA busy_timeout = 2000"); return d.query(q).all(...p) as any[]; } finally { d.close(); } };
const MIN = 60_000, HOUR = 60 * MIN;
const START = "/minigame/v1/classic/start", FINISH = "/minigame/v1/classic/finish";

const request = async (method: string, path: string, body?: unknown, swid?: string) => {
  const r = await fetch(`${api.base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(swid && { Authorization: "Basic " + btoa(`${swid}:x`) }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json };
};

let n = 0;
async function player() {
  const swid = `{classic-${n++}}`;
  await createPlayer(api.base, api.dbPath, swid, `Classic${n}x`);
  const username = sql("SELECT username FROM player_identity WHERE swid = ?", swid)[0].username as string;
  const call = (method: string, path: string, body?: unknown) => request(method, path, body, swid);
  await call("GET", "/player/v1/");
  const coins = () => sql("SELECT coins FROM player_assets WHERE username = ?", username)[0]?.coins as number;
  // Starts a game and moves its start back, as if it had been played that long.
  const start = async (game: string, playedMs = 0) => {
    const r = await call("POST", START, { game });
    if (playedMs) sql("UPDATE classic_minigame_tickets SET issued_at = issued_at - ? WHERE ticket = ?", playedMs, r.json.ticket);
    return r.json.ticket as string;
  };
  const end = (ticket: unknown, game: string, won: unknown) => call("POST", FINISH, { ticket, game, coins: won });
  return { username, call, coins, start, end };
}

try {
  const first = await player();
  const double = (await first.call("GET", "/minigame/v1/classic/double")).json.game as string;
  const GAMES = ["mg_BeanCounter", "mg_IceFishing", "mg_JetpackReboot", "mg_PuffleRoundup", "mg_Pizzatron", "mg_SmoothieSmash", "mg_SushiDrop", "mg_PuffleRescue", "mg_HydroHopper", "mg_SystemDefender"];
  check(GAMES.includes(double), `the server names today's double game (${double})`);
  const [game, other] = GAMES.filter((g) => g !== double);

  // ---- login and input ----
  {
    const r = await request("POST", START, { game });
    const f = await request("POST", FINISH, { ticket: "x", game, coins: 1 });
    check(r.status === 401 && f.status === 401, `both calls need a login (${r.status}, ${f.status})`);
    const unknown = await first.call("POST", START, { game: "mg_MadeUp" });
    check(unknown.status === 400, `an unknown game gets no ticket (${unknown.status})`);
  }

  // ---- a normal game, and repeats ----
  {
    const p = await player(), before = p.coins();
    const t = await p.start(game, 2 * MIN);
    const r = await p.end(t, game, 250);
    check(r.status === 200 && r.json.coins === 250 && r.json.doubled === false && p.coins() === before + 250, `a game pays what was won (${r.json?.coins}, ${before} -> ${p.coins()})`);
    check(r.json.assets?.coins === before + 250, `the answer has the new balance (${r.json.assets?.coins})`);
    const again = await p.end(t, game, 250), more = await p.end(t, game, 900);
    check(again.status === 200 && again.json.coins === 250 && more.json.coins === 250 && p.coins() === before + 250, `a reused ticket gives the first result and pays nothing (${again.json?.coins}, ${more.json?.coins}, ${p.coins()})`);

    const u = await p.start(game, 2 * MIN), mid = p.coins();
    const many = await Promise.all(Array.from({ length: 10 }, () => p.end(u, game, 100)));
    check(many.every((m) => m.json?.coins === 100) && p.coins() === mid + 100, `ten finishes at once pay once (${mid} -> ${p.coins()})`);

    const z = await p.start(game), beforeZero = p.coins();
    const zero = await p.end(z, game, 0);
    check(zero.status === 200 && zero.json.coins === 0 && p.coins() === beforeZero, `a game that won nothing closes its ticket (${zero.status})`);
  }

  // ---- bad tickets ----
  {
    const p = await player(), q = await player(), before = p.coins();
    const none = await p.call("POST", FINISH, { game, coins: 10 });
    const made = await p.end("made-up", game, 10);
    check(none.status === 400 && made.status === 404 && p.coins() === before, `no ticket or a made-up one pays nothing (${none.status}, ${made.status})`);

    const theirs = await q.start(game, MIN), qBefore = q.coins();
    const stolen = await p.end(theirs, game, 10);
    check(stolen.status === 404 && p.coins() === before && q.coins() === qBefore, `someone else's ticket pays nobody (${stolen.status})`);
    const owner = await q.end(theirs, game, 10);
    check(owner.status === 200 && q.coins() === qBefore + 10, `and still works for its owner (${owner.status})`);
    const repeated = await p.end(theirs, game, 10);
    check(repeated.status === 404 && !repeated.json?.assets, `a finished one doesn't show its result to others (${repeated.status})`);

    const t = await p.start(game, MIN);
    const wrong = await p.end(t, other, 10);
    check(wrong.status === 409 && p.coins() === before, `a ticket for another game is refused (${wrong.status})`);

    const old = await p.start(game, 3 * HOUR + MIN);
    const expired = await p.end(old, game, 10);
    check(expired.status === 410 && p.coins() === before, `an expired ticket is refused (${expired.status})`);

    const paid = await p.start(game, MIN);
    await p.end(paid, game, 10);
    sql("UPDATE classic_minigame_tickets SET issued_at = issued_at - ? WHERE ticket = ?", 3 * HOUR, paid);
    const late = await p.end(paid, game, 10);
    check(late.status === 200 && late.json.coins === 10 && p.coins() === before + 10, `repeating a paid one after it expired still gives its result (${late.status})`);
  }

  // ---- too many open tickets ----
  {
    const p = await player(), before = p.coins();
    const tickets: string[] = [];
    for (let i = 0; i < 4; i++) tickets.push(await p.start(game));
    const open = sql("SELECT COUNT(*) AS c FROM classic_minigame_tickets WHERE username = ? AND finished_at IS NULL", p.username)[0].c;
    const oldest = await p.end(tickets[0], game, 10);
    check(open === 3 && oldest.status === 404 && p.coins() === before, `a fourth open game drops the oldest (${open} open, ${oldest.status})`);
    const rest = await Promise.all(tickets.slice(1).map((t) => p.end(t, game, 10)));
    check(rest.every((r) => r.status === 200) && p.coins() === before + 30, `the other three still pay (${p.coins() - before})`);
    const next = await p.end(await p.start(game), game, 10);
    check(next.status === 200, `finished games don't count as open (${next.status})`);
  }

  // ---- amounts ----
  {
    const p = await player(), before = p.coins();
    const t = await p.start(game, 5 * MIN);
    const bad = [-1, -100000, 1.5, "50", null, 1e300, [5], true];
    const codes = [];
    for (const b of bad) codes.push((await p.end(t, game, b)).status);
    codes.push((await p.call("POST", FINISH, { ticket: t, game })).status);
    check(codes.every((c) => c === 400) && p.coins() === before, `negative, non-whole and non-number amounts are refused (${codes.join(" ")})`);
    const ok = await p.end(t, game, 5);
    check(ok.status === 200 && p.coins() === before + 5, `and don't use the ticket up (${ok.status})`);
  }

  // ---- caps ----
  {
    const p = await player();
    const now = await p.end(await p.start(game), game, 1000);
    check(now.json.coins >= 300 && now.json.coins <= 305, `right after the start: 300 at most (${now.json.coins})`);
    const four = await p.end(await p.start(game, 4 * MIN), game, 5000);
    check(four.json.coins >= 900 && four.json.coins <= 905, `after 4 minutes: 300 + 4 x 150 (${four.json.coins})`);
    const hour = await p.end(await p.start(game, HOUR), game, 5000);
    check(hour.json.coins === 1500, `after an hour: 1,500 per ticket (${hour.json.coins})`);
    const lied = await p.call("POST", FINISH, { ticket: await p.start(game), game, coins: 1000, played: HOUR, issued_at: 0, time: 0, doubled: true });
    check(lied.json.coins <= 305, `times and doubling sent by the client are ignored (${lied.json.coins})`);
    check(/coins cut to \d+ by the time cap/.test(api.logs()) && /cut to 1500 by the ticket cap/.test(api.logs()), "cuts are logged with their cap");
  }

  // ---- daily cap and reset ----
  {
    const p = await player(), before = p.coins();
    const paid: number[] = [];
    for (let i = 0; i < 5; i++) paid.push((await p.end(await p.start(game, HOUR), game, 1500)).json.coins);
    check(paid.join() === "1500,1500,1500,500,0" && p.coins() === before + 5000, `5,000 a day over all games (${paid.join(" ")})`);
    check(/cut to 500 by the day cap/.test(api.logs()), "and that cut is logged");
    const q = await player();
    check((await q.end(await q.start(game, HOUR), game, 1500)).json.coins === 1500, "another player has their own daily cap");
    sql("UPDATE classic_minigame_days SET day = day - 1 WHERE username = ?", p.username);
    const next = await p.end(await p.start(game, HOUR), game, 1500);
    const row = sql("SELECT coins FROM classic_minigame_days WHERE username = ?", p.username);
    check(next.json.coins === 1500 && row.length === 1 && row[0].coins === 1500, `the next day starts from zero (${next.json.coins}, counted ${row[0]?.coins})`);
  }

  // ---- double coins ----
  {
    const p = await player(), before = p.coins();
    const s = await p.call("POST", START, { game: double });
    check(s.json.doubled === true && (await p.call("POST", START, { game })).json.doubled === false, "a ticket says whether its game is doubled");
    sql("UPDATE classic_minigame_tickets SET issued_at = issued_at - ? WHERE ticket = ?", HOUR, s.json.ticket);
    const r = await p.end(s.json.ticket, double, 2000);
    check(r.json.earned === 1500 && r.json.coins === 3000 && r.json.doubled === true && p.coins() === before + 3000, `doubled after the caps (${r.json.earned} -> ${r.json.coins})`);
    check(sql("SELECT coins FROM classic_minigame_days WHERE username = ?", p.username)[0].coins === 1500, "the daily cap counts coins before doubling");
    const again = await p.end(s.json.ticket, double, 2000);
    check(again.json.coins === 3000 && p.coins() === before + 3000, `a repeat isn't doubled again (${again.json.coins})`);
  }

  // ---- restart ----
  {
    const p = await player(), t = await p.start(game, MIN), done = await p.start(game, MIN);
    await p.end(done, game, 20);
    const before = p.coins();
    await api.restart();
    const again = await p.end(done, game, 20), open = await p.end(t, game, 30);
    check(again.json?.coins === 20 && open.json?.coins === 30 && p.coins() === before + 30, `tickets survive a restart (${again.status}, ${open.status})`);
    check((await p.call("GET", "/minigame/v1/classic/double")).json.game === double, "and so does the double game");
  }

  // ---- every game gets its day ----
  {
    process.env.ICEBERG_DB_PATH = ":memory:";
    const { doubleGame } = await import("../web-api/src/services/classicMinigames.ts");
    const block = Array.from({ length: 10 }, (_, i) => doubleGame(20_000 + i));
    check(new Set(block).size === 10, "each game is the double game once every ten days");
  }

  // ---- the QA route stays off ----
  {
    const p = await player(), before = p.coins();
    for (const method of ["POST", "PUT"]) await p.call(method, "/reward/v1/qa", { coins: 5000 });
    check(p.coins() === before, `/reward/v1/qa still pays nothing (${p.coins()})`);
  }
} finally {
  api.stop();
}
finish();
