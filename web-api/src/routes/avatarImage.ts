import express from "express";
import { sanitizePng } from "../utils/png.ts";
import { rateLimit } from "../utils/rateLimit.ts";
import { saveAvatarImage, profileColour } from "../services/avatarImages.ts";

const router = express.Router();

export const AVATAR_IMAGE_PATH = "/player/v1/avatar-image";
export const AVATAR_IMAGE_BODY_LIMIT = "24mb";
const MAX_SIDE = 4096;
const MAX_PNG_BYTES = 16 * 1024 * 1024;
const MAX_THUMB_SIDE = 256;
const MAX_THUMB_BYTES = 256 * 1024;

const uploadLimit = rateLimit({
    name: "avatar-image",
    envVar: "AVATAR_IMAGE_PER_10MIN",
    defaultLimit: 30,
    windowMs: 10 * 60_000,
    onLimited: (res) => { res.status(429).json({ error: "Too many requests" }); },
    keyOf: (req) => (req as any).player?.swid ?? null,
});

router.post(AVATAR_IMAGE_PATH, uploadLimit, (req, res) => {
    const { swid, username } = (req as any).player;
    const encoded = req.body?.image;
    if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > Math.ceil(MAX_PNG_BYTES / 3) * 4) {
        return res.status(400).json({ error: "Missing or oversized image" });
    }
    const bytes = Buffer.from(encoded, "base64");
    const png = sanitizePng(bytes, MAX_SIDE);
    if (!png) {
        return res.status(400).json({ error: "Image must be an 8-bit RGB or RGBA PNG up to 4096x4096" });
    }
    let thumb: Buffer | null = null;
    const encodedThumb = req.body?.thumbnail;
    if (typeof encodedThumb === "string" && encodedThumb.length > 0) {
        if (encodedThumb.length > Math.ceil(MAX_THUMB_BYTES / 3) * 4) {
            return res.status(400).json({ error: "Oversized thumbnail" });
        }
        thumb = sanitizePng(Buffer.from(encodedThumb, "base64"), MAX_THUMB_SIDE);
        if (!thumb) {
            return res.status(400).json({ error: "Thumbnail must be an 8-bit RGB or RGBA PNG up to 256x256" });
        }
    }
    saveAvatarImage(swid, png, thumb, profileColour(username));
    res.json({});
});

export default router;
