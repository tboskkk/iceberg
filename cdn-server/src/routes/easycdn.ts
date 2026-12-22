import express from "express";
import config from "../config.ts";
import { withFileHashes, setGoogleStorageHeaders } from "../services/storageHeaders.ts";

const router = express.Router();
const FILES_ROOT = config.mix.cpipeDir;

router.use(withFileHashes(FILES_ROOT));
router.use(express.static(FILES_ROOT, {
    acceptRanges: false,
    setHeaders(res, filePath, stat) {
        const hashes = (res as any).locals?.contentHashes;
        if (hashes) setGoogleStorageHeaders(res as any, hashes, filePath, stat.mtime);
    }
}));
export default router;
