// The SQLite fit differential tests of ADR 0048 Decision 9 on the pinned libSQL engine.
// Skipped under UNCUTSQL_LIBSQL=off.
import { Effect } from "effect";

import { nativeEngine } from "@uncutsql/libsql/native-testing";
import { fitDifferential } from "@uncutsql/sqlite/conformance";

import { connector } from "../../src/profile.ts";

fitDifferential({
  connector: (target, access) => Effect.runSync(connector(target, access)),
  name: "libSQL",
  skip: nativeEngine().skip,
});
