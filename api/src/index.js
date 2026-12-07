"use strict";

// API entrypoint for Docker (`CMD ["node", "src/index.js"]`) and `npm start`.
// Builds the app via createApp/defaultAuth: with MYSQL_HOST set the
// DB-backed auth/server/job/connect stores are used, otherwise hermetic
// in-memory stores. The transport is selected in the app factory from
// WEBPUBSUB_* env (real Web PubSub when configured, hermetic memory
// fallback, fail-fast boot when the Web PubSub path is selected but
// unconfigured). Listens on PORT (default 3000).

const { createApp } = require("./app");

async function main() {
  const app = createApp();
    // Task 4: never serve requests as unconfigured when a healthy snapshot
    // exists in MySQL — wait for the boot restore first. Restore never
    // throws (missing row / down DB boots unconfigured instead of crashing).
    if (app.setup && typeof app.setup.restored !== "undefined") {
      await app.setup.restored;
    }
  const port = Number(process.env.PORT || 3000);
  const url = await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`hyperv-portal-api listening on ${url} (PORT=${port})`);
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => {
    shutdown().catch(() => process.exit(1));
  });
  process.on("SIGINT", () => {
    shutdown().catch(() => process.exit(1));
  });
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`api failed to start: ${err && err.message}`);
    process.exit(1);
  });
}

module.exports = { main };
