// A small RFC 6455 WebSocket client over node:net / node:tls. Bun's built-in
// WebSocket can't pick a source address; this one can, so each simulated player
// reaches nginx from its own 127/8 address like a distinct real player.
// Binary frames only (what SFS uses); handles ping/pong, close, and frames
// split or coalesced across reads.
import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { setExtraCa as setHttpExtraCa, trustOpts } from "./http.ts";

/** Tests only: also trust this PEM. Shared with http.ts. */
export function setExtraCa(pem: string | null): void { setHttpExtraCa(pem); }

export interface WsConn { send(b: Buffer): void; close(): void; closed: boolean }

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (len < 126) head[1] = 0x80 | len;
  else if (len < 65536) { head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
  else { head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
  const mask = crypto.randomBytes(4);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) body[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([head, mask, body]);
}

export function openWs(
  url: string,
  opts: { localAddress?: string; servername?: string; headers?: Record<string, string>; timeoutMs?: number },
  onMessage: (b: Buffer) => void,
  onClose: () => void,
): Promise<WsConn> {
  const u = new URL(url);
  const secure = u.protocol === "wss:";
  const port = Number(u.port || (secure ? 443 : 80));
  const key = crypto.randomBytes(16).toString("base64");
  const expectAccept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  const hostHeader = opts.servername ?? u.host;

  return new Promise((resolve, reject) => {
    const sock: net.Socket = secure
      ? tls.connect({ host: u.hostname, port, localAddress: opts.localAddress, servername: opts.servername ?? u.hostname, ...trustOpts() })
      : net.connect({ host: u.hostname, port, localAddress: opts.localAddress });
    let settled = false, upgraded = false, buf = Buffer.alloc(0);
    const conn: WsConn = {
      closed: false,
      send: (b) => { if (!conn.closed) sock.write(frame(0x2, b)); },
      close: () => { if (!conn.closed) { try { sock.write(frame(0x8, Buffer.alloc(0))); } catch { /* gone */ } } conn.closed = true; sock.destroy(); },
    };
    const fail = (e: Error) => { conn.closed = true; if (!settled) { settled = true; reject(e); } };
    const timer = setTimeout(() => { fail(new Error("ws connect timeout")); sock.destroy(); }, opts.timeoutMs ?? 10_000);

    sock.once(secure ? "secureConnect" : "connect", () => {
      const extra = Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      sock.write(`GET ${u.pathname || "/"}${u.search} HTTP/1.1\r\nHost: ${hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
    });
    sock.on("data", (d: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buf.subarray(0, end).toString();
        const accept = /sec-websocket-accept:\s*(\S+)/i.exec(head)?.[1];
        if (!/^HTTP\/1\.1 101/.test(head) || accept !== expectAccept) { fail(new Error(`ws upgrade refused: ${head.split("\r\n")[0]}`)); sock.destroy(); return; }
        upgraded = true; settled = true; clearTimeout(timer); resolve(conn);
        buf = buf.subarray(end + 4);
      }
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0]! & 0x0f, masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const maskOff = off; if (masked) off += 4;
        if (buf.length < off + len) return;
        let payload = buf.subarray(off, off + len);
        if (masked) { payload = Buffer.from(payload); for (let i = 0; i < len; i++) payload[i]! ^= buf[maskOff + (i & 3)]!; }
        buf = buf.subarray(off + len);
        if (op === 0x2 || op === 0x1 || op === 0x0) onMessage(Buffer.from(payload));
        else if (op === 0x9) sock.write(frame(0xa, Buffer.from(payload)));
        else if (op === 0x8) { conn.close(); return; }
      }
    });
    sock.on("close", () => { clearTimeout(timer); const was = conn.closed; conn.closed = true; if (!settled) fail(new Error("ws closed before upgrade")); else if (!was || upgraded) onClose(); });
    sock.on("error", (e) => fail(e));
  });
}
