"use strict";

// SEA/bundle entry point: calls main() unconditionally. This file exists
// because `require.main === module` cannot be trusted inside the esbuild
// bundle — see the note on main() in ./agent.js. `node src/agent.js`
// keeps working for from-source runs (npm start, manual host runs).
void require("./agent").main();
