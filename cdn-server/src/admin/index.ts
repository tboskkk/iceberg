// Preload entry: bunfig.toml has preload = ["./src/admin/index.ts"]. Only a shim:
// every import that could fail (a missing or broken file, a half-finished
// deploy) happens inside the dynamic import, so a broken admin module is
// logged and the CDN server starts as plain iceberg.
try {
  await import("./main.ts");
} catch (err) {
  console.error(`[ADMIN] cdn-server module failed to start: ${(err as Error).message}`);
}

export {};