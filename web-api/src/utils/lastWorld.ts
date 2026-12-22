/**
 * The world each player last joined a room in. Igloos are joined in the
 * world "Igloo", which no room can be joined in, so this is the world a
 * player in an igloo goes back to. Kept in memory: after a restart the
 * default world stands in until the player's next room join.
 */
export const KNOWN_WORLDS = ['Alpine', 'Blizzard', 'Glacier', 'Iceberg', 'Summit'];

/** DEFAULT_WORLD from the environment: one of KNOWN_WORLDS (any case); unset means Iceberg. */
export function defaultWorld(raw = process.env.DEFAULT_WORLD): string {
    const name = (raw ?? '').trim();
    if (!name) return 'Iceberg';
    const known = KNOWN_WORLDS.find((w) => w.toLowerCase() === name.toLowerCase());
    if (!known) throw new Error(`DEFAULT_WORLD must be one of ${KNOWN_WORLDS.join(', ')} (got ${JSON.stringify(raw)})`);
    return known;
}

export const DEFAULT_WORLD = defaultWorld();

const lastWorld = new Map<string, string>();

export function rememberWorld(swid: string, world: string): void {
    lastWorld.set(swid, world);
}

export function lastWorldOf(swid: string): string {
    return lastWorld.get(swid) ?? DEFAULT_WORLD;
}

export const isIglooWorld = (world: unknown): boolean => typeof world === 'string' && world.toLowerCase() === 'igloo';
