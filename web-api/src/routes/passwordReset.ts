import express from "express";
import type { Request, Response } from "express";
import * as db from "../database.ts";
import { hashPassword, MIN_PASSWORD, MAX_PASSWORD } from "../utils/passwords.ts";
import { rateLimit } from "../utils/rateLimit.ts";
import { logSafe } from "../utils/logSafe.ts";

const router = express.Router();

const resetSubmitLimit = rateLimit({
    name: "reset-password-submit",
    envVar: "AUTH_RESET_SUBMIT_PER_15MIN",
    defaultLimit: 10,
    windowMs: 15 * 60_000,
    onLimited: (res) => {
        res.status(429).send(renderPage({
            title: "Too Many Attempts",
            heading: "Too many attempts",
            message: "Please wait a few minutes before trying to reset your password again.",
            isError: true,
        }));
    },
});

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function setResetSecurityHeaders(res: Response) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
}

function renderPage(opts: {
    title: string;
    heading: string;
    message?: string;
    error?: string;
    isError?: boolean;
    form?: { token: string; displayName: string };
}): string {
    const bodyContent = opts.form
        ? `
        <p class="subtitle">Resetting password for <strong>${escapeHtml(opts.form.displayName)}</strong></p>
        ${opts.error ? `<div class="alert error">${escapeHtml(opts.error)}</div>` : ""}
        <form method="POST" action="/reset-password" autocomplete="off">
            <input type="hidden" name="token" value="${escapeHtml(opts.form.token)}" />
            <label for="password">New Password</label>
            <input id="password" name="password" type="password" minlength="${MIN_PASSWORD}" maxlength="${MAX_PASSWORD}" required autofocus />
            <label for="confirmPassword">Confirm New Password</label>
            <input id="confirmPassword" name="confirmPassword" type="password" minlength="${MIN_PASSWORD}" maxlength="${MAX_PASSWORD}" required />
            <p class="hint">Must be between ${MIN_PASSWORD} and ${MAX_PASSWORD} characters.</p>
            <button type="submit">Update Password</button>
        </form>`
        : `
        <div class="alert ${opts.isError ? "error" : "success"}">${escapeHtml(opts.message || "")}</div>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(opts.title)} - Club Penguin Island</title>
<style>
    * { box-sizing: border-box; }
    body {
        margin: 0;
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: linear-gradient(160deg, #0b3968 0%, #1565a8 60%, #2490d8 100%);
        color: #13293d;
    }
    .card {
        width: 100%;
        max-width: 420px;
        background: #ffffff;
        border-radius: 14px;
        padding: 28px 26px;
        box-shadow: 0 18px 40px rgba(6, 26, 48, 0.35);
    }
    h1 {
        margin: 0 0 10px;
        font-size: 22px;
        color: #0b3968;
    }
    .subtitle {
        margin: 0 0 18px;
        font-size: 14px;
        color: #466078;
    }
    label {
        display: block;
        margin: 14px 0 6px;
        font-size: 13px;
        font-weight: 600;
        color: #1f3b54;
    }
    input[type="password"] {
        width: 100%;
        padding: 10px 12px;
        border: 1px solid #c2d1df;
        border-radius: 8px;
        font-size: 15px;
    }
    input[type="password"]:focus {
        outline: none;
        border-color: #1976d2;
        box-shadow: 0 0 0 3px rgba(25, 118, 210, 0.16);
    }
    .hint {
        margin: 10px 0 18px;
        font-size: 12px;
        color: #5c768d;
    }
    button {
        width: 100%;
        padding: 11px 16px;
        border: 0;
        border-radius: 8px;
        background: #1565c0;
        color: #fff;
        font-size: 15px;
        font-weight: 600;
        cursor: pointer;
    }
    button:hover { background: #0d47a1; }
    .alert {
        padding: 12px 14px;
        border-radius: 8px;
        font-size: 14px;
        line-height: 1.45;
        margin-bottom: 14px;
    }
    .alert.error {
        background: #fdecea;
        color: #9e1c14;
        border: 1px solid #f5c2be;
    }
    .alert.success {
        background: #eaf7ee;
        color: #146c2e;
        border: 1px solid #b7e1c4;
    }
</style>
</head>
<body>
    <main class="card">
        <h1>${escapeHtml(opts.heading)}</h1>
        ${bodyContent}
    </main>
</body>
</html>`;
}

