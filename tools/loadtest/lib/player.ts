// One simulated player for the realistic benchmark: the real client's login
// burst, a room join (with room-full overflow), an SFS login, the two
// notification pollers, and the behaviour loop (walking at 5 moves/s, chat,
// emotes, outfit changes, rewards, room changes, logout). Every outcome lands
// in shared metric recorders. An observer joins one room and only measures
// how long other players' moves take to reach it.
import { Recorder } from "./metrics.ts";
import { HttpClient } from "./http.ts";
import { LoadClient, type Account } from "./loadclient.ts";
import { MoveLag } from "./movelag.ts";
import { Behaviour, PollSchedule, pickRoom, type BehaviourConfig, type Action } from "./behaviour.ts";
import { loginBurst, poll, chatVerify, claimReward, postOutfit, join, type Group, type CallResult } from "./webcalls.ts";
import type { Target } from "./target.ts";

export interface PlayerMetrics {
  join: Recorder;
  moveLag: Recorder;
  api: Record<Group, Recorder>;
  /** ok per completed action; fail per error or unexpected disconnect. */
  errors: Recorder;
}

export function makePlayerMetrics(): PlayerMetrics {
  const groups: Group[] = ["login", "poll", "chat", "reward", "outfit", "join"];
  return {
    join: new Recorder(), moveLag: new Recorder(), errors: new Recorder(),
    api: Object.fromEntries(groups.map((g) => [g, new Recorder()])) as Record<Group, Recorder>,
  };
}

export const CHAT_LINES = ["hi", "hello!", "nice igloo", "lol", "anyone here?", "brb", "cool outfit", "gg", "see you", "waddle on"];

export interface SimPlayerOpts {
  acct: Account;
  target: Target;
  /** Source address in 127/8 (--spread). */
  src?: string;
  behaviour: BehaviourConfig;
  lang: string;
  rng: () => number;
  metrics: PlayerMetrics;
  observer?: boolean;
  /** Observers: the room they sit in. Players: ignored (picked by weight). */
  room?: string;
  chatLines: string[];
  /** Called when the player logs out by itself (churn), so the scenario can replace it. */
  onLogout?: (p: SimPlayer) => void;
  /** Called when the player dies (dropped connection, failed room change); it has already stopped. */
  onDead?: (p: SimPlayer) => void;
}

export class SimPlayer {
  up = false;
  room = "";
  world = "";
  onChat: (() => void) | null = null;
  /** ms the login burst took, and from its start to standing in the first room. */
  loginBurstMs = NaN;
  firstJoinMs = NaN;
  private http: HttpClient;
  private client: LoadClient | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private stopping = false;
  private switching = false;
  private behaviour: Behaviour;
  private pos = { x: 0, z: 0, dx: 0, dz: 0 };
  private seq = { cp: 0, mix: 0 };

  constructor(private o: SimPlayerOpts) {
    const sn = o.target.servername;
    this.http = new HttpClient(o.target.webapi, { localAddress: o.src, servername: sn, host: sn });
    this.behaviour = new Behaviour(o.behaviour, o.rng);
  }

  liveTimers(): number { return this.timers.size; }

  /** A game `time.get` round trip on this player's connection (the game responsiveness probe). */
  timeGet(): Promise<number> {
    return this.client && !this.client.closed ? this.client.timeGet() : Promise.reject(new Error("not connected"));
  }

  async start(): Promise<void> {
    const t0 = performance.now();
    this.record(await loginBurst(this.http, this.o.acct));
    this.loginBurstMs = performance.now() - t0;
    const room = this.o.observer ? (this.o.room ?? "Town") : pickRoom(this.o.behaviour.roomWeights, this.o.rng);
    // The first join is timed from the start of the login burst: what a player waits to get in.
    if (!(await this.enter(room, t0))) return;
    this.firstJoinMs = performance.now() - t0;
    this.up = true;
    this.watchdog();
    for (const which of ["cp", "mix"] as const) this.pollAgain(which, new PollSchedule([2, 5, 10], 0.1, this.o.rng), false);
    if (!this.o.observer) this.stepAfter(0);
  }

  async stop(): Promise<void> {
    this.teardown(true);
  }

  /** Tests only: cut the game connection as if the server or network dropped it. */
  dropConnectionForTest(): void { this.client?.dropTransportForTest(); }

  /** Stop everything for good: no timer, poll or action runs after this. */
  private teardown(closeClient: boolean): void {
    this.stopping = true;
    this.up = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (closeClient) this.client?.close();
    this.client = null;
    this.http.close();
  }

  /** A dead player is counted once, stopped, and handed back so the scenario can replace it. */
  private die(kind: string): void {
    if (this.stopping) return;
    this.o.metrics.errors.fail(kind);
    this.teardown(true);
    this.o.onDead?.(this);
  }

  /** Notice a dropped connection even when no action is due (observers have none). */
  private watchdog(): void {
    this.later(1000, () => {
      if (!this.switching && (!this.client || this.client.closed)) { this.die("disconnect"); return; }
      this.watchdog();
    });
  }

