// web-api admin listener, CDN pipeline: the version overview, Go live,
// Withdraw, Delete, required packs and upload tokens, with their roles and
// the stale-page check.
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { startWebApi, makeChecker } from "../../tools/lib/harness.ts";
import { signHeaders, type Actor } from "../shared/signing.ts";

const { check, finish } = makeChecker();
const REPO = resolve(import.meta.dir, "../..");
const SECRET = "f".repeat(64);
const PORT = 19391 + (process.pid % 300);
const root = mkdtempSync(join(tmpdir(), "cdn-pipeline-"));
const releasesDir = join(root, "releases");
mkdirSync(releasesDir);
const env = {
  ALLOW_SWID_AUTH: "1", BUN_OPTIONS: `--preload=${REPO}/web-api/src/admin/index.ts`, ADMIN_PANEL_SECRET: SECRET,
  WEBAPI_ADMIN_PORT: String(PORT), CDN_RELEASES_DIR: releasesDir, CDN_STAGING_DIR: join(root, "staging"),
};
const owner: Actor = { email: "owner@x.com", role: "owner", extras: [] };
const adm: Actor = { email: "adm@x.com", role: "admin", extras: [] };
const mod: Actor = { email: "mod@x.com", role: "moderator", extras: [] };

const api = await startWebApi({ env });
process.env.ICEBERG_DB_PATH = api.dbPath;
process.env.CDN_RELEASES_DIR = releasesDir;
const { importBaseDir, importReleaseDir } = await import("../../web-api/src/services/cdnConfig.ts");

const call = async (method: "GET" | "POST", path: string, body: unknown, actor: Actor, action: string) => {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const headers = { "Content-Type": "application/json", ...signHeaders(SECRET, method, path, raw, actor, action) };
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers, body: method === "POST" ? raw : undefined });
      let json: any = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json };
    } catch { await Bun.sleep(100); }
  }
  throw new Error("admin listener never came up");
};
const overview = async (actor = adm) => (await call("GET", "/cdn/overview", undefined, actor, "cdn.view")).json;
const rev = async () => (await overview()).config.setAt ?? null;

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const L = "StandaloneLinux64", W = "StandaloneWindows64";
const b = join(root, "base");
for (const P of [L, W]) {
  put(b, `${P}/catalog_1.17.2.1.bin`, "C"); put(b, `${P}/catalog_1.17.2.1.hash`, HASH); put(b, `${P}/a.bundle`, "A");
  put(b, `${P}/content_state.bin`, "S"); put(b, `${P}/packs.json`, JSON.stringify({ contentVersion: CV, packs: [{ label: "pack:homescreen", bytes: 5 }] }));
}
const u = join(root, "upd");
put(u, `${L}/catalog_1.17.2.1.bin`, "C2"); put(u, `${L}/catalog_1.17.2.1.hash`, HASH); put(u, `${L}/b.bundle`, "B");
const o = join(root, "orphan");
put(o, `Android/catalog_1.19.0.bin`, "C3"); put(o, `Android/catalog_1.19.0.hash`, HASH); put(o, `Android/x.bundle`, "X");

