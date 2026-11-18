// CDN upload tokens: what the Unity release tools (and tools/cdn-upload.ts)
// send to /cdn-upload/*. The owner creates one in the panel with a label; it
// is shown once and only its SHA-256 is stored. A token can upload base
// content and releases and read content state files, nothing else (it
// can't go live, delete, or edit rows). Every use goes to cdn_upload_log.
import { createHash, randomBytes } from "node:crypto";
import { db } from "../database.ts";

const TOKEN = /^icb_[0-9a-f]{64}$/;
const LABEL = /^[\x20-\x7e]{1,40}$/;
const LOG_DAYS = 90;

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const clean = (s: string, max: number) => s.slice(0, max).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "?");

export interface TokenRow { id: number; label: string; createdBy: string; createdAt: string; revokedAt: string | null; lastUsedAt: string | null }

export function createToken(label: string, createdBy: string): { id: number; token: string } {
    if (typeof label !== "string" || !LABEL.test(label.trim()) || label.trim() !== label) throw new Error("label must be 1 to 40 printable characters");
    const token = `icb_${randomBytes(32).toString("hex")}`;
    const r = db.query("INSERT INTO cdn_upload_tokens (label, hash, created_by, created_at) VALUES (?, ?, ?, ?)")
        .run(label, hashOf(token), clean(String(createdBy), 120), new Date().toISOString());
    return { id: Number(r.lastInsertRowid), token };
}

/** The live token's id and label, or null (malformed, unknown, revoked). Records the use time. */
export function verifyToken(token: unknown): { id: number; label: string } | null {
    if (typeof token !== "string" || !TOKEN.test(token)) return null;
    const row = db.query("SELECT id, label FROM cdn_upload_tokens WHERE hash = ? AND revoked_at IS NULL").get(hashOf(token)) as { id: number; label: string } | null;
    if (!row) return null;
    db.query("UPDATE cdn_upload_tokens SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    return { id: row.id, label: row.label };
}

/** Whether token id is still live (sessions check it on every call). */
export function tokenLive(id: number): boolean {
    return !!db.query("SELECT 1 FROM cdn_upload_tokens WHERE id = ? AND revoked_at IS NULL").get(id);
}

export function revokeToken(id: unknown): boolean {
    if (!Number.isSafeInteger(id)) return false;
    return db.query("UPDATE cdn_upload_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(new Date().toISOString(), id as number).changes === 1;
}

export function listTokens(): TokenRow[] {
    return db.query("SELECT id, label, created_by AS createdBy, created_at AS createdAt, revoked_at AS revokedAt, last_used_at AS lastUsedAt FROM cdn_upload_tokens ORDER BY id DESC").all() as TokenRow[];
}

export interface UploadLogEntry { tokenId: number | null; label: string | null; address: string; action: string; detail?: string; result: "ok" | "refused" | "error" }

export function logUpload(e: UploadLogEntry): void {
    const now = new Date();
    db.query("INSERT INTO cdn_upload_log (at, token_id, label, address, action, detail, result) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(now.toISOString(), e.tokenId, e.label === null ? null : clean(e.label, 40), clean(String(e.address), 64), clean(e.action, 20), e.detail === undefined ? null : clean(e.detail, 300), e.result);
}

/** Drops log rows older than 90 days (run hourly by routes/cdnUpload.ts, not on every write). */
export function pruneUploadLog(now = Date.now()): number {
    return db.query("DELETE FROM cdn_upload_log WHERE at < ?").run(new Date(now - LOG_DAYS * 86_400_000).toISOString()).changes;
}

export function recentUploads(limit = 50): { at: string; tokenId: number | null; label: string | null; address: string; action: string; detail: string | null; result: string }[] {
    return db.query("SELECT at, token_id AS tokenId, label, address, action, detail, result FROM cdn_upload_log ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(500, limit))) as any[];
}
