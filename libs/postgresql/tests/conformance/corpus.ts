// The PostgreSQL schema corpus shared by the model, native and coexistence checks (ADR 0008
// Decision 3). Exported in development only as `@uncutsql/postgresql/conformance`.
import { globSync, readFileSync } from "node:fs";

import type { SchemaFixture } from "@uncutsql/conformance";

const valid = new URL("../fixtures/schema/valid/", import.meta.url);

/**
 * `tests/fixtures/schema/valid/*.sql`, without the files that declare a sequence or a function: migrations
 * (PGA-03-7, PGA-06-6) and the driver (PGA-03-8, PGA-06-7) do not handle them yet.
 */
export const schemas: readonly SchemaFixture[] = globSync("*.sql", { cwd: valid })
  .toSorted()
  .filter(
    (file) =>
      !/CREATE SEQUENCE|serial|CREATE (OR REPLACE )?FUNCTION/i.test(
        readFileSync(new URL(file, valid), "utf8"),
      ),
  )
  .map((file) => ({
    file: `tests/fixtures/schema/valid/${file}`,
    text: readFileSync(new URL(file, valid), "utf8"),
  }));
