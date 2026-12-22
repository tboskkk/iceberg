// Player lookup for the panel: search, profile, history, the directory,
// sessions, client versions, penguin pictures, the counts on the Home page,
// and the player editor operations (see player-admin.ts).
import { badRequest as bad } from "../../../admin-panel/shared/listener.ts";
import { isSwid, str } from "./validate.ts";
import {
  applyProfileEdits, buildDashboardUserPayload, changePlayerRole, deletePlayer,
  importIntoPlayer, listCpiSessions, listMixSessions, removePlayerQuest,
} from "./player-admin.ts";
import type { RouteTable, WebApiDeps } from "./routes.ts";

const notFound = { status: 404, json: { error: "unknown player" } };
const LIMIT = 100;

// The directory, as the game dashboard's GET /api/dashboard/players computes
// it, over this module's own connection: role and status are worked out per
// row (STAFF_ADMINS, bans, mutes and live sessions live outside the query),
// so those two sort in memory.
const ADMIN_PLAYER_SORTS: Record<string, string> = {
  username: "pi.username COLLATE NOCASE",
  displayName: "COALESCE(NULLIF(pi.display_name, ''), pi.username) COLLATE NOCASE",
  email: "COALESCE(NULLIF(pi.email, ''), pi.parent_email) COLLATE NOCASE",
  coins: "COALESCE(pa.coins, 1000)",
  joined: "pi.created_at",
  // lastLogin is added per request: its column is created on first use.
};
const MEMORY_SORTS = new Set(["role", "status"]);
const ADMIN_PLAYER_STATUSES = ["online", "banned", "muted"];

