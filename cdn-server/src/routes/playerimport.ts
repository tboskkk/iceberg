/**
 * Player import tool
 *
 * GET /tools/v1/playerdata/
 *   A page: choose a PlayerData.json, it converts, then asks where to save the .sql.
 *
 * POST /tools/v1/playerdata/sql[?swid={...}]
 *   Body: a PlayerData.json export (Content-Type: application/json, up to 10 MB).
 *   Returns: a .sql script (download) that loads that player into the
 *   main.sql tables. Nothing is written to the database; run the script
 *   yourself with `sqlite3 -bail cpi_data.db < player.sql`.
 *
 *   swid: the swid to give the player if they are new. Without it a fresh
 *   one is made. An existing player keeps their swid either way.
 *
 * Local requests only (127.0.0.1 / ::1, through TRUST_PROXY when set).
 */

import express from "express";
import { clientAddress } from "../utils/rateLimit.ts";
import { playerDataToSql, parsePlayerDataJson, PlayerDataError } from "../services/playerDataToSql.ts";

const router = express.Router();

export const PLAYER_IMPORT_PATH = "/tools/v1/playerdata";

const LOOPBACK = new Set(["127.0.0.1", "::1"]);

// GET page: pick a PlayerData.json, convert it with the POST below, then save
// the .sql where you choose (Save dialog in Chrome/Edge; other browsers download).
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Player Import</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 640px; margin: 40px auto; padding: 0 16px; background: #f6f7f9; color: #1d2330; }
  h1 { font-size: 20px; } .card { background: #fff; border: 1px solid #dde1e7; border-radius: 8px; padding: 20px; }
  button { font: inherit; padding: 8px 16px; border-radius: 6px; border: 0; background: #2563eb; color: #fff; cursor: pointer; }
  button:disabled { background: #9db4e8; cursor: default; }
  label { display: block; margin-bottom: 6px; font-weight: 600; } input[type=text] { width: 100%; box-sizing: border-box; padding: 6px; font: inherit; }
  .row { margin-bottom: 16px; } #status { white-space: pre-wrap; margin-top: 16px; } .err { color: #b91c1c; }
</style></head><body>
<h1>PlayerData.json &rarr; SQLite</h1>
<div class="card">
  <div class="row"><label for="file">PlayerData.json</label><input id="file" type="file" accept=".json,application/json"></div>
  <div class="row"><label for="swid">Swid for a new player (optional)</label><input id="swid" type="text" placeholder="{XXXXXXXX-XXXX-...}"></div>
  <button id="go" disabled>Convert and save .sql</button>
  <div id="status"></div>
</div>
<script>
const $ = (id) => document.getElementById(id);
const status = (text, err) => { $("status").textContent = text; $("status").className = err ? "err" : ""; };
$("file").onchange = () => { $("go").disabled = !$("file").files.length; status(""); };
$("go").onclick = async () => {
  const file = $("file").files[0];
  $("go").disabled = true;
  status("Converting...");
  try {
    const swid = $("swid").value.trim();
    const res = await fetch("sql" + (swid ? "?swid=" + encodeURIComponent(swid) : ""), { method: "POST", body: await file.text() });
    if (!res.ok) { let e; try { e = (await res.json()).error; } catch { e = res.statusText; } throw new Error(e); }
    const sql = await res.text();
    const name = (/filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "") || [, "player.sql"])[1];
    let saved = name;
    if (window.showSaveFilePicker) {
      let handle;
      try { handle = await showSaveFilePicker({ suggestedName: name, types: [{ description: "SQLite script", accept: { "application/sql": [".sql"] } }] }); }
      catch (e) { if (e.name === "AbortError") { status("Save cancelled."); return; } throw e; }
      const w = await handle.createWritable(); await w.write(sql); await w.close();
      saved = handle.name;
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([sql], { type: "application/sql" })); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
    const skipped = res.headers.get("X-Skipped-Sections"), notes = res.headers.get("X-Import-Notes");
    status("Saved " + saved + " (swid " + res.headers.get("X-Player-Swid") + ")" +
      (notes ? "\\nNote: " + notes : "") + (skipped ? "\\nNot imported (no table): " + skipped : "") +
      "\\n\\nLoad it with the server stopped:  sqlite3 -bail cpi_data.db < " + saved);
  } catch (e) { status("Error: " + e.message, true); }
  finally { $("go").disabled = false; }
};
</script></body></html>`;

router.get(PLAYER_IMPORT_PATH, (req, res) => {
    if (!LOOPBACK.has(clientAddress(req))) return res.status(403).json({ error: "local requests only" });
    // Relative fetch("sql") needs the trailing slash.
    if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(PLAYER_IMPORT_PATH + "/");
    res.type("html").send(PAGE);
});

router.post(`${PLAYER_IMPORT_PATH}/sql`, (req, res) => {
    if (!LOOPBACK.has(clientAddress(req))) return res.status(403).json({ error: "local requests only" });

    const swid = typeof req.query.swid === "string" && req.query.swid !== "" ? req.query.swid : undefined;
    if (typeof req.body !== "string" || req.body === "") return res.status(400).json({ error: "send the PlayerData.json file as the body" });
    try {
        const result = playerDataToSql(parsePlayerDataJson(req.body), { swid });
        const file = result.username.replace(/[^A-Za-z0-9_.-]/g, "_") + ".sql";
        console.log(`[PLAYER IMPORT] ${result.username}: ${Object.values(result.counts).reduce((a, b) => a + b, 0)} rows` +
            (result.skipped.length ? `, skipped ${result.skipped.join(", ")}` : "") +
            (result.notes.length ? `; ${result.notes.join("; ")}` : ""));
        res.set({
            "Content-Type": "application/sql; charset=utf-8",
            "Content-Disposition": `attachment; filename="${file}"`,
            "X-Player-Swid": result.swid,
            "X-Skipped-Sections": result.skipped.join("; "),
            "X-Import-Notes": result.notes.join("; "),
        });
        return res.send(result.sql);
    } catch (err) {
        if (err instanceof PlayerDataError) return res.status(400).json({ error: err.message });
        throw err;
    }
});

export default router;
