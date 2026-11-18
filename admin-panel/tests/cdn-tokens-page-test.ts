// CDN page, upload tokens (owner only): create shows the token once, it
// never appears again (page, audit), revoke, and the recent-uploads list.
import { makeChecker } from "../../tools/lib/harness.ts";
import { openStore } from "../src/store.ts";
import { queryAudit } from "../src/audit.ts";
import { startStack } from "./lib/panel.ts";

const { check, finish } = makeChecker();
const s = await startStack(["boss@x.com"]);
const store = openStore(s.dbPath, ["boss@x.com"]);
store.upsertStaff("boss@x.com", { email: "adm@x.com", role: "admin", extras: [], linkedSwid: null });

const text = async (r: Response) => ({ status: r.status, body: await r.text(), cache: r.headers.get("cache-control") ?? "" });

try {
  let page = await (await s.get("/cdn", "boss@x.com")).text();
  check(page.includes("Upload tokens") && page.includes('action="/cdn/tokens/create"'), "an owner sees the token section");
  page = await (await s.get("/cdn", "adm@x.com")).text();
  check(!page.includes("Upload tokens") && !page.includes("/cdn/tokens/create"), "an admin doesn't");
  check((await s.post("/cdn/tokens/create", "adm@x.com", { label: "x" })).status === 403 && (await s.post("/cdn/tokens/revoke", "adm@x.com", { id: "1" })).status === 403, "an admin gets 403 on both actions");

  let r = await text(await s.post("/cdn/tokens/create", "boss@x.com", { label: "tyler-laptop" }));
  const token = r.body.match(/icb_[0-9a-f]{64}/)?.[0] ?? "";
  check(r.status === 200 && token !== "" && r.body.includes("Copy this token now. It won't be shown again.") && r.cache.includes("no-store"), "create shows the token once, not cached");
  check((await s.post("/cdn/tokens/create", "boss@x.com", { label: "" })).status === 400, "a bad label is 400");

  // Use it once against the public upload API, so the recent-uploads list has a row.
  const used = await fetch(`${s.servers.api.base}/cdn-upload/bases`, { headers: { Authorization: `Bearer ${token}` } });
  check(used.status === 200, "the token works on the upload API");

  page = await (await s.get("/cdn", "boss@x.com")).text();
  check(!page.includes(token) && !page.includes(token.slice(4)), "the page never shows the token again");
  check(page.includes("tyler-laptop") && page.includes("bases"), "the token and its use are listed");
  const audits = queryAudit(store, { action: "cdn.edit", limit: 20 });
  check(audits.some((a: any) => /^cdn_token:\d+$/.test(a.target) && a.result === "ok") && !JSON.stringify(audits).includes(token.slice(4)), "create is audited without the token");

  const id = page.match(/name="id" value="(\d+)"/)?.[1] ?? "";
  r = await text(await s.post("/cdn/tokens/revoke", "boss@x.com", { id }));
  check(r.status === 200 && r.body.includes("revoked"), "revoke");
  check((await fetch(`${s.servers.api.base}/cdn-upload/bases`, { headers: { Authorization: `Bearer ${token}` } })).status === 401, "a revoked token stops working");
  check(queryAudit(store, { action: "cdn.edit", limit: 20 }).some((a: any) => a.target === `cdn_token:${id}` && (a.params as any)?.revoke === true), "revoke is audited");
} catch (e) {
  check(false, `threw: ${(e as Error).stack}`);
} finally {
  await s.stop();
  finish(s.logs());
}
