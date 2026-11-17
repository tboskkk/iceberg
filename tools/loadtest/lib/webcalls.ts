// The web API calls a simulated player makes, grouped for reporting. The
// login burst is the real client's call set, taken from the box's nginx log
// (path frequency per session); bodies are the minimum each route accepts.
// Mix calls send plain JSON (the server also accepts AES "application/mix",
// which the real SDK uses; that cost is not simulated).
import { HttpClient } from "./http.ts";
import crypto from "node:crypto";
import type { Account } from "./loadclient.ts";

export type Group = "login" | "poll" | "chat" | "reward" | "outfit" | "join";
/** expected: a refusal the real client handles as normal (room full, already spun today); not an error. */
export interface CallResult { group: Group; path: string; status: number; ms: number; expected?: boolean }

/** Igloo visits go to the bot's own igloo: igloos default to friends-only, and the owner always gets in. */
export const IGLOO_VISITS_SUPPORTED = true;

// The Mix SDK opens its session with an RSA public key the server encrypts a
// session key to; one key pair per harness process is enough for the cost.
let rsaPub: { modulus: string; exponent: string } | null = null;
function mixPublicKey(): { modulus: string; exponent: string } {
  if (!rsaPub) {
    const { publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" }) as { n: string; e: string };
    const b64 = (u: string) => Buffer.from(u, "base64url").toString("base64");
    rsaPub = { modulus: b64(jwk.n), exponent: b64(jwk.e) };
  }
  return rsaPub;
}

const SITE = "DI-CLUBPENGUINISLANDWIN.GC.SERVER-PROD";
const basic = (token: string) => "Basic " + btoa(`${token}:x`);

function headers(acct: Account, mix = false): Record<string, string> {
  const h: Record<string, string> = { Authorization: basic(acct.accessToken), "Content-Type": "application/json" };
  if (mix) h["X-Mix-OneIdToken"] = acct.accessToken;
  return h;
}

async function call(http: HttpClient, group: Group, method: string, path: string, h: Record<string, string>, body?: unknown): Promise<CallResult & { text: string }> {
  try {
    const r = await http.request(method, path, { headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    return { group, path, status: r.status, ms: r.ms, text: r.text };
  } catch {
    return { group, path, status: 0, ms: 0, text: "" };
  }
}
const strip = ({ group, path, status, ms, expected }: CallResult): CallResult => (expected ? { group, path, status, ms, expected } : { group, path, status, ms });

/**
 * A fresh login as the real client does it: API key, password login (the
 * server's expensive hash), then the calls the client makes on the way into
 * the world. Updates acct.accessToken.
 */
export async function loginBurst(http: HttpClient, acct: Account): Promise<CallResult[]> {
  const out: CallResult[] = [];
  const add = (r: CallResult) => { out.push(strip(r)); return r; };

  const t0 = performance.now();
  let keyStatus = 200, apiKey = "";
  try { apiKey = await issueApiKeyVia(http); } catch { keyStatus = 0; }
  add({ group: "login", path: `/jgc/v5/client/${SITE}/api-key`, status: keyStatus, ms: performance.now() - t0 });
  const login = await call(http, "login", "POST", `/jgc/v5/client/${SITE}/guest/login`,
    { Authorization: `APIKEY ${apiKey}`, "Content-Type": "application/json" }, { loginValue: acct.username, password: acct.password });
  add(login);
  try { const tok = JSON.parse(login.text)?.data?.token?.access_token; if (tok) acct.accessToken = tok; } catch { /* status already recorded */ }

  const h = headers(acct), m = headers(acct, true);
  const steps: [string, string, Record<string, string>, unknown?][] = [
    ["GET", `/jgc/v5/client/${SITE}/configuration/site`, h],
    ["GET", `/jgc/v5/client/${SITE}/guest/${encodeURIComponent(acct.swid)}`, { ...h, Authorization: `BEARER ${acct.accessToken}` }],
    ["PUT", "/mix/session/user", m, { UserId: acct.swid, PublicKeyModulus: mixPublicKey().modulus, PublicKeyExponent: mixPublicKey().exponent, ProtocolVersion: 3 }],
    ["POST", "/mix/state", m, { UserId: acct.swid }],
    ["PUT", "/mix/presence", m, { UserId: acct.swid, State: "online" }],
    ["POST", "/mix/officialAccount/all", m, { UserId: acct.swid }],
    ["POST", "/languagePreference", m, { UserId: acct.swid, LanguageCode: "en-US" }],
    ["POST", "/mix/chatThread/messages/recent", m, { UserId: acct.swid, LowerBoundSequenceNumbers: [], MaxMessagesPerChatThread: 20 }],
    ["GET", "/player/v1/", h],
    ["POST", "/player/v1/id", h, [acct.swid]],
    ["GET", `/player/v1/id/${encodeURIComponent(acct.swid)}`, h],
    ["POST", "/player/v1/id/online", h, [acct.swid]],
    ["GET", "/inventory/v1/equipment", h],
    ["GET", "/reward/v1/preregistration", h],
    ["POST", "/reward/v1/claimServerAdded", h, {}],
    ["GET", "/catalog/v1/clothing/themes/stats", h],
    ["GET", "/event/v1/cfc", h],
    ["POST", "/iap-pc/v1/session", h, {}],
    ["POST", "/breadcrumb/v1/breadcrumb", h, { breadcrumbs: [] }],
  ];
  for (const [method, path, hh, body] of steps) add(await call(http, "login", method, path, hh, body));
  return out;
}

// issueApiKey from loadclient uses fetch against a base URL; the burst must go
// through this player's HttpClient (its source address and TLS path).
async function issueApiKeyVia(http: HttpClient): Promise<string> {
  const r = await http.request("POST", "/jgc/v5/client/T/api-key", { headers: { "Content-Type": "application/json" }, body: "{}" });
  const key = r.headers["api-key"];
  if (typeof key !== "string" || !key) throw new Error(`api-key not issued (${r.status})`);
  return key;
}

/** One notification poll. `cp` and `mix` are the client's two pollers (same route, two mounts). */
export async function poll(http: HttpClient, acct: Account, which: "cp" | "mix", sinceSequence: number):
  Promise<{ result: CallResult; gotNotification: boolean; sequence: number }> {
  const path = which === "mix" ? "/mix/notifications/sinceSequence" : "/notifications/sinceSequence";
  const r = await call(http, "poll", "POST", path, headers(acct, true), { UserId: acct.swid, SequenceNumber: sinceSequence + 1, ExcludeNotificationSequenceNumbers: [] });
  let got = false, seq = sinceSequence;
  try {
    const body = JSON.parse(r.text);
    for (const v of Object.values(body ?? {})) {
      if (!Array.isArray(v)) continue;
      for (const n of v as any[]) { got = true; const s = Number(n?.SequenceNumber ?? n?.sequence); if (Number.isFinite(s) && s > seq) seq = s; }
    }
  } catch { /* status recorded */ }
  return { result: strip(r), gotNotification: got, sequence: seq };
}

/** The web half of one chat message: the text check, then the signed verify the game server requires. */
export async function chatVerify(http: HttpClient, acct: Account, text: string): Promise<{ results: CallResult[]; signedJson: string }> {
  const h = headers(acct);
  const reg = await call(http, "chat", "POST", "/registration/text", h, { Text: text, TextType: "chat" });
  const ver = await call(http, "chat", "POST", "/chat/v1/message/verify", h, { senderSessionId: 0, message: text, emotion: 0, moderated: false, questId: null, objective: null });
  return { results: [strip(reg), strip(ver)], signedJson: ver.status === 200 ? ver.text : "" };
}

/** The daily spin. A second spin the same day is refused (400 ALREADY_SPUN_TODAY) by design: expected. */
export async function claimReward(http: HttpClient, acct: Account): Promise<CallResult> {
  const r = await call(http, "reward", "POST", "/reward/v1/claimDailySpin", headers(acct), {});
  if (r.status === 400 && /ALREADY_SPUN_TODAY/.test(r.text)) r.expected = true;
  return strip(r);
}

/** An outfit change as the client makes it: SetOutfit with a pick of the player's own equipment ids. */
export async function postOutfit(http: HttpClient, acct: Account): Promise<CallResult> {
  const h = headers(acct);
  const cur = await call(http, "outfit", "GET", "/inventory/v1/equipment", h);
  let ids: number[] = [];
  try {
    const list = JSON.parse(cur.text);
    if (Array.isArray(list)) ids = list.map((e: any) => Number(e?.equipmentId)).filter((n) => Number.isFinite(n) && Math.random() < 0.5);
  } catch { /* wear nothing */ }
  return strip(await call(http, "outfit", "POST", "/player/v1/outfit", h, { parts: ids }));
}

/**
 * Join a room as the client does, following a room-full answer (409
 * {code:1000}) once to the first world GET /game/v1/rooms offers. room
 * "igloo" joins the bot's own igloo.
 */
export async function join(http: HttpClient, acct: Pick<Account, "accessToken" | "swid">, room: string, lang: string, world = "Iceberg", extraHeaders: Record<string, string> = {}):
  Promise<{ results: CallResult[]; joinRoomData: string; world: string }> {
  const h = { ...headers(acct as Account), ...extraHeaders }, results: CallResult[] = [];
  const done = (r: CallResult & { text: string }, w: string) => {
    if (r.status !== 200) throw new Error(`join ${w}/${room} -> ${r.status}`);
    if (!/"sessionId"\s*:\s*\d+/.test(r.text)) throw new Error(`join ${w}/${room}: no sessionId`);
    return { results, joinRoomData: r.text, world: w };
  };
  if (room === "igloo") {
    const r = await call(http, "join", "POST", `/game/v1/igloos/language/${lang}/players`, h, { name: "DefaultIgloo", instanceId: acct.swid });
    results.push(strip(r));
    return done(r, "igloo");
  }
  const post = (w: string) => call(http, "join", "POST", `/game/v1/worlds/${encodeURIComponent(w)}/language/${lang}/rooms/${encodeURIComponent(room)}/players`, h, {});
  let r = await post(world);
  if (r.status === 409) {
    let code: unknown; try { code = JSON.parse(r.text)?.code; } catch { /* not ours */ }
    if (code === 1000) r.expected = true; // room full: followed to the next world below
  }
  results.push(strip(r));
  if (r.expected) {
    {
      const q = new URLSearchParams({ language: lang, rooms: room });
      const list = await call(http, "join", "GET", `/game/v1/rooms?${q}`, h);
      results.push(strip(list));
      let next: string | undefined; try { next = JSON.parse(list.text)?.[0]?.world; } catch { /* below */ }
      if (!next) throw new Error(`join ${room}: all worlds full`);
      world = String(next);
      r = await post(world);
      results.push(strip(r));
    }
  }
  return done(r, world);
}
