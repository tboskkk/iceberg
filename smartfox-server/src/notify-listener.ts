import http from "node:http";
import { SFSObjectWriter, encodePacket } from "./sfs-wire.ts";
import { getAll, getByUsername } from "./session-registry.ts";
import { NOTIFY_PORT } from "./config.ts";
import { internalRequestStatus } from "./internal-secret.ts";
import { isRole } from "./commands/roles.ts";

const MAX_BODY_BYTES = 64 * 1024;

// Receives pushes from the WebAPI (web-api/src/smartfoxNotifier.ts →
// POST /notify) and forwards them to the connected player. Only
// DAILY_TASK_UPDATE has a known client-side packet ("task.c": t = task id,
// c = counter); other notification types are logged.
function handleNotification(payload: Record<string, unknown>): void {
  const type = typeof payload.type === "string" ? payload.type : undefined;
  const username = typeof payload.username === "string" ? payload.username : undefined;
  const swid = typeof payload.swid === "string" ? payload.swid : undefined;
  if (!type || (!username && !swid)) {
    console.log(`[${new Date().toISOString()}] notify-listener: malformed payload ${JSON.stringify(payload)}`);
    return;
  }
  const targets = username
    ? [getByUsername(username)].filter((t): t is NonNullable<typeof t> => !!t)
    : getAll().filter((e) => e.session.signedLogin && e.session.swid === swid);
  if (targets.length === 0) {
    console.log(`[${new Date().toISOString()}] notify-listener: ${type} for ${username || swid}, not currently connected, dropping`);
    return;
  }
  if (type === "ADMIN_KICK") {
    for (const t of targets) t.close();
    console.log(`[${new Date().toISOString()}] notify-listener: kicked ${username || swid}`);
    return;
  }
  const target = targets[0]!;
  if (type === "DAILY_TASK_UPDATE" && typeof payload.taskId === "string" && typeof payload.counter === "number") {
    const taskCountP = new SFSObjectWriter().putUtfString("t", payload.taskId).putInt("c", payload.counter);
    target.send(encodePacket(1, 13, new SFSObjectWriter().putUtfString("c", "task.c").putSFSObject("p", taskCountP)));
    console.log(`[${new Date().toISOString()}] notify-listener: pushed task.c to ${username} (taskId=${payload.taskId}, counter=${payload.counter})`);
  } else if (type === "ROLE_UPDATE" && isRole(payload.role)) {
    if (target.session.signedLogin) target.session.role = payload.role;
    console.log(`[${new Date().toISOString()}] notify-listener: ${username} is now ${payload.role}${target.session.signedLogin ? "" : " (unsigned login, not applied)"}`);
  } else {
    console.log(`[${new Date().toISOString()}] notify-listener: ${type} for ${username} received, no confirmed wire push for this type yet, not forwarded`);
  }
}

export function startNotifyListener(): void {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/online") {
      const status = internalRequestStatus(req);
      if (status !== 200) {
        res.writeHead(status).end();
        return;
      }
      const players = getAll()
        .filter((e) => e.session.signedLogin)
        .map((e) => ({
          swid: e.session.swid,
          accountName: e.session.accountName,
          role: e.session.role,
          world: e.session.zoneName,
          room: e.session.roomName,
          connectedAt: e.session.connectedAt,
        }));
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ players }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/notify") {
      res.writeHead(404).end();
      return;
    }
    const status = internalRequestStatus(req);
    if (status !== 200) {
      res.writeHead(status).end();
      return;
    }
    let body = "";
    let tooBig = false;
    req.on("data", (chunk) => {
      if (tooBig) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        tooBig = true;
        res.writeHead(413).end();
        req.destroy();
      }
    });
    req.on("end", () => {
      if (tooBig) return;
      try {
        handleNotification(JSON.parse(body));
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ success: true }));
      } catch (err) {
        console.log(`[${new Date().toISOString()}] notify-listener: bad request body: ${(err as Error).message}`);
        res.writeHead(400).end();
      }
    });
  });
  server.on("error", (err) => {
    console.error(`notify-listener error on port ${NOTIFY_PORT}: ${err.message}`);
  });
  // Only web-api on this machine calls it.
  server.listen(NOTIFY_PORT, "127.0.0.1", () => {
    console.log(`WebAPI notify listener on 127.0.0.1:${NOTIFY_PORT} (POST /notify)`);
  });
}