try {
  check(importBaseDir(b, "1.17.2.1").status === 200 && importReleaseDir(u, "upd-1").status === 200 && importReleaseDir(o, "orphan-1").status === 200, "setup: base for linux+windows, release upd-1 (linux), release for a version with no rows");

  let ov = await overview();
  check((await call("GET", "/cdn/overview", undefined, mod, "cdn.view")).status === 403, "a moderator can't view the overview");
  const v = ov.versions.find((x: any) => x.clientVersion === "1.17.2.1");
  check(!!v && v.online === true && v.platforms.length === 2 && v.platforms.every((p: any) => p.row && p.base && !p.release), `online version, both platforms with row + base (${JSON.stringify(v?.platforms)})`);
  check(v?.releases.length === 1 && v.releases[0].id === "upd-1" && v.releases[0].live === false && v.releases[0].platforms.join() === "standalonelinux64", "upd-1 listed as ready");
  check(v?.packs[0]?.label === "pack:homescreen" && v.required.length === 0, "packs from the base, none required");
  check(ov.versions.some((x: any) => x.clientVersion === "1.19.0" && x.online === false && x.releases[0]?.id === "orphan-1"), "a release with no rows still shows under its version");
  check(ov.versions.findIndex((x: any) => x.clientVersion === "1.19.0") < ov.versions.findIndex((x: any) => x.clientVersion === "1.17.2.1"), "newest version first");

  // Go live.
  check((await call("POST", "/cdn/golive", { id: "upd-1", expectSetAt: await rev() }, mod, "cdn.publish")).status === 403, "a moderator can't go live");
  check((await call("POST", "/cdn/golive", { id: "upd-1", expectSetAt: "2000-01-01T00:00:00.000Z" }, adm, "cdn.publish")).status === 409, "a stale page is 409");
  check((await call("POST", "/cdn/golive", { id: "client-1.17.2.1", expectSetAt: await rev() }, adm, "cdn.publish")).status === 400, "a base can't go live");
  check((await call("POST", "/cdn/golive", { id: "orphan-1", expectSetAt: await rev() }, adm, "cdn.publish")).status === 400, "a release with no rows for its version is 400");
  check((await call("POST", "/cdn/golive", { id: "nope", expectSetAt: await rev() }, adm, "cdn.publish")).status === 400, "an unknown release is 400");
  let r = await call("POST", "/cdn/golive", { id: "upd-1", expectSetAt: await rev() }, adm, "cdn.publish");
  check(r.status === 200, `an admin goes live (${r.status} ${JSON.stringify(r.json).slice(0, 80)})`);
  ov = await overview();
  const v2 = ov.versions.find((x: any) => x.clientVersion === "1.17.2.1");
  const lin = v2.platforms.find((p: any) => p.platform === "standalonelinux64"), win = v2.platforms.find((p: any) => p.platform === "standalonewindows64");
  check(lin.release === "upd-1" && typeof lin.liveSince === "string" && !win.release, "only the covered platform's row names it, with liveSince");
  check(v2.releases[0].live === true && ov.config.setBy === "adm@x.com", "release shows live; setBy is the admin");
  check(ov.config.entries.every((e: any) => e.client !== "1.17.2.1" || e.mode === "online"), "rows stay online");

  // Delete while live, Withdraw, Delete.
  check((await call("POST", "/cdn/releases/delete", { id: "upd-1" }, adm, "cdn.edit")).status === 403, "an admin can't delete");
  check((await call("POST", "/cdn/releases/delete", { id: "upd-1" }, owner, "cdn.edit")).status === 409, "a live release can't be deleted");
  check((await call("POST", "/cdn/withdraw", { clientVersion: "1.17.2.1", expectSetAt: "x" }, adm, "cdn.publish")).status === 409, "a stale withdraw is 409");
  r = await call("POST", "/cdn/withdraw", { clientVersion: "1.17.2.1", expectSetAt: await rev() }, adm, "cdn.publish");
  ov = await overview();
  const v3 = ov.versions.find((x: any) => x.clientVersion === "1.17.2.1");
  check(r.status === 200 && v3.platforms.every((p: any) => !p.release && !p.liveSince) && v3.releases[0].live === false && ov.config.entries.every((e: any) => e.client !== "1.17.2.1" || e.mode === "online"), "withdraw: rows back to base, still online");
  check((await call("POST", "/cdn/withdraw", { clientVersion: "1.17.2.1", expectSetAt: await rev() }, adm, "cdn.publish")).status === 400, "withdrawing with nothing live is 400");
  check((await call("POST", "/cdn/releases/delete", { id: "client-1.17.2.1" }, owner, "cdn.edit")).status === 409, "a base with online rows can't be deleted");
  r = await call("POST", "/cdn/releases/delete", { id: "upd-1" }, owner, "cdn.edit");
  check(r.status === 200 && !existsSync(join(releasesDir, "upd-1")) && !(await overview()).versions.find((x: any) => x.clientVersion === "1.17.2.1").releases.length, "an unused release is deleted");
  check((await call("POST", "/cdn/releases/delete", { id: "upd-1" }, owner, "cdn.edit")).status === 404, "deleting it again is 404");
  check((await call("POST", "/cdn/releases/delete", { id: "../x" }, owner, "cdn.edit")).status === 400, "a bad id is 400");

  // Required packs.
  check((await call("POST", "/cdn/required-packs", { clientVersion: "1.17.2.1", packs: ["pack:homescreen"] }, mod, "cdn.publish")).status === 403, "a moderator can't set required packs");
  r = await call("POST", "/cdn/required-packs", { clientVersion: "1.17.2.1", packs: ["pack:homescreen"] }, adm, "cdn.publish");
  check(r.status === 200 && (await overview()).versions.find((x: any) => x.clientVersion === "1.17.2.1").required.join() === "pack:homescreen", "an admin sets required packs");
  check((await call("POST", "/cdn/required-packs", { clientVersion: "1.17.2.1", packs: ["pack:nope"] }, adm, "cdn.publish")).status === 400, "an unknown pack is 400");

  // A release imported before its version had a base has no fall-through: it must not go live on online rows.
  const e = join(root, "early");
  put(e, `${L}/catalog_1.20.0.1.bin`, "C"); put(e, `${L}/catalog_1.20.0.1.hash`, HASH); put(e, `${L}/only-changed.bundle`, "X");
  const eb = join(root, "early-base");
  put(eb, `${L}/catalog_1.20.0.1.bin`, "C"); put(eb, `${L}/catalog_1.20.0.1.hash`, HASH); put(eb, `${L}/a.bundle`, "A");
  put(eb, `${L}/content_state.bin`, "S"); put(eb, `${L}/packs.json`, JSON.stringify({ contentVersion: CV, packs: [] }));
  check(importReleaseDir(e, "early-1").status === 200 && importBaseDir(eb, "1.20.0.1").status === 200, "setup: release first, then its version's base");
  r = await call("POST", "/cdn/golive", { id: "early-1", expectSetAt: await rev() }, adm, "cdn.publish");
  check(r.status === 400 && /base/.test(r.json?.error ?? ""), `a release without its base can't go live on online rows (${r.status} ${r.json?.error})`);

  // Tokens.
  for (const [m, p, body] of [["GET", "/cdn/tokens", undefined], ["POST", "/cdn/tokens/create", { label: "x" }], ["POST", "/cdn/tokens/revoke", { id: 1 }]] as const) {
    check((await call(m, p, body, adm, "cdn.edit")).status === 403, `an admin can't ${m} ${p}`);
  }
  r = await call("POST", "/cdn/tokens/create", { label: "laptop" }, owner, "cdn.edit");
  const token = r.json?.token;
  check(r.status === 200 && /^icb_[0-9a-f]{64}$/.test(token) && Number.isInteger(r.json?.id), "an owner creates a token, shown in the answer");
  check((await call("POST", "/cdn/tokens/create", { label: "" }, owner, "cdn.edit")).status === 400, "a bad label is 400");
  r = await call("GET", "/cdn/tokens", undefined, owner, "cdn.edit");
  check(r.status === 200 && r.json.tokens[0]?.label === "laptop" && !JSON.stringify(r.json).includes(token) && Array.isArray(r.json.uploads), "the list never contains the token; uploads listed");
  const id = r.json.tokens[0].id;
  check((await call("POST", "/cdn/tokens/revoke", { id }, owner, "cdn.edit")).status === 200, "revoke");
  r = await call("GET", "/cdn/tokens", undefined, owner, "cdn.edit");
  check(typeof r.json.tokens[0].revokedAt === "string" && (await call("POST", "/cdn/tokens/revoke", { id }, owner, "cdn.edit")).status === 404, "revokedAt set; revoking again is 404");
  check(!api.logs().includes(token), "the token isn't in the web API's output");
} catch (e) {
  check(false, `threw: ${(e as Error).stack}`);
} finally {
  await api.stop();
  finish(api.logs());
}
