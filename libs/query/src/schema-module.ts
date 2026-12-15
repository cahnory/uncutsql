import { generatedFileHeader } from "@uncutsql/core";

import type { GraphSchema } from "./schema.ts";

/**
 * A TypeScript module that exports the schema as a literal, the input `database(schema)` types its
 * definitions from. `uncutsql codegen` writes it with the `generator` of `@uncutsql/query/codegen`.
 */
export const renderGraphSchemaModule = (
  schema: GraphSchema,
  importFrom = "@uncutsql/query",
): string =>
  [
    generatedFileHeader,
    `import type { GraphSchema } from ${JSON.stringify(importFrom)};`,
    "",
    `export const schema = ${JSON.stringify(schema, null, 2)} as const satisfies GraphSchema;`,
    "",
  ].join("\n");
