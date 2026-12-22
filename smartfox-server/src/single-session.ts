// One game connection per account. The client has one game connection at a
// time (a room change is a Disconnect then a Reconnect), so a second
// connection for the same swid is either the old one still closing or the
// account in use somewhere else. The newest login wins and the older
// connection is closed. Without this an account could sit in several rooms
// at once, in two party games, and multiply anything counted per connection.
import { getAll, type RegisteredSession } from "./session-registry.ts";
import type { Session } from "./session.ts";
import { DISCONNECT_KICK, disconnectPacket } from "./commands/moderation.ts";

// Connections that sent zone.logout: out of their room, not closed yet.
const loggedOut = new Set<RegisteredSession>();

/** Keeps a logged-out connection closable by the account's next login. Returns how to forget it, once closed. */
export function trackLoggedOut(entry: RegisteredSession): () => void {
  loggedOut.add(entry);
  return () => loggedOut.delete(entry);
}

/**
 * Takes every other connection that logged in with this session's signed swid
 * out of its room and closes it. Call before the join is sent and the session
 * registered: the client matches players by name, so one that is told about
 * its own older connection mistakes itself for it, and loses its data when
 * that connection leaves.
 */
export function closeOlderConnections(session: Session, peer: string): void {
  // An unsigned login (development) has no verified swid to match on.
  if (!session.signedLogin || !session.swid) return;
  for (const entry of loggedOut) {
    if (entry.session.signedLogin && entry.session.swid === session.swid) setTimeout(() => entry.close(), 100);
  }
  for (const entry of getAll()) {
    if (entry.session === session || !entry.session.signedLogin || entry.session.swid !== session.swid) continue;
    console.log(`[${new Date().toISOString()}] ${peer} - ${session.swid} logged in again, closing the older connection ${entry.peer}`);
    try {
      entry.send(disconnectPacket(DISCONNECT_KICK));
    } catch {
      // The socket may already be gone.
    }
    entry.leave();
    // Give the client a moment to read the reason before the socket goes.
    setTimeout(() => entry.close(), 100);
  }
}
