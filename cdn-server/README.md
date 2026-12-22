# cdn-server

The GoogleStorage sort of recreation more like mockedup for CPI and DisneyMix 
This server is seperated from web-api due conflict issues between the apis

It owns both CDNs:

- **Disney Mix (`cpipe`)**: `src/routes/cpipe.ts` + the static bundle tree in
  `www/mix/cpipe/`, served by `easycdn.ts`.
- **CPI island CDN**: the boot files (`/__mapping_cpremix_prod.json`,
  `/manifests/cpipe.<H1>.json`, `/cdn.disney.io/...`) in `src/routes/cdn.ts`,
  backed by `src/services/cdnManifest.ts` / `cdnReleases.ts` / `cdnConfig.ts`,
  the token-authenticated resumable uploads in `src/routes/cdnUpload.ts`, and
  the panel's `/cdn/*` admin routes (`src/admin/routes-cdn.ts`).

Its own state lives outside the game database: config rows and upload tokens
in `src/cdn.db` (`CDN_DB_PATH` moves it, see
`src/services/cdnDb.ts`), imported releases in `$CDN_RELEASES_DIR` (default
`data/cdn-releases`), panel-staged zips in `$CDN_STAGING_DIR`. Migrating an
existing install: `bun tools/cdn-migrate-config.ts` copies the settings keys
from the web API database, then point nginx's `/__mapping_cpremix_prod.json`,
`/manifests/`, `/cdn.disney.io/` and `/cdn-upload/` locations at this server.

A WebGL client downloads its content as `WebGL/` releases. If its page is on
another domain, list that page in `CORS_ORIGINS` (comma separated exact
origins, e.g. `https://play.example.com`), here and for the web API. The
upload routes never allow it.

The admin listener (signed panel calls) loads via the preload shim in
`src/admin/` (`BUN_OPTIONS=--preload=.../cdn-server/src/admin/index.ts`),
on `CDN_ADMIN_PORT` (default 8093).

```sh
bun install
bun start
```
