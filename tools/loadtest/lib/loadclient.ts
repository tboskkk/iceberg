// A load client that speaks the real protocol against a LIVE box: the WebAPI
// auth + room-join flow, then an SFS2X socket login over TCP or WebSocket.
// It reuses smartfox-server's own wire code so framing is exact, not faked.
//
// This is deliberately separate from tools/lib/sfs-client.ts, which writes
// directly into a throwaway test database and cannot talk to a real server.
import net from "node:net";
import {
  SFSObjectWriter, SFSArrayWriter, encodePacket, tryReadHeader, decodeSFSObject, SFSDataType,
  type SFSObjectData,
} from "../../../smartfox-server/src/sfs-wire.ts";
import type { Transport } from "./target.ts";
import { openWs } from "./wsclient.ts";
import { MoveLag } from "./movelag.ts";
import { HttpClient } from "./http.ts";
import { join } from "./webcalls.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const now = () => performance.now();

/**
 * A distinct source address in 127.0.0.0/8 for index `i`. All of 127/8 is on
 * `lo` by default, so these are valid local source IPs; the server buckets
 * per-IP limits by exact IPv4 address, so spreading across them lets one host
 * exercise the GLOBAL limits instead of hitting the per-IP cap. Use as a TCP
 * localAddress, or (for HTTP, with TRUST_PROXY on) as X-Forwarded-For.
 */
export function spreadIp(i: number): string {
  const n = 2 + (i % 16_000_000);
  return `127.${(n >> 16) & 0xff}.${(n >> 8) & 0xff}.${n & 0xff}`;
}

export interface Account {
  swid: string;
  username: string;
  password: string;
  accessToken: string;
}

const basic = (tokenOrSwid: string) => "Basic " + btoa(`${tokenOrSwid}:x`);

/** POST /jgc/v5/client/T/api-key -> the issued key (only issued keys are accepted). */
export async function issueApiKey(webapi: string, xff?: string): Promise<string> {
  const r = await fetch(`${webapi}/jgc/v5/client/T/api-key`, { method: "POST", headers: xff ? { "X-Forwarded-For": xff } : {} });
  const key = r.headers.get("api-key");
  if (!key) throw new Error(`api-key not issued (${r.status})`);
  return key;
}

/** Register a new account; returns its credentials incl. a fresh access token. */
export async function register(webapi: string, username: string, password: string, xff?: string): Promise<Account> {
  const apiKey = await issueApiKey(webapi, xff);
  const headers: Record<string, string> = { Authorization: `APIKEY ${apiKey}`, "Content-Type": "application/json" };
  if (xff) headers["X-Forwarded-For"] = xff;
  const r = await fetch(`${webapi}/jgc/v5/client/T/guest/register?langPref=en`, {
    method: "POST", headers, body: JSON.stringify({ password, profile: { username } }),
  });
  if (r.status !== 200) throw new Error(`register ${username} -> ${r.status} ${(await r.text()).slice(0, 160)}`);
  const body: any = await r.json();
  const swid = body?.data?.profile?.swid, user = body?.data?.profile?.username, token = body?.data?.token?.access_token;
  if (!swid || !token) throw new Error(`register ${username}: missing swid/token in response`);
  return { swid, username: user, password, accessToken: token };
}

