// The SQLite schema corpus shared by the model, native and coexistence checks (ADR 0008
// Decision 3). Exported in development only as `@uncutsql/sqlite/conformance`.
import { globSync, readFileSync } from "node:fs";

import { scriptPairs } from "@uncutsql/conformance";
import type { SchemaFixture, ScriptPair } from "@uncutsql/conformance";

/** The rule corpus of the SQLite grammar, and the helper that adds a grammar's own inputs. */
export { collationProbes } from "./collations.ts";
export { fitDifferential } from "./fit-differential.ts";
export { fitGuardConformance } from "./fit-guard.ts";
export { foldedGuardProbes } from "./folded-guard.ts";
export { extend, sqliteCorpus } from "./rules.ts";

const read = (base: URL, prefix: string): readonly SchemaFixture[] =>
  globSync("*.sql", { cwd: base })
    .toSorted()
    .map((file) => ({ file: `${prefix}${file}`, text: readFileSync(new URL(file, base), "utf8") }));

/** `tests/fixtures/schema/valid/*.sql`, then the demo's `apps/demo/examples/evolution/*.sql`. */
export const schemas: readonly SchemaFixture[] = [
  ...read(new URL("../fixtures/schema/valid/", import.meta.url), "tests/fixtures/schema/valid/"),
  ...read(
    new URL("../../../../apps/demo/examples/evolution/", import.meta.url),
    "apps/demo/examples/evolution/",
  ),
];

/** Pairs that replay to equal structures (ADR 0036 Decision 8), also run by derived targets. */
export const equivalences: readonly ScriptPair[] = scriptPairs(
  new URL("../fixtures/equivalence/", import.meta.url),
);

/** Pairs that replay to different structures. */
export const differences: readonly ScriptPair[] = scriptPairs(
  new URL("../fixtures/difference/", import.meta.url),
);
