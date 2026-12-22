/**
 * Lets a WebGL client on another domain call this server.
 *
 * A browser only lets a page read another origin's answers when that server
 * names the page's origin. CORS_ORIGINS lists the pages allowed, comma
 * separated (https://play.example.com,https://example.com). Unset, no header
 * is sent and nothing changes; other clients aren't browsers and ignore CORS.
 *
 * Cookies are never allowed (no Access-Control-Allow-Credentials): the client
 * logs in with headers. Kept identical in web-api and cdn-server.
 */
import type { NextFunction, Request, Response } from "express";

/** Exact origins only: "*" and anything that isn't a plain http(s) origin is dropped with a warning. */
export function parseOrigins(raw: string | undefined): Set<string> {
    const origins = new Set<string>();
    for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
        let url: URL | null = null;
        try { url = new URL(part); } catch { /* reported below */ }
        if (url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && part.replace(/\/$/, "").toLowerCase() === url.origin) origins.add(url.origin);
        else console.warn(`[CORS] ignoring ${JSON.stringify(part.slice(0, 80))} in CORS_ORIGINS: write it like https://play.example.com`);
    }
    return origins;
}

const HEADER_NAMES = /^[A-Za-z0-9-]+(\s*,\s*[A-Za-z0-9-]+)*$/;

export function cors(origins: Set<string> = parseOrigins(process.env.CORS_ORIGINS)) {
    return (req: Request, res: Response, next: NextFunction) => {
        if (origins.size === 0) return next();
        // Caches must not hand one origin's answer to another.
        res.vary("Origin");
        const origin = req.headers.origin;
        if (typeof origin !== "string" || !origins.has(origin)) return next();
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Expose-Headers", "*");
        if (req.method !== "OPTIONS" || !req.headers["access-control-request-method"]) return next();
        // The preflight. It carries no login, so it is answered before authentication.
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, DELETE, PATCH");
        // Named rather than "*", which doesn't cover Authorization.
        const asked = req.headers["access-control-request-headers"];
        if (typeof asked === "string" && asked.length <= 1000 && HEADER_NAMES.test(asked)) res.setHeader("Access-Control-Allow-Headers", asked);
        res.setHeader("Access-Control-Max-Age", "7200");
        res.status(204).end();
    };
}
