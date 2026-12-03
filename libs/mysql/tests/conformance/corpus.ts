// The MySQL schema corpus shared by the model and native checks (ADR 0009 Decision 8). Exported
// in development only as `@uncutsql/mysql/conformance`.
import { globSync, readFileSync } from "node:fs";

import { scriptPairs } from "@uncutsql/conformance";
import type { SchemaFixture, ScriptPair } from "@uncutsql/conformance";

const valid = new URL("../fixtures/schema/valid/", import.meta.url);

/** `tests/fixtures/schema/valid/*.sql`. */
export const schemas: readonly SchemaFixture[] = globSync("*.sql", { cwd: valid })
  .toSorted()
  .map((file) => ({
    file: `tests/fixtures/schema/valid/${file}`,
    text: readFileSync(new URL(file, valid), "utf8"),
  }));

/** Pairs that replay to equal structures (ADR 0036 Decision 8), also run by derived targets. */
export const equivalences: readonly ScriptPair[] = scriptPairs(
  new URL("../fixtures/equivalence/", import.meta.url),
);

/** Pairs that replay to different structures. */
export const differences: readonly ScriptPair[] = scriptPairs(
  new URL("../fixtures/difference/", import.meta.url),
);
