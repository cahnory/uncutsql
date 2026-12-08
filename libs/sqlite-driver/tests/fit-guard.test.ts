// The fit guard answers of ADR 0049 Decision 2 on the bundled `node:sqlite`.
import { fitGuardConformance } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

fitGuardConformance({ ...nodeSqliteProfile, name: "node:sqlite" });
