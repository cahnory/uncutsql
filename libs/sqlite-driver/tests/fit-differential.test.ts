// The fit differential tests of ADR 0048 Decision 9 on the bundled `node:sqlite`.
import { Effect } from "effect";

import { fitDifferential } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

fitDifferential({
  connector: (target, access) => Effect.runSync(nodeSqliteProfile.connector(target, access)),
  name: "node:sqlite",
});
