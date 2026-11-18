// CDN page, versions section: base / Offline labels per platform, Go live,
// Withdraw, Delete release (owner, ticked) and required packs, with roles,
// the stale-page check, audit rows, and the row editor keeping online rows.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeChecker } from "../../tools/lib/harness.ts";
import { openStore } from "../src/store.ts";
import { queryAudit } from "../src/audit.ts";
import { startStack } from "./lib/panel.ts";

const { check, finish } = makeChecker();
const s = await startStack(["boss@x.com"]);
const store = openStore(s.dbPath, ["boss@x.com"]);
store.upsertStaff("boss@x.com", { email: "adm@x.com", role: "admin", extras: [], linkedSwid: null });
store.upsertStaff("boss@x.com", { email: "mod@x.com", role: "moderator", extras: [], linkedSwid: null });
process.env.ICEBERG_DB_PATH = s.servers.api.dbPath;
process.env.CDN_RELEASES_DIR = s.releasesDir;
const { importBaseDir, importReleaseDir, setCdnConfig, getCdnConfig } = await import("../../web-api/src/services/cdnConfig.ts");

const CV = "83523013bb2d807ac74ac353d58d22876a6fee91";
const HASH = "0123456789abcdef0123456789abcdef";
const put = (dir: string, rel: string, body: string) => { const p = join(dir, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const L = "StandaloneLinux64";
const b = join(s.releasesDir, "..", "src-base");
put(b, `${L}/catalog_1.17.2.1.bin`, "C"); put(b, `${L}/catalog_1.17.2.1.hash`, HASH); put(b, `${L}/a.bundle`, "A");
put(b, `${L}/content_state.bin`, "S"); put(b, `${L}/packs.json`, JSON.stringify({ contentVersion: CV, packs: [{ label: "pack:homescreen", bytes: 5 }, { label: "pack:pirateparty", bytes: 7 }] }));
const u = join(s.releasesDir, "..", "src-upd");
put(u, `${L}/catalog_1.17.2.1.bin`, "C2"); put(u, `${L}/catalog_1.17.2.1.hash`, HASH); put(u, `${L}/b.bundle`, "B");

const text = async (r: Response) => ({ status: r.status, body: await r.text() });
const view = async (email = "adm@x.com") => (await s.get("/cdn", email)).text();
const rev = (page: string) => page.match(/name="rev" value="([^"]*)"/)?.[1] ?? "none";
const confirmFields = (page: string) => {
  const f: Record<string, string[]> = {};
  for (const m of page.matchAll(/<input type="hidden" name="([a-zA-Z]+)" value="([^"]*)">/g)) if (m[1] !== "_csrf") (f[m[1]!] ??= []).push(m[2]!);
  return f;
};

try {
  check(importBaseDir(b, "1.17.2.1").status === 200 && importReleaseDir(u, "upd-1").status === 200, "setup: base + ready release");
  setCdnConfig({ ...getCdnConfig(), entries: [...getCdnConfig().entries, { client: "1.17.0", platform: "android", contentVersion: CV }], setAt: "2026-11-17T00:00:00.000Z" });

  let page = await view();
  check(page.includes("1.17.2.1") && page.includes("Base content") && page.includes("Offline/embedded"), "version groups with Base content and Offline/embedded labels");
  check(page.includes('action="/cdn/golive"') && page.includes('value="upd-1"') && page.includes(">Go live<"), "a Go live button for the ready release");
  check(page.includes('name="packs" value="pack:homescreen"') && page.includes('name="packs" value="pack:pirateparty"') && page.includes("Save required packs"), "required-pack checkboxes from packs.json");
  check(!page.includes("Delete release"), "an admin sees no Delete release");

  check((await s.post("/cdn/golive", "mod@x.com", { id: "upd-1", rev: rev(page) })).status === 403, "a moderator can't go live");
  let r = await text(await s.post("/cdn/golive", "adm@x.com", { id: "upd-1", rev: "2000-01-01T00:00:00.000Z" }));
  check(r.status === 409 && r.body.includes("changed since you opened"), "a stale page is 409 with the stale copy");
  r = await text(await s.post("/cdn/golive", "adm@x.com", { id: "upd-1", rev: rev(page) }));
  check(r.status === 200 && r.body.includes("Release upd-1 (live since"), `Go live shows the release live (${r.status})`);
  check(queryAudit(store, { action: "cdn.publish", result: "ok", limit: 5 }).some((a: any) => a.target === "cdn_release:upd-1"), "Go live is audited");

  page = await view("boss@x.com");
  check(!page.includes("Delete release"), "an owner isn't offered Delete for a live release");
  check((await s.post("/cdn/releases/delete", "adm@x.com", { id: "upd-1", sure: "1" })).status === 403, "an admin can't delete");
  check((await s.post("/cdn/releases/delete", "boss@x.com", { id: "upd-1" })).status === 400, "delete without the box ticked is 400");
  r = await text(await s.post("/cdn/releases/delete", "boss@x.com", { id: "upd-1", sure: "1" }));
  check(r.status === 409, "deleting a live release is 409");

  r = await text(await s.post("/cdn/withdraw", "adm@x.com", { clientVersion: "1.17.2.1", rev: rev(await view()) }));
  check(r.status === 200 && !r.body.includes("Release upd-1 (live since") && r.body.includes("Base content"), "Withdraw puts the rows back on base");
  page = await view("boss@x.com");
  check(page.includes("Delete release") && page.includes('name="sure"'), "an owner sees Delete release, with a confirm box, once it's withdrawn");
  r = await text(await s.post("/cdn/releases/delete", "boss@x.com", { id: "upd-1", sure: "1" }));
  check(r.status === 200 && !r.body.includes('value="upd-1"'), "after withdraw the owner deletes it");
  check(queryAudit(store, { action: "cdn.edit", result: "ok", limit: 5 }).some((a: any) => a.target === "cdn_release:upd-1"), "the delete is audited");

  r = await text(await s.post("/cdn/required-packs", "adm@x.com", { clientVersion: "1.17.2.1", packs: ["pack:pirateparty"] }));
  check(r.status === 200 && /name="packs" value="pack:pirateparty" checked/.test(r.body) && !/value="pack:homescreen" checked/.test(r.body), "required packs saved and shown ticked");
  check(queryAudit(store, { action: "cdn.publish", result: "ok", limit: 10 }).some((a: any) => a.target === "cdn_version:1.17.2.1"), "required packs audited");
  check((await s.post("/cdn/required-packs", "mod@x.com", { clientVersion: "1.17.2.1", packs: [] })).status === 403, "a moderator can't set required packs");

  // A base nothing uses (its rows removed) can be deleted by the owner from the version group.
  const b2 = join(s.releasesDir, "..", "src-base2");
  put(b2, `${L}/catalog_1.18.0.1.bin`, "C"); put(b2, `${L}/catalog_1.18.0.1.hash`, HASH); put(b2, `${L}/a.bundle`, "A");
  put(b2, `${L}/content_state.bin`, "S"); put(b2, `${L}/packs.json`, JSON.stringify({ contentVersion: CV, packs: [] }));
  check(importBaseDir(b2, "1.18.0.1").status === 200, "setup: second base");
  page = await view("boss@x.com");
  check(!page.includes('value="client-1.18.0.1"'), "no Delete base while its rows exist");
  setCdnConfig({ ...getCdnConfig(), entries: getCdnConfig().entries.filter((e) => e.client !== "1.18.0.1") });
  page = await view("boss@x.com");
  check(page.includes('value="client-1.18.0.1"') && page.includes("Delete base content"), "an owner sees Delete base content once nothing uses it");
  check(!(await view()).includes("Delete base content"), "an admin doesn't");
  r = await text(await s.post("/cdn/releases/delete", "boss@x.com", { id: "client-1.18.0.1", sure: "1", rev: rev(page) }));
  check(r.status === 200 && !r.body.includes("<h3>1.18.0.1"), "the base is deleted and its version group is gone");

  // The row editor: its release dropdown never offers a base, and a save keeps online rows online.
  page = await view("boss@x.com");
  check(!/<option value="client-/.test(page), "the row editor never offers base content as a release");
  const editor = page.slice(page.indexOf('action="/cdn/save"'));
  const fields: Record<string, string | string[]> = { rev: rev(editor), client: [], platform: [], contentVersion: [], release: [] };
  for (const e of getCdnConfig().entries) { (fields.client as string[]).push(e.client); (fields.platform as string[]).push(e.platform); (fields.contentVersion as string[]).push(e.contentVersion); (fields.release as string[]).push(e.release ?? ""); }
  r = await text(await s.post("/cdn/save", "boss@x.com", fields));
  r = await text(await s.post("/cdn/save", "boss@x.com", confirmFields(r.body) as any));
  check(r.status === 200 && r.body.includes("Saved.") && getCdnConfig().entries.find((e) => e.client === "1.17.2.1")?.mode === "online", "a row editor save keeps the online flag");
} catch (e) {
  check(false, `threw: ${(e as Error).stack}`);
} finally {
  await s.stop();
  finish(s.logs());
}
