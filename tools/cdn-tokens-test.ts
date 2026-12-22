// CDN upload tokens: shown once, stored only as a SHA-256, revocable, and
// every upload use logged (never the token).
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { makeChecker } from "./lib/harness.ts";

const { check, finish } = makeChecker();
// cdn-server keeps its database at a fixed path (config.ts); start from an empty one.
const dbPath = resolve(import.meta.dir, "../cdn-server/src/cdn.db");
for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
const { createToken, verifyToken, revokeToken, listTokens, logUpload, recentUploads, pruneUploadLog } = await import("../cdn-server/src/services/cdnTokens.ts");

try {
    const t = createToken("tyler-laptop", "boss@x.com");
    check(/^icb_[0-9a-f]{64}$/.test(t.token) && Number.isInteger(t.id), "token is icb_ + 64 hex, with an id");
    const raw = new Database(dbPath);
    const dump = JSON.stringify(raw.query("SELECT * FROM cdn_upload_tokens").all());
    check(!dump.includes(t.token) && !dump.includes(t.token.slice(4)), "the database never holds the token");
    check(dump.includes(new Bun.CryptoHasher("sha256").update(t.token).digest("hex")), "it holds the token's SHA-256");

    const who = verifyToken(t.token);
    check(who?.id === t.id && who?.label === "tyler-laptop", "verify returns id and label");
    check(listTokens()[0]?.lastUsedAt != null, "verify records last use");
    for (const bad of ["", "icb_", t.token.slice(0, -1), t.token.toUpperCase(), "icb_" + "0".repeat(64), t.token + "0", 5 as any, null as any]) {
        check(verifyToken(bad) === null, `refused: ${JSON.stringify(String(bad).slice(0, 12))}`);
    }
    const t2 = createToken("shinon", "boss@x.com");
    check(t2.token !== t.token, "tokens differ");
    check(revokeToken(t.id) === true && verifyToken(t.token) === null && verifyToken(t2.token)?.label === "shinon", "a revoked token stops working, others don't");
    check(revokeToken(t.id) === false && revokeToken(99999) === false, "revoking twice or an unknown id is false");
    const list = listTokens();
    check(list.length === 2 && list.every((r: any) => !("hash" in r)) && list.find((r) => r.id === t.id)?.revokedAt != null && list[0]!.createdBy === "boss@x.com", "list: no hash, revokedAt set, createdBy kept");

    for (const label of ["", "x".repeat(41), "bad\nlabel", 7 as any]) {
        let threw = false;
        try { createToken(label, "boss@x.com"); } catch { threw = true; }
        check(threw, `bad label refused: ${JSON.stringify(String(label).slice(0, 12))}`);
    }

    logUpload({ tokenId: t2.id, label: "shinon", address: "1.2.3.4", action: "begin", detail: "base 1.17.2.1", result: "ok" });
    logUpload({ tokenId: null, label: null, address: "5.6.7.8", action: "auth", detail: "bad\u0000token\nx".padEnd(400, "y"), result: "refused" });
    const log = recentUploads();
    check(log.length === 2 && log[0]!.action === "auth" && log[1]!.label === "shinon", "recent uploads, newest first");
    check(log[0]!.detail!.length <= 300 && !/[\u0000\n]/.test(log[0]!.detail!), "detail trimmed, control characters replaced");
    check(recentUploads(1).length === 1, "limit applies");
    check(pruneUploadLog(Date.now() + 89 * 86_400_000) === 0 && pruneUploadLog(Date.now() + 91 * 86_400_000) === 2 && recentUploads().length === 0, "prune drops rows older than 90 days only");
} catch (e) {
    check(false, `threw: ${(e as Error).stack}`);
} finally {
    finish();
}
