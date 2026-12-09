// The SQLite fit guard answers of ADR 0049 Decision 2 on the pinned libSQL engine.
// Skipped under UNCUTSQL_LIBSQL=off.
import { Effect } from "effect";

import { nativeEngine } from "@uncutsql/libsql/native-testing";
import { fitGuardConformance } from "@uncutsql/sqlite/conformance";

import { connector } from "../../src/profile.ts";

fitGuardConformance({
  connector: (target, access) => Effect.runSync(connector(target, access)),
  name: "libSQL",
  skip: nativeEngine().skip,
});
