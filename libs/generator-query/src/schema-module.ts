import { Result } from "effect";

import { generatedFileHeader } from "@uncutsql/core";
import type { CodegenError } from "@uncutsql/core";
import { printNode, renderValueTypes } from "@uncutsql/typescript";

import type { GraphSchema, GraphTypes } from "./graph.ts";

/** The names the module declares besides the mapper's types. */
const reserved = ["Columns", "GraphSchema", "graph", "schema"];

const key = (name: string) => JSON.stringify(name);

/**
 * A TypeScript module that exports the schema as a literal, the input `database(schema)` checks
 * its definitions against, with the TypeScript type of each column read with a representation
 * (`Columns`, carried by the type of `schema` alone): `Brand` and the mapper's named types are
 * declared beside it, so `@uncutsql/query` takes the types as they are and never builds them.
 * `uncutsql codegen` writes it with the generator of `@uncutsql/generator-query`.
 */
export const renderGraphSchemaModule = (
  graph: { readonly schema: GraphSchema; readonly types: GraphTypes },
  importFrom = "@uncutsql/query",
): Result.Result<string, CodegenError> => {
  const { schema, types } = graph;
  const header = [
    generatedFileHeader,
    `import type { GraphSchema } from ${JSON.stringify(importFrom)};`,
    "",
  ];
  const literal = JSON.stringify(schema, null, 2);
  if (types.columns.length === 0) {
    return Result.succeed(
      [...header, `export const schema = ${literal} as const satisfies GraphSchema;`, ""].join(
        "\n",
      ),
    );
  }
  return Result.map(
    renderValueTypes(
      types.namedTypes,
      types.columns.map(({ value }) => value),
      types.brand,
      reserved,
    ),
    (rendered) => {
      const values = rendered.values.map(printNode);
      const tables = new Map<string, string[]>();
      types.columns.forEach(({ column, table }, index) => {
        tables.set(table, [
          ...(tables.get(table) ?? []),
          `    readonly ${key(column)}: ${values[index]!};`,
        ]);
      });
      const declarations = [...rendered.imports, ...rendered.brand, ...rendered.namedTypes].map(
        printNode,
      );
      return [
        ...header,
        ...declarations.flatMap((declaration) => [declaration, ""]),
        "/** The TypeScript type of each column read with a representation, as the mapper gives it. */",
        "export type Columns = {",
        ...[...tables].flatMap(([table, columns]) => [
          `  readonly ${key(table)}: {`,
          ...columns,
          "  };",
        ]),
        "};",
        "",
        `const graph = ${literal} as const satisfies GraphSchema;`,
        "",
        'export const schema: typeof graph & { readonly "~columns"?: Columns } = graph;',
        "",
      ].join("\n");
    },
  );
};
