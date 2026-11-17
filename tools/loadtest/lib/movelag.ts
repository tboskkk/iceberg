// Move lag: how long a player's `l.a` takes to reach the other players in the
// room. The sender stamps a unique integer into the move's y coordinate (the
// server echoes "p" as sent and only checks it is finite) and records when it
// sent it; an observer in the same process looks the stamp up on receipt.
// One clock, so no clock sync is needed. Stamps stay below 2^24 so they are
// exact in a 32-bit float.

const sent = new Map<number, number>();
let seq = 0;
let lastPrune = 0;
const KEEP_MS = 10_000;

function prune(now: number): void {
  if (now - lastPrune < 1000) return;
  lastPrune = now;
  for (const [k, t] of sent) { if (now - t > KEEP_MS) sent.delete(k); else break; }
}

export const MoveLag = {
  /** A fresh stamp (1..2^24-1); records the send time. */
  stamp(): number {
    seq = (seq % 0xfffffe) + 1;
    const now = performance.now();
    sent.delete(seq); // keep Map insertion order = send order after wrap-around
    sent.set(seq, now);
    prune(now);
    return seq;
  },
  /** ms since the stamp was sent, or undefined if unknown or too old. */
  lagMs(y: number): number | undefined {
    const t = sent.get(y);
    if (t === undefined) return undefined;
    const lag = performance.now() - t;
    return lag <= KEEP_MS ? lag : undefined;
  },
};
