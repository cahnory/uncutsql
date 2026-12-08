// The fit differential tests of ADR 0048 Decision 9 on the bundled `node:sqlite`.
import { fitDifferential } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

fitDifferential({ ...nodeSqliteProfile, name: "node:sqlite" });
