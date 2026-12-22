import crypto from "node:crypto";
import { signingKey } from "./join-signature.ts";

const DEFAULT_VALID_MS = 60 * 60_000;
const CLOCK_SKEW_MS = 30_000;
const NONCE = /^[A-Za-z0-9_-]{22}$/;
const PURPOSE = /^[a-z][a-z-]{0,31}$/;

export interface SignedResponse<T> {
    goodUntil: number;
    signature: string;
    swid: string;
    data: T;
}

export type SignedCheck = { ok: true; data: unknown } | { ok: false; why: string };

let responseKey: Buffer | null = null;
function responseSigningKey(): Buffer {
    return (responseKey ??= crypto.createHmac("sha256", signingKey()).update("iceberg signed response v1").digest());
}

export function canonicalJson(value: unknown): string {
    if (value === undefined || value === null) return "null";
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") {
        if (!Number.isFinite(value)) throw new Error("can't sign a non-finite number");
        return JSON.stringify(value);
    }
    if (typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((k) => record[k] !== undefined && typeof record[k] !== "function").sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

function mac(purpose: string, swid: string, goodUntil: number, nonce: string, data: unknown): string {
    return crypto
        .createHmac("sha256", responseSigningKey())
        .update(JSON.stringify([purpose, swid, goodUntil, nonce, canonicalJson(data)]))
        .digest("base64url");
}

export function signResponse<T>(purpose: string, swid: string, data: T, validMs = DEFAULT_VALID_MS, now = Date.now()): SignedResponse<T> {
    if (!PURPOSE.test(purpose)) throw new Error(`bad signed response purpose ${JSON.stringify(purpose)}`);
    const goodUntil = now + validMs;
    const nonce = crypto.randomBytes(16).toString("base64url");
    return { goodUntil, signature: `${nonce}.${mac(purpose, swid, goodUntil, nonce, data)}`, swid, data };
}

export function checkResponse(purpose: string, signed: unknown, swid: string, maxValidMs = DEFAULT_VALID_MS, now = Date.now()): SignedCheck {
    const s = (signed && typeof signed === "object" ? signed : {}) as Record<string, unknown>;
    if (typeof s.signature !== "string" || s.signature.length === 0) return { ok: false, why: "no signature" };
    if (typeof s.swid !== "string" || s.swid !== swid) return { ok: false, why: "not the player's swid" };
    if (!Number.isSafeInteger(s.goodUntil)) return { ok: false, why: "bad goodUntil" };
    const goodUntil = s.goodUntil as number;
    if (goodUntil > now + maxValidMs + CLOCK_SKEW_MS) return { ok: false, why: "bad signature" };
    const dot = s.signature.indexOf(".");
    const nonce = dot > 0 ? s.signature.slice(0, dot) : "";
    if (!NONCE.test(nonce)) return { ok: false, why: "bad signature" };
    let expected: Buffer;
    try {
        expected = Buffer.from(mac(purpose, swid, goodUntil, nonce, s.data));
    } catch {
        return { ok: false, why: "bad signature" };
    }
    const given = Buffer.from(s.signature.slice(dot + 1));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, why: "bad signature" };
    if (goodUntil + CLOCK_SKEW_MS < now) return { ok: false, why: "expired" };
    return { ok: true, data: s.data };
}
