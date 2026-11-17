// Penguin colour: the client reads profile.colour as an id into its avatar
// colour list (AvatarColors.json, ids 0-47) and paints an unknown id in a
// random colour, so a penguin whose colour was never chosen changed colour on
// every screen. New players start on id 0 (teal), a saved colour outside the
// list reads back as 0, and the profile route refuses one that isn't an id.
import { Database } from "bun:sqlite";
import { startWebApi, makeChecker } from "./lib/harness.ts";
import { createPlayer } from "./lib/mix-client.ts";

const { check, finish } = makeChecker();
const api = await startWebApi({ env: { ALLOW_SWID_AUTH: "1" } });
const auth = (swid: string) => ({ Authorization: "Basic " + btoa(`${swid}:x`) });
const call = async (swid: string, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${api.base}${path}`, {
    method, headers: { "Content-Type": "application/json", ...auth(swid) }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json };
};
const colourOf = async (swid: string) => (await call(swid, "GET", "/player/v1/")).json?.profile?.colour;

try {
  await createPlayer(api.base, api.dbPath, "{colour-new}", "ColourNew");
  check(await colourOf("{colour-new}") === 0, `a new player's colour is id 0 (${await colourOf("{colour-new}")})`);

  let r = await call("{colour-new}", "POST", "/player/v1/profile", { colour: 12 });
  check(r.status === 200 && r.json?.data?.colour === 12, `a colour id in the list is saved (${r.status}, ${JSON.stringify(r.json?.data)})`);
  check(await colourOf("{colour-new}") === 12, "and read back");
  r = await call("{colour-new}", "POST", "/player/v1/profile", { colour: 47 });
  check(r.status === 200 && await colourOf("{colour-new}") === 47, "the last id (47) is saved");
  r = await call("{colour-new}", "POST", "/player/v1/profile", { colour: 0 });
  check(r.status === 200 && await colourOf("{colour-new}") === 0, "id 0 is saved (not treated as missing)");

  for (const [label, colour] of [["48", 48], ["-1", -1], ["3235500", 3235500], ["1.5", 1.5], ["a string", "3"], ["null", null], ["an object", { a: 1 }]] as [string, unknown][]) {
    await call("{colour-new}", "POST", "/player/v1/profile", { colour: 5 });
    r = await call("{colour-new}", "POST", "/player/v1/profile", { colour });
    check(r.status === 400 && await colourOf("{colour-new}") === 5, `colour ${label} is refused with 400 and the saved colour stays (${r.status})`);
  }
  r = await call("{colour-new}", "POST", "/player/v1/profile", {});
  check(r.status === 200 && await colourOf("{colour-new}") === 5, `a profile without a colour keeps the saved one (${r.status})`);

  // A row saved before the fix, with the old default.
  await createPlayer(api.base, api.dbPath, "{colour-old}", "ColourOld");
  const sql = new Database(api.dbPath);
  sql.run("UPDATE players SET profile_colour = 3235500 WHERE username = (SELECT username FROM player_identity WHERE swid = '{colour-old}')");
  const raw = sql.query("SELECT profile_colour AS c FROM players WHERE profile_colour = 3235500").get() as { c: number } | null;
  sql.close();
  check(raw?.c === 3235500, "(an old row with colour 3235500 is in the database)");
  check(await colourOf("{colour-old}") === 0, `a saved colour outside the list reads back as id 0 (${await colourOf("{colour-old}")})`);
} finally {
  await api.stop();
}
finish();
