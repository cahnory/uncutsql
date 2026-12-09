// The fit guard answers of ADR 0049 Decision 2 on the bundled `node:sqlite`.
import { Effect } from "effect";

import { fitGuardConformance } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

fitGuardConformance({
  connector: (target, access) => Effect.runSync(nodeSqliteProfile.connector(target, access)),
  name: "node:sqlite",
});
