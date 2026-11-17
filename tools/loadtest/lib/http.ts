// A per-player HTTP(S) client that sends from a chosen source address (so a
// proxy in front of the box sees distinct players), keeps its connection alive
// like the real client, and talks to the box by loopback IP while presenting
// the public host name for TLS and the Host header.
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { performance } from "node:perf_hooks";

let extraCa: string | null = null;
/** Tests only: also trust this PEM (a throwaway self-signed cert). */
export function setExtraCa(pem: string | null): void { extraCa = pem; }
export function trustOpts(): { ca?: string[] } {
  return extraCa ? { ca: [...tls.rootCertificates, extraCa] } : {};
}

export interface HttpResult { status: number; text: string; ms: number; headers: http.IncomingHttpHeaders }

export class HttpClient {
  private url: URL;
  private agent: http.Agent;
  private secure: boolean;

  constructor(base: string, private opts: { localAddress?: string; servername?: string; host?: string } = {}) {
    this.url = new URL(base);
    this.secure = this.url.protocol === "https:";
    const common = { keepAlive: true, maxSockets: 1, localAddress: opts.localAddress };
    this.agent = this.secure
      ? new https.Agent({ ...common, servername: opts.servername, ...trustOpts() })
      : new http.Agent(common);
  }

  request(method: string, path: string, o: { headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}): Promise<HttpResult> {
    const t0 = performance.now();
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (this.opts.host) headers.Host = this.opts.host;
    if (o.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(o.body));
    const mod = this.secure ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request({
        protocol: this.url.protocol, hostname: this.url.hostname, port: this.url.port || (this.secure ? 443 : 80),
        method, path, headers, agent: this.agent, localAddress: this.opts.localAddress,
        ...(this.secure ? { servername: this.opts.servername, ...trustOpts() } : {}),
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), ms: performance.now() - t0, headers: res.headers }));
        res.on("error", reject);
      });
      req.setTimeout(o.timeoutMs ?? 15_000, () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      if (o.body !== undefined) req.write(o.body);
      req.end();
    });
  }

  close(): void { this.agent.destroy(); }
}