/** POST /guest/login -> a fresh access token for an existing account. */
export async function loginToken(webapi: string, loginValue: string, password: string): Promise<string> {
  const apiKey = await issueApiKey(webapi);
  const r = await fetch(`${webapi}/jgc/v5/client/T/guest/login`, {
    method: "POST", headers: { Authorization: `APIKEY ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ loginValue, password }),
  });
  if (r.status !== 200) throw new Error(`login ${loginValue} -> ${r.status}`);
  const token = ((await r.json()) as any)?.data?.token?.access_token;
  if (!token) throw new Error(`login ${loginValue}: no token`);
  return token;
}

export interface JoinInfo { joinRoomData: string; sessionId: string; world: string; }

/**
 * POST the room-join; returns the signed joinRoomData the SFS login needs.
 * Like the real client, a room-full answer is retried once without a world
 * (see webcalls.join, which holds the logic).
 */
export async function joinRoom(
  webapi: string, accessToken: string, world: string, lang: string, room: string, clientVersion?: string, xff?: string,
): Promise<JoinInfo> {
  const extra: Record<string, string> = {};
  if (clientVersion) extra["X-CP-Client-Version"] = clientVersion;
  if (xff) extra["X-Forwarded-For"] = xff;
  const http = new HttpClient(webapi);
  try {
    const j = await join(http, { accessToken, swid: "" }, room, lang, world, extra);
    return { joinRoomData: j.joinRoomData, sessionId: /"sessionId"\s*:\s*(\d+)/.exec(j.joinRoomData)![1]!, world: j.world };
  } finally { http.close(); }
}

// ---- a transport that carries raw SFS packet bytes ----
interface Conn {
  send(buf: Buffer): void;
  close(): void;
  closed: boolean;
}

function tcpConn(host: string, port: number, onData: (d: Buffer) => void, onClose: () => void, localAddress?: string): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(localAddress ? { host, port, localAddress } : { host, port });
    let settled = false;
    const c: Conn = { closed: false, send: (b) => sock.write(b), close: () => sock.destroy() };
    sock.once("connect", () => { settled = true; resolve(c); });
    sock.on("data", onData);
    sock.on("close", () => { c.closed = true; onClose(); });
    sock.on("error", (e) => { c.closed = true; if (!settled) { settled = true; reject(e); } });
  });
}

/** A single simulated player. Opens the socket, handshakes and logs in. */
export class LoadClient {
  private conn!: Conn;
  private buf = Buffer.alloc(0);
  myId = -1;
  closed = false;

  constructor(
    private host: string,
    private port: number,
    private transport: Transport,
    private username: string,
    private joinRoomData: string,
    private opts: { localAddress?: string; servername?: string } = {},
  ) {}

  /** Opens the transport but does not log in yet. */
  async open(): Promise<void> {
    const onData = (d: Buffer) => this.onData(d);
    const onClose = () => { this.closed = true; };
    // Path isn't checked by the server; this is the SFS2X BlueBox path.
    this.conn = this.transport === "tcp"
      ? await tcpConn(this.host, this.port, onData, onClose, this.opts.localAddress)
      : await openWs(`${this.transport}://${this.host}:${this.port}/BlueBox/websocket`, this.opts, onData, onClose);
  }

  sendRaw(buf: Buffer): void {
    if (!this.conn?.closed) this.conn.send(buf);
  }
  private sendPacket(c: number, a: number, p: SFSObjectWriter): void {
    this.sendRaw(encodePacket(c, a, p).encode("sfs2x"));
  }

  /** c0/a0 handshake then c0/a1 login. Resolves true once the server assigns us an id. */
  async login(timeoutMs = 10_000): Promise<boolean> {
    this.sendPacket(0, 0, new SFSObjectWriter().putUtfString("api", "1.7.6").putUtfString("cl", "loadtest"));
    await sleep(40);
    this.sendPacket(0, 1, new SFSObjectWriter()
      .putUtfString("zn", "ClubPenguin").putUtfString("un", this.username).putUtfString("pw", "")
      .putSFSObject("p", new SFSObjectWriter().putUtfString("joinRoomData", this.joinRoomData)));
    const deadline = now() + timeoutMs;
    while (this.myId < 0 && !this.closed && now() < deadline) await sleep(10);
    return this.myId >= 0;
  }

  /** Fired for other players' `l.a` moves (observers): sender id and the y stamp. */
  onMove: ((senderId: number, y: number) => void) | null = null;
  /** Fired for other players' chat messages. */
  onChat: ((senderId: number) => void) | null = null;
  private timeWaiters: (() => void)[] = [];

  /**
   * An `l.a` Move (LocomotionAction 0) to a point, as the client sends every
   * 200 ms while walking. y carries a MoveLag stamp for move-lag observers.
   */
  move(x = Math.random() * 40 - 20, z = Math.random() * 40 - 20): void {
    const d = Math.hypot(x, z) || 1;
    this.ext13("l.a", new SFSObjectWriter().putByte("a", 0).putFloatArray("p", [x, MoveLag.stamp(), z])
      .putLong("t", BigInt(Date.now())).putFloatArray("d", [x / d, 0, z / d]));
  }
  /** The final Move a walk ends with: zero velocity. (The wire enum has no Stop.) */
  stop(x: number, z: number): void {
    this.ext13("l.a", new SFSObjectWriter().putByte("a", 0).putFloatArray("p", [x, 0, z])
      .putLong("t", BigInt(Date.now())).putFloatArray("v", [0, 0, 0]));
  }
  /** An emote: LocomotionAction.Action1 (7) in the client's Net enum. */
  emote(): void {
    this.ext13("l.a", new SFSObjectWriter().putByte("a", 7).putFloatArray("p", [0, 0, 0]).putLong("t", BigInt(Date.now())));
  }
  /** An outfit change as a user variable: SocketUserVars.OUTFIT = "outfit" (string). */
  setOutfitVar(): void {
    const outfit = JSON.stringify({ parts: [{ definitionId: 1 + Math.floor(Math.random() * 50) }] });
    this.sendPacket(0, 12, new SFSObjectWriter().putSFSArray("vl",
      new SFSArrayWriter().putSFSArray(new SFSArrayWriter().putUtfString("outfit").putVariableType("string").putUtfString(outfit).putBool(false))));
  }
  /** `chat.msg` with the web API's signed verify response as "msg". */
  chat(signedJson: string): void {
    this.ext13("chat.msg", new SFSObjectWriter().putUtfString("msg", signedJson));
  }
  /** `chat.activity`: the typing indicator. */
  chatActivity(): void {
    this.ext13("chat.activity", new SFSObjectWriter());
  }
  /** `time.get` round trip in ms (rejects after 10 s). */
  timeGet(timeoutMs = 10_000): Promise<number> {
    const t0 = now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.timeWaiters = this.timeWaiters.filter((w) => w !== done); reject(new Error("time.get timeout")); }, timeoutMs);
      const done = () => { clearTimeout(timer); resolve(now() - t0); };
      this.timeWaiters.push(done);
      this.ext13("time.get", new SFSObjectWriter().putLong("ct", BigInt(Date.now())));
    });
  }
  /** `zone.logout`, then close. */
  logout(): void {
    this.ext13("zone.logout", new SFSObjectWriter());
    setTimeout(() => this.close(), 200);
  }
  /** A user-variable update (position/state), the most common room packet. */
  setVar(): void {
    this.sendPacket(0, 12, new SFSObjectWriter().putSFSArray("vl",
      new SFSArrayWriter().putSFSArray(new SFSArrayWriter().putUtfString("x").putVariableType("int").putInt(Math.floor(Math.random() * 100)).putBool(false))));
  }
  private ext13(cmd: string, p: SFSObjectWriter): void {
    this.sendPacket(1, 13, new SFSObjectWriter().putUtfString("c", cmd).putSFSObject("p", p));
  }

  /** Tests only: drop the transport as if the server or network cut it. */
  dropTransportForTest(): void { this.conn?.close(); }

  close(): void {
    this.closed = true;
    try { this.conn?.close(); } catch { /* already gone */ }
  }

  private onData(d: Buffer): void {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const h = tryReadHeader(this.buf, "sfs2x");
      if (!h || this.buf.length < h.totalLength) return;
      let env: SFSObjectData;
      try {
        env = decodeSFSObject(this.buf.subarray(h.headerLength, h.totalLength), 0, "sfs2x").value;
      } catch { this.buf = this.buf.subarray(h.totalLength); continue; }
      this.buf = this.buf.subarray(h.totalLength);
      const c = env.c?.value as number, a = env.a?.value as number;
      const p = (env.p?.type === SFSDataType.SFS_OBJECT ? env.p.value : {}) as SFSObjectData;
      if (c === 0 && a === 1 && p.id) this.myId = p.id.value as number;
      else if (c === 1 && a === 13) this.onExtension(p);
    }
  }

  private onExtension(env: SFSObjectData): void {
    const cmd = env.c?.value as string | undefined;
    const p = (env.p?.type === SFSDataType.SFS_OBJECT ? env.p.value : {}) as SFSObjectData;
    const sender = p.senderId?.value as number | undefined;
    if (cmd === "l.a") {
      if (this.onMove && sender !== undefined && sender !== this.myId) {
        const pos = p.p?.value as number[] | undefined;
        if (pos && pos.length === 3) this.onMove(sender, pos[1]!);
      }
    } else if (cmd === "chat.msg") {
      if (this.onChat && sender !== undefined && sender !== this.myId) this.onChat(sender);
    } else if (cmd === "time.get") {
      this.timeWaiters.shift()?.();
    }
  }
}
