// The folded guard probes of ADR 0049 Decision 5 (DMG-16-1) on the bundled `node:sqlite`.
import { Effect } from "effect";

import { foldedGuardProbes } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

foldedGuardProbes({
  connector: (target, access) => Effect.runSync(nodeSqliteProfile.connector(target, access)),
  name: "node:sqlite",
  runScriptBody: (connection, sql, historyName) =>
    Effect.runSync(nodeSqliteProfile.runScriptBody(connection, sql, historyName)),
});
