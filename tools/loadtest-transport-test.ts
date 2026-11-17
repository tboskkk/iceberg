// Transport tests for the realistic-player benchmark: the harness's own HTTPS
// client and WebSocket client must (1) send from the source address we pick,
// so nginx sees distinct players and per-IP limits behave as for real users,
// and (2) carry WebSocket frames intact however TCP splits them.
// Uses a throwaway self-signed cert and local servers; touches no real data.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { makeChecker } from "./lib/harness.ts";
import { HttpClient, setExtraCa as setHttpCa } from "./loadtest/lib/http.ts";
import { openWs, setExtraCa as setWsCa } from "./loadtest/lib/wsclient.ts";

const { check, finish } = makeChecker();

const dir = mkdtempSync(join(tmpdir(), "lt-tls-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=lt.test",
  "-addext", "subjectAltName=DNS:lt.test", "-days", "1", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
const key = readFileSync(join(dir, "k.pem")), cert = readFileSync(join(dir, "c.pem"));
setHttpCa(cert.toString()); setWsCa(cert.toString());

const listen = (srv: net.Server): Promise<number> => new Promise((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as net.AddressInfo).port)));

// ---- HTTPS: source address + keep-alive ----
{
  const sockets = new Set<net.Socket>();
  const srv = https.createServer({ key, cert }, (req, res) => {
    sockets.add(req.socket);
    res.setHeader("content-type", "text/plain");
    res.end(`${req.socket.remoteAddress}|${req.headers.host}`);
  });
  const port = await listen(srv);
  const http = new HttpClient(`https://127.0.0.1:${port}`, { localAddress: "127.0.0.77", servername: "lt.test", host: "lt.test" });
  const seen: string[] = [];
  for (let i = 0; i < 5; i++) seen.push((await http.request("GET", "/x")).text);
  const r = await http.request("GET", "/x");
  check(r.status === 200, `http: status 200 (${r.status})`);
  check(seen.every((s) => s.replace(/^::ffff:/, "").startsWith("127.0.0.77|")), `http: server sees remoteAddress 127.0.0.77 (${seen[0]})`);
  check(seen.every((s) => s.endsWith("|lt.test")), "http: Host header is the public host");
  check(sockets.size === 1, `http: keep-alive reuses one socket (${sockets.size})`);
  check(Number.isFinite(r.ms) && r.ms >= 0, "http: reports latency");
  http.close(); srv.close();
}

// ---- a minimal WebSocket echo server (TLS or plain) that writes 1 byte per write ----
function wsEchoServer(secure: boolean, seen: string[]): net.Server {
  const onConn = (sock: net.Socket) => {
    seen.push((sock.remoteAddress ?? "").replace(/^::ffff:/, ""));
    let buf = Buffer.alloc(0), upgraded = false;
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const k = /sec-websocket-key:\s*(\S+)/i.exec(buf.subarray(0, end).toString())![1]!;
        const accept = crypto.createHash("sha1").update(k + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        buf = buf.subarray(end + 4); upgraded = true;
      }
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1]! & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
        buf = buf.subarray(off + 4 + len);
        const hdr = len < 126 ? Buffer.from([0x82, len])
          : len < 65536 ? Buffer.from([0x82, 126, len >> 8, len & 255])
          : (() => { const h = Buffer.alloc(10); h[0] = 0x82; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
        const out = Buffer.concat([hdr, payload]);
        for (let i = 0; i < out.length; i++) sock.write(out.subarray(i, i + 1));
      }
    });
    sock.on("error", () => {});
  };
  return secure ? tls.createServer({ key, cert }, onConn) : net.createServer(onConn);
}

async function echoRoundTrip(url: string, opts: Parameters<typeof openWs>[1], sizes: number[]): Promise<boolean[]> {
  let got = Buffer.alloc(0);
  const ws = await openWs(url, opts, (b) => { got = Buffer.concat([got, b]); }, () => {});
  const results: boolean[] = [];
  for (const n of sizes) {
    got = Buffer.alloc(0);
    const payload = crypto.randomBytes(n);
    ws.send(payload);
    const deadline = Date.now() + 15_000;
    while (got.length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    results.push(got.equals(payload));
  }
  ws.close();
  return results;
}

// ---- WSS: source address + framing ----
{
  const seen: string[] = [];
  const srv = wsEchoServer(true, seen);
  const port = await listen(srv);
  const ok = await echoRoundTrip(`wss://127.0.0.1:${port}/BlueBox/websocket`, { localAddress: "127.0.0.78", servername: "lt.test" }, [10, 300, 70_000]);
  check(seen[0] === "127.0.0.78", `wss: server sees remoteAddress 127.0.0.78 (${seen[0]})`);
  check(ok.every(Boolean), `wss: 10 B / 300 B / 70000 B echo byte-identical through 1-byte writes (${ok.join(",")})`);
  let rejected = false;
  try { const ws = await openWs(`wss://127.0.0.1:${port}/`, { servername: "other.test" }, () => {}, () => {}); ws.close(); }
  catch { rejected = true; }
  check(rejected, "wss: wrong servername is rejected");
  srv.close();
}

// ---- plain WS ----
{
  const seen: string[] = [];
  const srv = wsEchoServer(false, seen);
  const port = await listen(srv);
  const ok = await echoRoundTrip(`ws://127.0.0.1:${port}/BlueBox/websocket`, { localAddress: "127.0.0.79" }, [10, 300]);
  check(ok.every(Boolean) && seen[0] === "127.0.0.79", `ws (plain) round trip from 127.0.0.79 (${seen[0]}, ${ok.join(",")})`);
  srv.close();
}

finish();
