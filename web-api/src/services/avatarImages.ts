import * as db from "../database.ts";
import { DEFAULT_COLOUR } from "../database.ts";

db.db.exec(`
    CREATE TABLE IF NOT EXISTS avatar_images (
        swid TEXT PRIMARY KEY,
        png BLOB NOT NULL,
        colour INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    )
`);
const avatarImageColumns = (db.db.prepare("SELECT name FROM pragma_table_info('avatar_images')").all() as { name: string }[]).map((c) => c.name);
if (!avatarImageColumns.includes("thumb")) db.db.exec("ALTER TABLE avatar_images ADD COLUMN thumb BLOB");

export interface AvatarImage {
    png: Buffer;
    colour: number;
    updatedAt: number;
}

export interface AvatarVersions {
    image: number | null;
    thumb: number | null;
}

export function saveAvatarImage(swid: string, png: Buffer, thumb: Buffer | null, colour: number): number {
    const updatedAt = Date.now();
    db.db
        .prepare(
            `INSERT INTO avatar_images (swid, png, thumb, colour, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(swid) DO UPDATE SET png = excluded.png, thumb = excluded.thumb, colour = excluded.colour, updated_at = excluded.updated_at`
        )
        .run(swid, png, thumb, colour, updatedAt);
    return updatedAt;
}

export function profileColour(username: string): number {
    return db.getPlayerProfile(username).colour ?? DEFAULT_COLOUR;
}

export function avatarVersions(swid: string, colour: number | null | undefined): AvatarVersions {
    const row = db.db
        .prepare("SELECT colour, updated_at, thumb IS NOT NULL AS has_thumb FROM avatar_images WHERE swid = ?")
        .get(swid) as { colour: number; updated_at: number; has_thumb: number } | null;
    if (!row || (colour ?? DEFAULT_COLOUR) !== row.colour) return { image: null, thumb: null };
    return { image: row.updated_at, thumb: row.has_thumb ? row.updated_at : null };
}

function currentBlob(swid: string, username: string, column: "png" | "thumb"): AvatarImage | null {
    const row = db.db
        .prepare(`SELECT ${column} AS data, colour, updated_at FROM avatar_images WHERE swid = ?`)
        .get(swid) as { data: Uint8Array | null; colour: number; updated_at: number } | null;
    if (!row || !row.data || profileColour(username) !== row.colour) return null;
    return { png: Buffer.from(row.data), colour: row.colour, updatedAt: row.updated_at };
}

export function clearAvatarImage(swid: string) {
    db.db.prepare("DELETE FROM avatar_images WHERE swid = ?").run(swid);
}

export function currentAvatarImage(swid: string, username: string): AvatarImage | null {
    return currentBlob(swid, username, "png");
}

export function currentAvatarThumb(swid: string, username: string): AvatarImage | null {
    return currentBlob(swid, username, "thumb");
}
