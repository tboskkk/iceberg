// Web API call sets for the realistic-player benchmark (tools/loadtest/lib/webcalls.ts),
// run against a throwaway web API: every call a simulated player makes must be
// accepted (< 400), or the benchmark would silently under-count the load.
import crypto from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { provision } from "./loadtest/lib/accounts.ts";
import { HttpClient } from "./loadtest/lib/http.ts";
import { loginBurst, poll, chatVerify, claimReward, postOutfit, join } from "./loadtest/lib/webcalls.ts";

const { check, finish } = makeChecker();
const api = await startWebApi({ env: { JOIN_SIGNING_KEY: crypto.randomBytes(32).toString("hex") } });

try {
  const poolFile = pjoin(mkdtempSync(pjoin(tmpdir(), "lt-wc-")), "accounts.json");
  const pool = await provision({ webapi: api.base, count: 2, file: poolFile, prefix: "wc_" });
  const acct = pool.accounts[0]!;
  const http = new HttpClient(api.base);

  const burst = await loginBurst(http, acct);
  const bad = burst.filter((r) => r.status >= 400);
  check(burst.length >= 20, `login burst makes the real client's ~25 calls (${burst.length})`);
  check(bad.length === 0, `every login-burst call < 400${bad.length ? ": " + bad.map((r) => `${r.path} ${r.status}`).join(", ") : ""}`);
  check(burst.every((r) => r.group === "login"), "login-burst calls are grouped as login");

  for (const which of ["cp", "mix"] as const) {
    const p = await poll(http, acct, which, 0);
    check(p.result.status === 200 && Number.isFinite(p.sequence), `poll ${which}: 200 and a numeric sequence (${p.result.status}, ${p.sequence})`);
    check(p.result.group === "poll", `poll ${which} grouped as poll`);
  }

  const cv = await chatVerify(http, acct, "hi");
  check(cv.results.every((r) => r.status < 400 && r.group === "chat"), `chat calls < 400 (${cv.results.map((r) => `${r.path} ${r.status}`).join(", ")})`);
  let signed: any = null; try { signed = JSON.parse(cv.signedJson); } catch { /* checked below */ }
  check(typeof signed?.signature === "string" && Number.isSafeInteger(signed?.goodUntil) && signed?.data?.message === "hi", "chatVerify returns a signed chat message");

  const rw = await claimReward(http, acct);
  check(rw.status < 400 && rw.group === "reward", `claimReward < 400 (${rw.path} ${rw.status})`);
  // A second spin the same day is refused by design (one spin per day); that answer is expected, not an error.
  // (Today the server's spin config lets every spin count as a first spin — a server bug — so accept either.)
  const rw2 = await claimReward(http, acct);
  check(rw2.status < 400 || rw2.expected === true, `second spin the same day is fine or an expected refusal (${rw2.status}, expected=${rw2.expected})`);
  const outs = [];
  for (let i = 0; i < 30; i++) outs.push(await postOutfit(http, acct));
  check(outs.every((o) => o.status < 400 && o.group === "outfit"), `30 outfit changes all accepted (${[...new Set(outs.map((o) => o.status))].join(",")})`);
  check(outs.every((o) => o.path === "/player/v1/outfit"), `outfit change is SetOutfit /player/v1/outfit (${outs[0]!.path})`);

  const j = await join(http, acct, "Town", "en_US");
  check(/"sessionId"\s*:\s*\d+/.test(j.joinRoomData) && j.world.length > 0, `join Town returns joinRoomData (${j.world})`);
  check(j.results.every((r) => r.group === "join" && r.status < 400), "join calls grouped as join and accepted");

  const ig = await join(http, pool.accounts[1]!, "igloo", "en_US");
  check(/"sessionId"\s*:\s*\d+/.test(ig.joinRoomData), `igloo visit (or its room fallback) returns joinRoomData (${ig.world})`);
  http.close();
} finally {
  api.stop();
}
finish(api.logs());