function directoryPage(d: WebApiDeps, body: any) {
  const q = typeof body?.q === "string" ? body.q.trim().slice(0, 100) : "";
  const status = typeof body?.status === "string" && ADMIN_PLAYER_STATUSES.includes(body.status) ? body.status : "";
  const requestedSort = typeof body?.sort === "string" ? body.sort : "";
  const sortKey =
    Object.hasOwn(ADMIN_PLAYER_SORTS, requestedSort) || MEMORY_SORTS.has(requestedSort) || requestedSort === "lastLogin"
      ? requestedSort
      : "joined";
  const memorySort = MEMORY_SORTS.has(sortKey);
  const direction = body?.dir === "asc" ? "ASC" : "DESC";
  const pageSize = Math.min(100, Math.max(10, Number.parseInt(String(body?.pageSize ?? ""), 10) || 25));
  const requestedPage = Math.max(1, Number.parseInt(String(body?.page ?? ""), 10) || 1);

  // Escape LIKE wildcards so searching for "_" or "%" matches literally.
  const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const where = q
    ? `WHERE pi.username LIKE ? ESCAPE '\\' OR pi.display_name LIKE ? ESCAPE '\\' OR pi.email LIKE ? ESCAPE '\\' OR pi.parent_email LIKE ? ESCAPE '\\'`
    : "";
  const params: string[] = q ? [like, like, like, like] : [];

  const lastLoginExpr = d.lastLogin.lastLoginColumn();
  const sqlSorts: Record<string, string> = { ...ADMIN_PLAYER_SORTS, lastLogin: lastLoginExpr };
  const columns = `pi.swid, pi.username, pi.display_name, pi.email, pi.parent_email, pi.created_at, ${lastLoginExpr} AS last_login_at, p.profile_colour, p.role, pa.coins`;
  const from = `FROM player_identity pi
                  LEFT JOIN players p ON p.username = pi.username
                  LEFT JOIN player_assets pa ON pa.username = pi.username`;
  const orderBy = memorySort
    ? `ORDER BY pi.username COLLATE NOCASE ASC`
    : `ORDER BY ${sqlSorts[sortKey]} ${direction}, pi.username COLLATE NOCASE ASC`;

  const decorate = (r: any) => {
    const versions = d.avatarImages.avatarVersions(r.swid, r.profile_colour);
    return {
      swid: r.swid,
      username: r.username,
      displayName: r.display_name || r.username,
      email: r.email || null,
      parentEmail: r.parent_email || null,
      colour: Number(r.profile_colour ?? 15),
      coins: Number(r.coins ?? 1000),
      role: String(d.effectiveRole(r.username, r.role ?? null)),
      createdAt: r.created_at ?? null,
      lastLoginAt: r.last_login_at ?? null,
      playtimeSeconds: d.playerData.getPlayerPlaytimeSeconds(r.username),
      online: Boolean(d.getActiveSessionBySwid(r.swid)),
      banned: Boolean(d.mod.isBanned(r.swid)),
      muted: Boolean(d.mod.activeMute(r.swid)),
      avatarImageVersion: versions.image,
      avatarThumbVersion: versions.thumb,
    };
  };
  type Row = ReturnType<typeof decorate>;
  const statusRank = (p: Row) => (p.banned ? 4 : 0) + (p.muted ? 2 : 0) + (p.online ? 1 : 0);

  let total: number;
  let page = requestedPage;
  let players: Row[];
  if (status || memorySort) {
    let all: Row[] = (d.rawDb.query(`SELECT ${columns} ${from} ${where} ${orderBy}`).all(...params) as any[]).map(decorate);
    if (status) {
      all = all.filter((p) => (status === "online" ? p.online : status === "banned" ? p.banned : p.muted));
    }
    if (memorySort) {
      const sign = direction === "ASC" ? 1 : -1;
      all.sort(
        (a, b) =>
          (sortKey === "role" ? a.role.localeCompare(b.role) : statusRank(a) - statusRank(b)) * sign ||
          a.username.localeCompare(b.username, undefined, { sensitivity: "base" })
      );
    }
    total = all.length;
    page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
    players = all.slice((page - 1) * pageSize, page * pageSize);
  } else {
    total = Number(
      (d.rawDb.query(`SELECT COUNT(DISTINCT pi.swid) AS n ${from} ${where}`).get(...params) as any)?.n ?? 0
    );
    page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
    const rows = d.rawDb.query(`SELECT ${columns} ${from} ${where} ${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize) as any[];
    players = rows.map(decorate);
  }
  return { players, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

function identity(d: WebApiDeps, swid: string) {
  const row = d.rawDb.query(`SELECT i.swid, i.username, i.display_name AS displayName, i.created_at AS createdAt, p.role AS role
    FROM player_identity i LEFT JOIN players p ON p.username = i.username WHERE i.swid = ?`).get(swid) as
    { swid: string; username: string; displayName: string | null; createdAt: string | null; role: string | null } | null;
  return row ? { ...row, role: d.effectiveRole(row.username, row.role) } : null;
}

/** The edit target for a swid, resolved server-side so a caller can't name someone else. */
function adminTarget(d: WebApiDeps, swid: string) {
  const u = buildDashboardUserPayload(d, swid);
  return u ? { swid: u.identity.swid, username: u.identity.username, role: u.identity.role, u } : null;
}

const opReply = (r: { ok: true; message: string } | { ok: false; status: number; error: string }) =>
  r.ok ? { status: 200, json: { message: r.message } } : { status: r.status, json: { error: r.error } };
const ADMIN_ONLY = { status: 403, json: { error: "Only admins can do that." } };

export const playerRoutes: RouteTable = {
  "/player/search": {
    method: "POST", action: "players.view",
    run(body, d) {
      const q = str(body?.q, 1, 64);
      if (q === undefined) return bad("q must be 1-64 characters");
      let rows: { swid: string }[];
      if (q.startsWith("{")) rows = d.rawDb.query("SELECT swid FROM player_identity WHERE swid = ?").all(q) as { swid: string }[];
      else {
        const like = q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
        rows = d.rawDb.query(`SELECT swid FROM player_identity
          WHERE username LIKE ? ESCAPE '\\' COLLATE NOCASE OR display_name LIKE ? ESCAPE '\\' COLLATE NOCASE
          ORDER BY display_name COLLATE NOCASE LIMIT 20`).all(like, like) as { swid: string }[];
      }
      const players = rows.map((r) => identity(d, r.swid)).filter((p) => p !== null)
        .map((p) => ({ swid: p!.swid, username: p!.username, displayName: p!.displayName, role: p!.role }));
      return { status: 200, json: { players } };
    },
  },

  "/player/profile": {
    method: "POST", action: "players.view",
    run(body, d) {
      if (!isSwid(body?.swid)) return bad("swid required");
      const who = identity(d, body.swid);
      if (!who) return notFound;
      const count = (q: string) => (d.rawDb.query(q).get(body.swid) as { n: number }).n;
      const colourRow = d.rawDb.query("SELECT profile_colour AS colour FROM players WHERE username = ?").get(who.username) as { colour: number | null } | null;
      const versions = d.avatarImages.avatarVersions(body.swid, colourRow?.colour);
      return {
        status: 200,
        json: {
          ...who,
          avatarImageVersion: versions.image,
          avatarThumbVersion: versions.thumb,
          ban: d.mod.isBanned(body.swid),
          mute: d.mod.activeMute(body.swid),
          counts: {
            reportsOpen: count("SELECT COUNT(*) AS n FROM mix_reports WHERE reported_swid = ? AND status = 'open'"),
            reportsTotal: count("SELECT COUNT(*) AS n FROM mix_reports WHERE reported_swid = ?"),
            sanctions: count("SELECT COUNT(*) AS n FROM mix_sanctions WHERE swid = ?"),
          },
        },
      };
    },
  },

  "/player/history": {
    method: "POST", action: "players.view",
    run(body, d) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (!identity(d, body.swid)) return notFound;
      const all = (q: string) => d.rawDb.query(`${q} LIMIT ${LIMIT}`).all(body.swid);
      return {
        status: 200,
        json: {
          sanctions: all("SELECT id, type, level, moderator, reason, created_at FROM mix_sanctions WHERE swid = ? ORDER BY id DESC"),
          bans: all("SELECT rowid, kind, until, set_by, reason, created_at, lifted_at, lifted_by FROM mix_bans WHERE swid = ? ORDER BY rowid DESC"),
          mutes: all("SELECT id, until, set_by, set_by_rank, reason, created_at, lifted_at, lifted_by FROM moderation_mutes WHERE swid = ? ORDER BY id DESC"),
          reportsAgainst: all("SELECT id, reporter_swid, reason, source, status, created_at, resolved_by, resolution FROM mix_reports WHERE reported_swid = ? ORDER BY id DESC"),
          reportsBy: all("SELECT id, reported_swid, reason, source, status, created_at FROM mix_reports WHERE reporter_swid = ? ORDER BY id DESC"),
        },
      };
    },
  },

  // The player directory (all players, filterable/sortable/paged).
  "/players/directory": {
    method: "POST", action: "players.view",
    run: (body, d) => ({ status: 200, json: directoryPage(d, body) }),
  },

  // Every moderator and admin account, online or not, for the panel's Staff
  // page. Filtered on the effective role, so STAFF_ADMINS accounts are in
  // even when players.role says otherwise.
  "/players/staff": {
    method: "POST", action: "staff.view",
    run(_body, d) {
      const rows = d.rawDb.query(`SELECT pi.swid, pi.username, p.role FROM player_identity pi
        LEFT JOIN players p ON p.username = pi.username ORDER BY pi.username COLLATE NOCASE`).all() as
        { swid: string; username: string; role: string | null }[];
      const players = rows.map((r) => ({ swid: r.swid, username: r.username, role: d.effectiveRole(r.username, r.role) }))
        .filter((p) => p.role === "admin" || p.role === "moderator");
      return { status: 200, json: { players } };
    },
  },

  // CPI + Mix sessions (player-admin.ts). A Mix session id is
  // shown to admins/owners only, and stripped here (not just hidden by the
  // panel) for moderators.
  "/players/sessions": {
    method: "POST", action: "players.view",
    run(_body, d, actor) {
      const cpi = listCpiSessions(d);
      const mix = listMixSessions(d);
      const rows = actor.role === "moderator"
        ? mix.rows.map((r: any) => { const { sessionId: _sessionId, ...rest } = r; return rest; })
        : mix.rows;
      return { status: 200, json: { cpi, mix: { available: mix.available, rows } } };
    },
  },

  // Client versions for the panel's live Home cards: the panel already has
  // the online swids from the game server; this answers each one's active
  // session client_version from player_sessions (rooms are split by client
  // version, so a room's occupants can carry more than one).
  "/players/versions": {
    method: "POST", action: "players.view",
    run(body, d) {
      const raw = Array.isArray(body?.swids) ? body.swids : [];
      const versions: Record<string, string> = {};
      for (const swid of [...new Set(raw.filter(isSwid))].slice(0, 2000)) {
        const row = d.getActiveSessionBySwid(swid) as { client_version?: unknown } | null;
        if (typeof row?.client_version === "string" && row.client_version) versions[swid] = row.client_version;
      }
      return { status: 200, json: { versions } };
    },
  },

  // Avatar versions for a batch of swids (the panel's online list joins
  // these onto the game server's /online rows to show penguin pictures).
  // Only swids with a current picture get an entry.
  "/players/avatars": {
    method: "POST", action: "players.view",
    run(body, d) {
      const raw = Array.isArray(body?.swids) ? body.swids : [];
      const avatars: Record<string, { image: number | null; thumb: number | null }> = {};
      for (const swid of [...new Set(raw.filter(isSwid))].slice(0, 2000)) {
        const colourRow = d.rawDb.query("SELECT p.profile_colour AS colour FROM players p JOIN player_identity i ON p.username = i.username WHERE i.swid = ?").get(swid) as { colour: number | null } | null;
        const versions = d.avatarImages.avatarVersions(swid, colourRow?.colour);
        if (versions.image || versions.thumb) avatars[swid] = { image: versions.image, thumb: versions.thumb };
      }
      return { status: 200, json: { avatars } };
    },
  },

  // A player's penguin picture as base64 (the signed listener is JSON-only,
  // so the panel route decodes it and serves image/png). Same choice as the
  // dashboard's avatar routes: a thumb under 1024 bytes counts as a
  // placeholder, so the full picture is preferred/falls back.
  "/player/avatar": {
    method: "POST", action: "players.view",
    run(body, d) {
      if (!isSwid(body?.swid)) return bad("swid required");
      const who = d.getPlayerIdentityAndRole(body.swid);
      if (!who) return notFound;
      const wantThumb = body?.thumb === true || body?.thumb === 1 || body?.thumb === "1";
      const rawThumb = d.avatarImages.currentAvatarThumb(body.swid, who.username);
      const thumbImg = rawThumb && rawThumb.png.byteLength >= 1024 ? rawThumb : null;
      const fullImg = d.avatarImages.currentAvatarImage(body.swid, who.username);
      const image = wantThumb ? (thumbImg ?? fullImg) : (fullImg ?? thumbImg);
      if (!image) return { status: 404, json: { error: "no penguin picture yet" } };
      return {
        status: 200,
        json: { pngBase64: Buffer.from(image.png).toString("base64"), colour: image.colour, updatedAt: image.updatedAt },
      };
    },
  },

  // The player editor (panel action players.edit). Every operation resolves
  // its target from the swid here, and the privileged ones re-check the
  // signed actor's role, so a panel bug can't widen them.
  "/player/admin-payload": {
    method: "POST", action: "players.edit",
    run(body, d) {
      if (!isSwid(body?.swid)) return bad("swid required");
      const t = adminTarget(d, body.swid);
      return t ? { status: 200, json: { user: t.u } } : notFound;
    },
  },

  "/player/edit": {
    method: "POST", action: "players.edit",
    run(body, d, actor) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (!body?.changes || typeof body.changes !== "object" || Array.isArray(body.changes)) return bad("changes required");
      const t = adminTarget(d, body.swid);
      if (!t) return notFound;
      const r = applyProfileEdits(d, t.swid, t.username, body.changes, actor.role !== "moderator");
      return r.ok ? { status: 200, json: { username: r.username } } : { status: r.status, json: { error: r.error } };
    },
  },

  "/player/role": {
    method: "POST", action: "players.edit",
    run(body, d, actor) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (actor.role === "moderator") return ADMIN_ONLY;
      const t = adminTarget(d, body.swid);
      if (!t) return notFound;
      const actorSwid = typeof body?.actorSwid === "string" ? body.actorSwid : null;
      return opReply(changePlayerRole(d, actorSwid, t, body?.role, actor.email));
    },
  },

  "/player/quest": {
    method: "POST", action: "players.edit",
    run(body, d, actor) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (actor.role === "moderator") return ADMIN_ONLY;
      const t = adminTarget(d, body.swid);
      if (!t) return notFound;
      if (String(body?.op) === "remove") return opReply(removePlayerQuest(d, t, body?.quest, actor.email));
      const r = applyProfileEdits(d, t.swid, t.username, { completeQuest: body?.quest }, true);
      return r.ok ? { status: 200, json: { message: "" } } : { status: r.status, json: { error: r.error } };
    },
  },

  // A whole exported data file is far over the listener's 64 KB default cap.
  "/player/import": {
    method: "POST", action: "players.edit", maxBody: 18 * 1024 * 1024,
    run(body, d, actor) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (actor.role === "moderator") return ADMIN_ONLY;
      const t = adminTarget(d, body.swid);
      if (!t) return notFound;
      const content = typeof body?.content === "string" ? body.content : "";
      return opReply(importIntoPlayer(d, t, content, actor.email));
    },
  },

  "/player/delete": {
    method: "POST", action: "players.edit",
    run(body, d, actor) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (actor.role === "moderator") return ADMIN_ONLY;
      const t = adminTarget(d, body.swid);
      if (!t) return notFound;
      const actorSwid = typeof body?.actorSwid === "string" ? body.actorSwid : null;
      return opReply(deletePlayer(d, actorSwid, t, actor.email));
    },
  },

  "/player/password": {
    method: "POST", action: "players.edit",
    async run(body, d, actor) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (actor.role === "moderator") return ADMIN_ONLY;
      const t = adminTarget(d, body.swid);
      if (!t) return notFound;
      const pw = typeof body?.password === "string" ? body.password : "";
      if (pw.length < d.passwords.MIN_PASSWORD || pw.length > d.passwords.MAX_PASSWORD) {
        return bad(`The password must be ${d.passwords.MIN_PASSWORD} to ${d.passwords.MAX_PASSWORD} characters.`);
      }
      const hash = await d.passwords.hashPassword(pw);
      // Same as a self-service change: end the game and Mix sessions too.
      // All three writes on this connection, so the transaction is atomic
      // (splitting them across connections deadlocks on the write lock).
      d.rawDb.transaction(() => {
        d.rawDb.query("UPDATE player_identity SET password_hash = ? WHERE swid = ?").run(hash, t.swid);
        d.rawDb.query("DELETE FROM guest_controller_tokens WHERE swid = ?").run(t.swid);
        d.rawDb.query("DELETE FROM mix_user_sessions WHERE swid = ?").run(t.swid);
      })();
      return { status: 200, json: { ok: true } };
    },
  },

  "/player/export": {
    method: "POST", action: "players.edit",
    run(body, d, actor) {
      if (!isSwid(body?.swid)) return bad("swid required");
      if (actor.role === "moderator") return ADMIN_ONLY;
      const t = adminTarget(d, body.swid);
      if (!t) return notFound;
      try {
        return { status: 200, json: { content: d.playerData.exportPlayerData(t.username) } };
      } catch (err) {
        console.error(`[ADMIN] export failed: ${(err as Error).message}`);
        return { status: 500, json: { error: "Failed to export data." } };
      }
    },
  },

  "/stats": {
    method: "GET", action: "dashboard.view",
    run(_body, d) {
      const now = new Date().toISOString();
      const n = (q: string, ...a: string[]) => (d.rawDb.query(q).get(...a) as { n: number }).n;
      return {
        status: 200,
        json: {
          openReports: n("SELECT COUNT(*) AS n FROM mix_reports WHERE status = 'open'"),
          activeMutes: n("SELECT COUNT(DISTINCT swid) AS n FROM moderation_mutes WHERE lifted_at IS NULL AND until > ?", now),
          activeBans: n("SELECT COUNT(DISTINCT swid) AS n FROM mix_bans WHERE lifted_at IS NULL AND (until IS NULL OR until > ?)", now),
        },
      };
    },
  },
};