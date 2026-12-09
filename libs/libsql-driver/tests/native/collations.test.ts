// The SQLite collation probes of ADR 0048 D5 on the pinned libSQL engine.
// Skipped under UNCUTSQL_LIBSQL=off.
import { nativeEngine } from "@uncutsql/libsql/native-testing";
import { collationProbes } from "@uncutsql/sqlite/conformance";

import { connector } from "../../src/profile.ts";

collationProbes({ connector, name: "libSQL", skip: nativeEngine().skip });
