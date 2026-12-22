// tools/cdn-upload.ts against the real CDN server: token auth, begin,
// chunked resume (a half-sent file is picked up from the server's offset),
// commit importing the release, and revoked/bad tokens refused.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { makeChecker, startCdnServer } from "./lib/harness.ts";

const { check, finish } = makeChecker();
const REPO = resolve(import.meta.dir, "..");
const root = mkdtempSync(join(tmpdir(), "cdn-upload-client-"));
const releasesDir = join(root, "releases");
mkdirSync(releasesDir, { recursive: true });

// Server first (its start cleans the fixed src/cdn.db), then the token is
// created in that same database file from this process.
const api = await startCdnServer({ env: { CDN_RELEASES_DIR: releasesDir } });
const { createToken } = await import("../cdn-server/src/services/cdnTokens.ts");
const { db } = await import("../cdn-server/src/services/cdnDb.ts");
const { token } = createToken("upload-test", "tester@x.com");
const auth = { Authorization: `Bearer ${token}` };

// A release folder: one platform, catalog for 1.17.2.1 plus a bundle.
const folder = join(root, "upd");
const put = (rel: string, body: string) => { const p = join(folder, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const L = "StandaloneLinux64";
put(`${L}/catalog_1.17.2.1.bin`, "CATALOG");
put(`${L}/catalog_1.17.2.1.hash`, "0123456789abcdef0123456789abcdef");
put(`${L}/a.bundle`, "A".repeat(100));

const runClient = async (tok: string) => {
  const proc = Bun.spawn(["bun", "run", `${REPO}/tools/cdn-upload.ts`, api.base, "release", "1.17.2.1", "up-1", folder], {
    env: { ...process.env, ICEBERG_UPLOAD_TOKEN: tok }, stdout: "pipe", stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { code: await proc.exited, out, err };
};

try {
  check((await fetch(`${api.base}/cdn-upload/bases`)).status === 401, "no token → 401");
  check((await fetch(`${api.base}/cdn-upload/bases`, { headers: { Authorization: "Bearer icb_" + "0".repeat(64) } })).status === 401, "unknown token → 401");

  // Begin a session by hand and send half of a.bundle, then let the client resume it.
  const sha = async (p: string) => { const h = new Bun.CryptoHasher("sha256"); h.update(readFileSync(p)); return h.digest("hex"); };
  const files = ["catalog_1.17.2.1.bin", "catalog_1.17.2.1.hash", "a.bundle"].map((n) => ({
    path: `${L}/${n}`, size: Buffer.byteLength(readFileSync(join(folder, L, n))), sha256: "",
  }));
  for (const f of files) f.sha256 = await sha(join(folder, ...f.path.split("/")));
  const begin = await (await fetch(`${api.base}/cdn-upload/begin`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ kind: "release", clientVersion: "1.17.2.1", id: "up-1", files }) })).json();
  check(typeof begin.session === "string", `begin → session (${JSON.stringify(begin).slice(0, 80)})`);
  const half = readFileSync(join(folder, L, "a.bundle")).subarray(0, 40);
  const chunk = await fetch(`${api.base}/cdn-upload/${begin.session}/${L}/a.bundle`, {
    method: "PUT", body: half,
    headers: { ...auth, "Content-Type": "application/octet-stream", "Content-Range": `bytes 0-39/100` },
  });
  check(chunk.status === 200, "a partial chunk is accepted");
  writeFileSync(join(folder, ".iceberg-upload-session"), begin.session);

  const r = await runClient(token);
  check(r.code === 0 && r.out.includes('"id":"up-1"'), `the client resumes and commits (${r.code} ${r.err.slice(0, 200)})`);
  check(!existsSync(join(folder, ".iceberg-upload-session")), "session file removed after commit");
  check(existsSync(join(releasesDir, "up-1", "release.json")), "the release was imported");
  const served = await fetch(`${api.base}/cdn.disney.io/up-1/${L}/a.bundle`);
  check(served.status === 200 && (await served.text()) === "A".repeat(100), "the uploaded bundle is served");
  check((await (await fetch(`${api.base}/cdn-upload/releases`, { headers: auth })).json()).releases?.[0]?.id === "up-1", "the token can list releases");

  const bad = await runClient("icb_" + "f".repeat(64));
  check(bad.code !== 0, "a bad token fails the client");
  check(!api.logs().includes(token), "the token never reaches the server log");
} catch (e) {
  check(false, `threw: ${(e as Error).stack}`);
} finally {
  await api.stop();
  try { db.close(); } catch { /* already closed */ }
  await Bun.sleep(50); // let the server process release its handle on the db
  try { rmSync(root, { recursive: true, force: true }); } catch { /* windows locks; tmp cleanup is best-effort here */ }
}
finish();
