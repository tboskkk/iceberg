// The most players one room (or igloo) takes. A crowded room costs the game
// server per move sent to everyone else in it, so past a few hundred players
// joins stall; ROOM_CAP keeps every room well below that. The game server
// reads the same variable for its backstop ceiling.

const DEFAULT_ROOM_CAP = 100;

/** ROOM_CAP from the environment, read at call time; anything but a positive integer means 100. */
export function roomCap(): number {
    const raw = process.env.ROOM_CAP;
    const n = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isSafeInteger(n) && n >= 1 ? n : DEFAULT_ROOM_CAP;
}

/**
 * RoomPopulationScale (0 ZERO to 5 FIVE) for `count` players in a room of
 * `cap`. FIVE means the room is full: the client's server list refuses to
 * switch into a world that shows FIVE, so FIVE must start exactly at the
 * cap, with the lower steps spread under it.
 */
export function populationScaleFor(count: number, cap: number): number {
    if (count >= cap) return 5;
    if (count >= Math.ceil((cap * 2) / 3)) return 4;
    if (count >= Math.ceil(cap / 3)) return 3;
    if (count >= Math.ceil(cap / 6)) return 2;
    if (count >= 1) return 1;
    return 0;
}