  // ---- internals ----

  private later(ms: number, fn: () => void | Promise<void>): void {
    if (this.stopping) return;
    const t = setTimeout(async () => { this.timers.delete(t); if (!this.stopping) await fn(); }, ms);
    this.timers.add(t);
  }

  private record(results: CallResult[]): boolean {
    let ok = true;
    for (const r of results) {
      const fine = r.expected || (r.status > 0 && r.status < 400);
      if (fine) { this.o.metrics.api[r.group].ok(r.ms); this.o.metrics.errors.ok(0); }
      else { ok = false; this.o.metrics.api[r.group].fail(r.status ? `http ${r.status}` : "network", r.ms); this.o.metrics.errors.fail(`${r.group} ${r.status || "network"}`); }
    }
    return ok;
  }

  /** Join `room` over the web API, then log in to the game server. Records join time. */
  private async enter(room: string, t0 = performance.now()): Promise<boolean> {
    try {
      const j = await join(this.http, this.o.acct, room, this.o.lang);
      this.record(j.results);
      const { gameHost, gamePort, transport, servername } = this.o.target;
      const c = new LoadClient(gameHost, gamePort, transport, this.o.acct.username, j.joinRoomData, { localAddress: this.o.src, servername });
      await c.open();
      if (!(await c.login())) { c.close(); throw new Error("login-timeout"); }
      if (this.stopping) { c.close(); return false; }
      if (this.o.observer) c.onMove = (_s, y) => { const l = MoveLag.lagMs(y); if (l !== undefined) this.o.metrics.moveLag.ok(l); };
      c.onChat = () => this.onChat?.();
      this.client = c;
      this.room = room; this.world = j.world;
      this.o.metrics.join.ok(performance.now() - t0);
      this.o.metrics.errors.ok(0);
      return true;
    } catch (e) {
      if (this.stopping) return false;
      const kind = (e as Error).message.slice(0, 60);
      this.o.metrics.join.fail(kind, performance.now() - t0);
      this.o.metrics.errors.fail(`join: ${kind}`);
      return false;
    }
  }

  private pollAgain(which: "cp" | "mix", sched: PollSchedule, got: boolean): void {
    this.later(sched.nextDelayMs(got), async () => {
      const p = await poll(this.http, this.o.acct, which, this.seq[which]);
      if (this.stopping) return;
      this.record([p.result]);
      this.seq[which] = p.sequence;
      this.pollAgain(which, sched, p.gotNotification);
    });
  }

  /** Schedule the next behaviour action, net of the time the last one took. */
  private stepAfter(spentMs: number): void {
    const { delayMs, action } = this.behaviour.next();
    this.later(Math.max(0, delayMs - spentMs), async () => {
      const t0 = performance.now();
      await this.act(action);
      if (this.stopping || !this.up) return;
      this.stepAfter(performance.now() - t0);
    });
  }

  private async act(a: Action): Promise<void> {
    const c = this.client;
    if (!c || c.closed) {
      if (!this.switching) this.die("disconnect");
      return;
    }
    const errs = this.o.metrics.errors;
    switch (a.kind) {
      case "walk-start": {
        const ang = this.o.rng() * Math.PI * 2;
        this.pos.dx = Math.cos(ang) * 0.8; this.pos.dz = Math.sin(ang) * 0.8; // ~4 units/s at 5 moves/s
        return;
      }
      case "move":
        this.pos.x = Math.max(-30, Math.min(30, this.pos.x + this.pos.dx));
        this.pos.z = Math.max(-30, Math.min(30, this.pos.z + this.pos.dz));
        c.move(this.pos.x, this.pos.z);
        return;
      case "walk-stop": c.stop(this.pos.x, this.pos.z); errs.ok(0); return;
      case "emote": c.emote(); errs.ok(0); return;
      case "chat": {
        c.chatActivity();
        const line = this.o.chatLines[Math.floor(this.o.rng() * this.o.chatLines.length)]!;
        const v = await chatVerify(this.http, this.o.acct, line);
        if (this.record(v.results) && v.signedJson && this.client === c && !c.closed) { c.chat(v.signedJson); errs.ok(0); }
        return;
      }
      case "outfit": {
        if (this.record([await postOutfit(this.http, this.o.acct)]) && this.client === c && !c.closed) { c.setOutfitVar(); errs.ok(0); }
        return;
      }
      case "reward": if (this.record([await claimReward(this.http, this.o.acct)])) errs.ok(0); return;
      case "change-room": {
        // The client disconnects before joining another room (JoinRoom refuses while logged in).
        this.switching = true;
        c.close(); this.client = null;
        const ok = await this.enter(a.room);
        this.switching = false;
        // enter() already counted the failure; the player can't continue, so it dies (and is replaced).
        if (!ok && !this.stopping) { this.teardown(true); this.o.onDead?.(this); }
        return;
      }
      case "logout":
        c.logout(); errs.ok(0);
        this.teardown(false); // logout() closes the socket once the packet is out
        this.o.onLogout?.(this);
        return;
    }
  }
}
