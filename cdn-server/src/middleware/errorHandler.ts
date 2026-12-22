
import type { Request, Response, NextFunction } from "express";
import { logSafe, logUrl } from "../utils/logSafe.ts";
import crypto from "node:crypto";
import path from "node:path";
import PropertiesReader from "properties-reader";

const bundles: Record<string, ReturnType<typeof PropertiesReader>> = {};



function getBundle(locale = "en") {
    if (!bundles[locale]) {
		const file = path.join(import.meta.dir, "../../www/LocalStrings.properties");
		const properties = PropertiesReader(file);

		console.log("[ERROR HANDLER] All properties:", properties.getAllProperties());
		console.log("[ERROR HANDLER] 404:", properties.get("http.404.reason"));
		
		console.log(properties.get("http")?.["404"]?.reason);

        console.log("[ERROR HANDLER] Loading:", file);

        bundles[locale] = PropertiesReader(file);

        console.log("[ERROR HANDLER] 404:", bundles[locale].get("http.404.reason"));
        console.log("[ERROR HANDLER] 500:", bundles[locale].get("http.500.reason"));
    }

    return bundles[locale];
}

function getStatusDescription(statusCode: number, locale: string) {
    const bundle = getBundle(locale);

    return bundle.get(`http.${statusCode}.desc`)
        || bundle.get("http.500.desc")
        || "Unknown error";
}

function getStatusReason(statusCode: number, locale: string) {
    const bundle = getBundle(locale);

    return bundle.get(`http.${statusCode}.reason`)
        || bundle.get("http.500.reason")
        || "Unknown error";
}

const TOMCAT_CSS =
    "body {font-family:Tahoma,Arial,sans-serif;} " +
    "h1,h2,h3,b {color:white;background-color:#525D76;} " +
    "h1 {font-size:22px;} " +
    "h2 {font-size:16px;} " +
    "h3 {font-size:14px;} " +
    "p {font-size:12px;} " +
    "a {color:black;} " +
    ".line {height:1px;background-color:#525D76;border:none;}";

function escapeHtml(value: unknown): string {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[char]!);
}

function buildErrorPage({
    locale,
    statusCode,
    reason,
    message,
    description,
    throwable,
    showReport = true,
    showServerInfo = true,
    serverInfo = "Apache Tomcat/6.0.1"
}: {
    locale: string;
    statusCode: number;
    reason: string;
    message?: string;
    description: string;
    throwable?: Error | null;
    showReport?: boolean;
    showServerInfo?: boolean;
    serverInfo?: string;
}) {
    return `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<title>HTTP Status ${statusCode} – ${escapeHtml(reason)}</title>
<style type="text/css">${TOMCAT_CSS}</style>
</head>
<body>
<h1>HTTP Status ${statusCode} – ${escapeHtml(reason)}</h1>
${showReport ? `
<hr class="line" />
<p><b>Type</b> ${throwable ? "Exception Report" : "Status Report"}</p>
${message ? `<p><b>Message</b> ${escapeHtml(message)}</p>` : ""}
<p><b>Description</b> ${escapeHtml(description)}</p>
${throwable ? `<p><b>Exception</b></p><pre>${escapeHtml(throwable.stack)}</pre>` : ""}
<hr class="line" />` : ""}
${showServerInfo ? `<h3>${escapeHtml(serverInfo)}</h3>` : ""}
</body>
</html>`;
}

function makeFakeUploadId(): string {
    return crypto.randomBytes(73).toString("base64url");
}

export function setGoogleStorageBaseHeaders(res: Response) {
    const date = new Date().toUTCString();

    res.setHeader("X-GUploader-UploadID", makeFakeUploadId());
    res.setHeader("x-goog-storage-class", "STANDARD");
    res.setHeader("Server", "Apache-Coyote/1.1");
    res.setHeader("Cache-Control", "public, must-revalidate, proxy-revalidate, max-age=0");
    res.setHeader("Expires", date);
    res.setHeader("Date", date);
}

function sendErrorPage(
    req: Request,
    res: Response,
    statusCode: number,
    message?: string,
    throwable?: Error | null
) {
    const locale = req.locale || "en";

    const html = buildErrorPage({
        locale,
        statusCode,
        reason: String(getStatusReason(statusCode, locale)),
        message,
        description: String(getStatusDescription(statusCode, locale)),
        throwable,
        showReport: true,
        showServerInfo: true,
        serverInfo: "Apache Tomcat/6.0.1"
    });

    setGoogleStorageBaseHeaders(res);

    res.status(statusCode)
        .type("html")
        .send(html);
}

export function errorHandler(
    err: any,
    req: Request,
    res: Response,
    next: NextFunction
) {
    console.error(`[ERROR] ${req.method} ${logUrl(req.url)}: ${logSafe(err.message)}`);
    console.error(err.stack);

    const status = Number.isInteger(err.status)
        && err.status >= 400
        && err.status < 600
        ? err.status
        : 500;

    const debug = process.env.ICEBERG_DEBUG_ERRORS === "1";

    return sendErrorPage(
        req,
        res,
        status,
        debug ? err.message : undefined,
        debug ? err : null
    );
}

export function notFoundHandler(req: Request, res: Response) {
    console.log(`[404] Route not found: ${req.method} ${logUrl(req.url)}`);

    return sendErrorPage(
        req,
        res,
        404,
        req.path
    );
}
