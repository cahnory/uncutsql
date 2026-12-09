// The folded guard probes of ADR 0049 Decision 5 (DMG-16-1) on the bundled `node:sqlite`.
import { foldedGuardProbes } from "@uncutsql/sqlite/conformance";

import { nodeSqliteProfile } from "../src/index.ts";

foldedGuardProbes({ ...nodeSqliteProfile, name: "node:sqlite" });