function readSubmitFields(req: Request): { token: string; password: string; confirmPassword?: string } {
    // server.ts converts non-JSON application/x-www-form-urlencoded bodies into
    // req.rawText (leaving req.body as {}). Parse rawText when present.
    const rawText = (req as any).rawText;
    if (typeof rawText === "string" && rawText.length > 0 && !(req.headers["content-type"] || "").includes("json")) {
        const params = new URLSearchParams(rawText);
        const confirm = params.get("confirmPassword");
        return {
            token: params.get("token") ?? "",
            password: params.get("password") ?? "",
            confirmPassword: confirm === null ? undefined : confirm,
        };
    }
    const body = (req.body && typeof req.body === "object") ? req.body : {};
    return {
        token: typeof body.token === "string" ? body.token : "",
        password: typeof body.password === "string" ? body.password : "",
        confirmPassword: typeof body.confirmPassword === "string" ? body.confirmPassword : undefined,
    };
}

function wantsJson(req: Request): boolean {
    const accept = req.headers.accept || "";
    const contentType = req.headers["content-type"] || "";
    return accept.includes("application/json") && !accept.includes("text/html") || contentType.includes("application/json");
}

router.get("/reset-password", (req: Request, res: Response) => {
    setResetSecurityHeaders(res);
    const token = typeof req.query.token === "string" ? req.query.token : "";
    if (!token) {
        return res.status(400).send(renderPage({
            title: "Invalid Reset Link",
            heading: "Invalid reset link",
            message: "No reset token was provided. Please request a new password reset in the game.",
            isError: true,
        }));
    }

    const record = db.getPasswordResetToken(token);
    if (!record) {
        return res.status(400).send(renderPage({
            title: "Link Expired",
            heading: "Reset link invalid or expired",
            message: "This password reset link is invalid or has already expired. Please request a new one.",
            isError: true,
        }));
    }

    res.send(renderPage({
        title: "Reset Password",
        heading: "Choose a new password",
        form: { token, displayName: record.displayName },
    }));
});

router.post("/reset-password", resetSubmitLimit, async (req: Request, res: Response) => {
    setResetSecurityHeaders(res);
    const { token, password, confirmPassword } = readSubmitFields(req);
    const jsonMode = wantsJson(req);

    const fail = (status: number, errorMessage: string, record: ReturnType<typeof db.getPasswordResetToken>) => {
        if (jsonMode) {
            return res.status(status).json({ error: errorMessage });
        }
        if (record) {
            return res.status(status).send(renderPage({
                title: "Reset Password",
                heading: "Choose a new password",
                error: errorMessage,
                form: { token, displayName: record.displayName },
            }));
        }
        return res.status(status).send(renderPage({
            title: "Reset Failed",
            heading: "Unable to reset password",
            message: errorMessage,
            isError: true,
        }));
    };

    if (!token) {
        return fail(400, "Missing password reset token.", null);
    }

    const record = db.getPasswordResetToken(token);
    if (!record) {
        return fail(400, "This password reset link is invalid or has expired. Please request a new one.", null);
    }

    if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
        return fail(400, `Password must be between ${MIN_PASSWORD} and ${MAX_PASSWORD} characters.`, record);
    }

    if (confirmPassword !== undefined && password !== confirmPassword) {
        return fail(400, "Passwords do not match.", record);
    }

    const passwordHash = await hashPassword(password);
    const consumed = db.consumePasswordResetToken(token, passwordHash);
    if (!consumed) {
        return fail(400, "This password reset link is invalid or has expired. Please request a new one.", null);
    }

    console.log(`[PASSWORD-RESET] Password updated for ${logSafe(record.displayName)} (${record.swid})`);

    if (jsonMode) {
        return res.json({ success: true });
    }

    return res.send(renderPage({
        title: "Password Updated",
        heading: "Password updated",
        message: "Your password has been changed. You can now return to Club Penguin Island and log in with your new password.",
        isError: false,
    }));
});

export default router;
