import crypto from "node:crypto";
import path from "node:path";
import { createReadStream, statSync } from "node:fs";
import crc32c from "fast-crc32c";
import mime from "mime-types";
import type express from "express";

export interface ContentHashes {
    md5: Buffer;
    crc32c: number;
    size: number;
}

interface CachedHashes extends ContentHashes {
    mtimeMs: number;
}

const cache = new Map<string, CachedHashes>();
const pending = new Map<string, Promise<CachedHashes>>();

export function bufferHashes(buffer: Buffer): ContentHashes {
    return {
        md5: crypto.createHash("md5").update(buffer).digest(),
        crc32c: crc32c.calculate(buffer, 0) >>> 0,
        size: buffer.length,
    };
}

export function fileHashes(filePath: string, size: number, mtimeMs: number): Promise<ContentHashes> {
    const hit = cache.get(filePath);
    if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return Promise.resolve(hit);
    const key = `${filePath}\0${size}\0${mtimeMs}`;
    const running = pending.get(key);
    if (running) return running;
    const job = new Promise<CachedHashes>((resolve, reject) => {
        const md5 = crypto.createHash("md5");
        let crc = 0;
        let read = 0;
        createReadStream(filePath)
            .on("data", (chunk) => {
                const buf = chunk as Buffer;
                md5.update(buf);
                crc = crc32c.calculate(buf, crc) >>> 0;
                read += buf.length;
            })
            .on("error", reject)
            .on("end", () => {
                const result = { md5: md5.digest(), crc32c: crc, size: read, mtimeMs };
                if (read === size) cache.set(filePath, result);
                resolve(result);
            });
    }).finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
}

export function withFileHashes(root: string): express.RequestHandler {
    return (req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        let urlPath: string;
        try {
            urlPath = decodeURIComponent(req.path);
        } catch {
            return next();
        }
        const filePath = path.resolve(root, "." + urlPath);
        if (!filePath.startsWith(root + path.sep)) return next();
        let stat;
        try {
            stat = statSync(filePath);
        } catch {
            return next();
        }
        if (!stat.isFile()) return next();
        fileHashes(filePath, stat.size, stat.mtimeMs).then((hashes) => {
            res.locals.contentHashes = hashes;
            next();
        }, next);
    };
}

export function setGoogleStorageHeaders(res: express.Response, hashes: ContentHashes, filePath: string, lastModified: Date): void {
    const date = new Date().toUTCString();
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(hashes.crc32c >>> 0);
    res.setHeader("X-GUploader-UploadID", crypto.randomBytes(73).toString("base64url"));
    res.setHeader("ETag", `"${hashes.md5.toString("hex")}"`);
    res.setHeader("x-goog-generation", 1769443505036321);
    res.setHeader("x-goog-metageneration", 1);
    res.setHeader("x-goog-stored-content-encoding", "identity");
    res.setHeader("x-goog-stored-content-length", hashes.size);
    res.setHeader("x-goog-hash", `crc32c=${crc.toString("base64")}`);
    res.appendHeader("x-goog-hash", `md5=${hashes.md5.toString("base64")}`);
    res.setHeader("x-goog-storage-class", "STANDARD");
    res.setHeader("Server", "Apache-Coyote/1.1");
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("Cache-Control", "public, must-revalidate, proxy-revalidate, max-age=0");
    res.setHeader("Expires", date);
    res.setHeader("Date", date);
    res.setHeader("Last-Modified", lastModified.toUTCString());
    const type = mime.contentType(path.extname(filePath));
    if (type) res.setHeader("Content-Type", type);
}
