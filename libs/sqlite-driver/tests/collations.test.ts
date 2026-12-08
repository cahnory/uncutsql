// The collation probes of ADR 0048 D5 (DMG-16-8) on the bundled `node:sqlite`.
import { collationProbes } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

collationProbes({ ...nodeSqliteProfile, name: "node:sqlite" });
