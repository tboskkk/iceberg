/**
 * Club Penguin Island and Disney Mix - CDN Server
 *
 * Main entry point for the game's CDN server.
 * Routes are organized into separate modules for maintainability.
 */

import express from "express";
import config from "./config.ts";
import { cors, logger, errorHandler, notFoundHandler } from "./middleware/index.ts";
import * as routes from "./routes/index.ts";
import { logUrl } from "./utils/logSafe.ts";

// Initialize Express app
const app = express();
app.disable('x-powered-by');

// =============================================================================
// Middleware
// =============================================================================

// The client's HTTP layer (Unity WWW) can only send GET and POST, so PUT
// and DELETE arrive as POST with an X-HTTP-Method-Override header. Restore
// the real verb before routing.
// CDN uploads (routes/cdnUpload.ts): upload-token auth, chunks streamed to
// disk. Before every body parser, which would buffer or cap their bodies.
app.use(routes.cdnUploadRoutes);

// WebGL clients on another domain (CORS_ORIGINS). After the upload routes:
// web pages have no business uploading.
app.use(cors());

app.use((req, res, next) => {
    const override = req.headers['x-http-method-override'];
    if (req.method === 'POST' && typeof override === 'string' && ['PUT', 'DELETE', 'PATCH'].includes(override.toUpperCase())) {
        req.method = override.toUpperCase();
        console.log(`[HTTP] ${logUrl(req.url)}: POST -> ${req.method} (X-HTTP-Method-Override), content-type=${req.headers['content-type'] ?? '(none)'}, length=${req.headers['content-length'] ?? '?'}`);
    }
    next();
});

// Capture raw body for encrypted requests (before JSON parsing)
// The header alone selects this path (before any login), so the body is
// bounded: the client's encrypted calls are small JSON documents.
const MAX_ENCRYPTED_BODY_BYTES = 1024 * 1024;
app.use((req, res, next) => {
    if (req.headers['x-encryption-key-id']) {
        const tooLarge = () => {
            console.log(`[HTTP] ${logUrl(req.url)}: encrypted body over ${MAX_ENCRYPTED_BODY_BYTES} bytes, refused`);
            res.set('Connection', 'close').status(413).json({ error: 'Request body too large' });
        };
        if (Number(req.headers['content-length']) > MAX_ENCRYPTED_BODY_BYTES) return tooLarge();
        let chunks: Buffer[] = [];
        let size = 0;
        let refused = false;
        req.on('data', chunk => {
            if (refused) return;
            size += chunk.length;
            if (size > MAX_ENCRYPTED_BODY_BYTES) {
                refused = true;
                chunks = [];
                tooLarge();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (refused) return;
            (req as any).rawBody = Buffer.concat(chunks);
            next();
        });
    } else {
        next();
    }
});

// Body parsing - skip for application/mix (encrypted Mix API requests) and encrypted CP requests
// CPI's report call sends the reason as the bare text ChatSwearing (not even a
// quoted JSON string) under Content-Type application/json (the client's
// HttpRequestJsonBodyAttribute sends a string field as-is), so a JSON parser
// rejects it before the route runs. The route reads it as text and accepts
// bare text, a JSON string or {"reason": ...} (routes/moderation.ts).
app.use(express.json({
    type: (req) => {
        const contentType = req.headers['content-type'] || '';
        // Skip JSON parsing for encrypted Mix API requests
        if (contentType.includes('application/mix')) {
            return false;
        }
        // Skip JSON parsing for encrypted CP API requests (we handle it in middleware)
        if (req.headers['x-encryption-key-id']) {
            return false;
        }
        return contentType.includes('json');
    }
}));
app.use(express.text({ type: 'text/plain' })); // For quest status updates which send just a number
// Unity's web request defaults to application/x-www-form-urlencoded, and
// some client builds send their JSON bodies under it. Read those as JSON;
// anything that isn't JSON stays unparsed (no route takes form data).
app.use(express.text({
    type: (req) => !req.headers['x-encryption-key-id'] && (req.headers['content-type'] || '').includes('application/x-www-form-urlencoded'),
}));
app.use((req, res, next) => {
    if (typeof req.body === 'string' && (req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) {
        const text = req.body.trim();
        // Kept for the few calls whose body is a bare value rather than form
        // data or JSON (GetActiveIglooLayoutOperation sends just the igloo's
        // SWID, "{...}", which isn't JSON and would otherwise be lost).
        req.rawText = text;
        let parsed = {};
        if (text.startsWith('{') || text.startsWith('[')) {
            try { parsed = JSON.parse(text); } catch { /* not JSON: leave it empty */ }
        }
        req.body = parsed;
    }
    next();
});
// Allow raw binary bodies for encrypted Mix API requests
app.use(express.raw({ type: 'application/mix', limit: '10mb' }));

// Request logging
app.use(logger);

app.use(routes.playerimport);
// CPI island CDN (boot files + release bundles) and the token upload API:
// before easycdn's static catch-all over www/mix/cpipe.
app.use(routes.cdnRoutes);
// Mount all route modules
app.use(routes.easycdnRoutes);
app.use(routes.cpipeRoutes);
// 404 handler
app.use(notFoundHandler);
// Global error handler
app.use(errorHandler);


// =============================================================================
// Graceful Shutdown
// =============================================================================

function shutdown() {
    console.log('\n[SERVER] Shutting down...');
    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// =============================================================================
// Start Server
// =============================================================================


const server = app.listen(Number(config.server.port), config.server.host, () => {
    console.log(`CPI CDN listening at http://${config.server.host}:${config.server.port}`);
});

server.keepAliveTimeout = 0;
