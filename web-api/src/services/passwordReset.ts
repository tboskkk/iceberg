import type { Request } from "express";
import config from "../config.ts";
import { logSafe } from "../utils/logSafe.ts";

const DEFAULT_RESET_TTL_MINUTES = 30;

export function resetTokenTtlMinutes(): number {
    const raw = process.env.PASSWORD_RESET_TTL_MINUTES;
    if (raw === undefined || raw === "") return DEFAULT_RESET_TTL_MINUTES;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1440) return DEFAULT_RESET_TTL_MINUTES;
    return Math.floor(parsed);
}

export function normalizeEmail(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
}

export function isValidEmail(email: string): boolean {
    if (email.length < 5 || email.length > 254) return false;
    if (/[\s\r\n]/.test(email)) return false;
    const at = email.indexOf("@");
    return at > 0 && at === email.lastIndexOf("@") && email.indexOf(".", at) > at + 1 && !email.endsWith(".");
}

export function buildResetUrl(req: Request, rawToken: string): string {
    const configured = config.publicBaseUrl.trim();
    let base: string;
    if (configured) {
        base = configured.replace(/\/+$/, "");
    } else {
        const trustProxy = Number(process.env.TRUST_PROXY ?? 0) > 0;
        const forwardedProto = trustProxy ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() : "";
        const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : req.protocol || "http";
        const host = req.get("host") || `localhost:${config.server.port}`;
        base = `${proto}://${host}`;
    }
    return `${base}/reset-password?token=${encodeURIComponent(rawToken)}`;
}

export interface PasswordResetDelivery {
    toEmail: string;
    displayName: string;
    username: string;
    resetUrl: string;
    expiresInMinutes: number;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

interface SmtpSettings {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    from: string;
}

// SMTP is on only when config.smtp.host is set (see config.ts). Otherwise
// delivery stays in console mode.
function smtpSettings(): SmtpSettings | null {
    const c = config.smtp;
    const host = c.host.trim();
    if (!host) return null;
    const user = c.user.trim() || undefined;
    const from = c.from.trim() || user;
    if (!from) {
        console.error("[PASSWORD-RESET] smtp.host is set but smtp.from and smtp.user are empty; using console mode");
        return null;
    }
    if (!/<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?\s*$/.test(from)) {
        console.error(`[PASSWORD-RESET] smtp.from must be an email address like noreply@yourdomain.com (got ${JSON.stringify(from)}); using console mode`);
        return null;
    }
    return {
        host,
        port: c.port,
        secure: c.secure,
        user,
        pass: c.pass || undefined,
        from,
    };
}

let transporter: any = null;
let transporterKey = "";

async function getTransporter(cfg: SmtpSettings) {
    const key = JSON.stringify(cfg);
    if (transporter && key === transporterKey) return transporter;
    // Imported lazily so console mode works without nodemailer installed.
    const nodemailer = await import("nodemailer");
    transporter = (nodemailer.default ?? nodemailer).createTransport({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
    });
    transporterKey = key;
    return transporter;
}

function consoleDelivery(info: PasswordResetDelivery): void {
    console.log(
        `[PASSWORD-RESET] (console mode) To: ${logSafe(info.toEmail)} | Account: ${logSafe(info.displayName)} (${logSafe(info.username)}) | Expires in ${info.expiresInMinutes}m | Link: ${info.resetUrl}`
    );
}

/**
 * Deliver a password reset link.
 * Sends through SMTP when SMTP_HOST is configured, otherwise logs the link on
 * the server (console/dev mode). Never throws: a failed send is logged, and
 * the caller's response stays the same so it cannot be used to probe accounts.
 */
export async function deliverPasswordResetEmail(info: PasswordResetDelivery): Promise<void> {
    const cfg = smtpSettings();
    if (!cfg) {
        consoleDelivery(info);
        return;
    }

    const name = escapeHtml(info.displayName);
    const url = escapeHtml(info.resetUrl);
    const text =
        `Hi ${info.displayName},\n\n` +
        `Someone asked to reset the password for your Club Penguin Island account.\n` +
        `Open this link to choose a new password (it expires in ${info.expiresInMinutes} minutes):\n\n` +
        `${info.resetUrl}\n\n` +
        `If you did not ask for this, you can ignore this email.`;
    const html =
        `<p>Hi ${name},</p>` +
        `<p>Someone asked to reset the password for your Club Penguin Island account.</p>` +
        `<p><a href="${url}">Choose a new password</a> (the link expires in ${info.expiresInMinutes} minutes).</p>` +
        `<p>If you did not ask for this, you can ignore this email.</p>`;

    try {
        const t = await getTransporter(cfg);
        await t.sendMail({
            from: cfg.from,
            to: info.toEmail,
            subject: "Reset your Club Penguin Island password", // no user input in headers
            text,
            html,
        });
        console.log(`[PASSWORD-RESET] Email sent to ${logSafe(info.toEmail)}`);
    } catch (err) {
        console.error(`[PASSWORD-RESET] SMTP send to ${logSafe(info.toEmail)} failed:`, (err as Error)?.message ?? err);
    }
}