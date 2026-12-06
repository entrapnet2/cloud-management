// Test runner: executes every *.spec.ts in this directory. Extra CLI args
// (e.g. `npm test -- servers.spec.ts`) are accepted and ignored so the
// brief's exact command works verbatim.
await import("./servers.spec.ts");
await import("./power.spec.ts");
await import("./connect.spec.ts");
await import("./setup.spec.ts");
