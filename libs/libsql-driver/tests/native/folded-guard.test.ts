// The SQLite probes of ADR 0049 Decision 5 on the pinned libSQL engine and its script runner.
// Skipped under UNCUTSQL_LIBSQL=off.
import { Effect } from "effect";

import { nativeEngine } from "@uncutsql/libsql/native-testing";
import { foldedGuardProbes } from "@uncutsql/sqlite/conformance";

import { connector } from "../../src/profile.ts";
import { runScriptBody } from "../../src/script.ts";

foldedGuardProbes({
  connector: (target, access) => Effect.runSync(connector(target, access)),
  name: "libSQL",
  runScriptBody: (connection, sql, historyName) =>
    Effect.runSync(runScriptBody(connection, sql, historyName)),
  skip: nativeEngine().skip,
});
