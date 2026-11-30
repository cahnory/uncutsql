// The PostgreSQL schema corpus shared by the model, native and coexistence checks (ADR 0008
// Decision 3). Exported in development only as `@uncutsql/postgresql/conformance`.
import { globSync, readFileSync } from "node:fs";

import type { SchemaFixture } from "@uncutsql/conformance";

const valid = new URL("../fixtures/schema/valid/", import.meta.url);

/** `tests/fixtures/schema/valid/*.sql`. */
export const schemas: readonly SchemaFixture[] = globSync("*.sql", { cwd: valid })
  .toSorted()
  .map((file) => ({
    file: `tests/fixtures/schema/valid/${file}`,
    text: readFileSync(new URL(file, valid), "utf8"),
  }));
