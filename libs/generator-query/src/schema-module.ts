import { Result } from "effect";

import { generatedFileHeader } from "@uncutsql/core";
import type { CodegenError } from "@uncutsql/core";
import { printNode, renderValueTypes } from "@uncutsql/typescript";

import type { GraphSchema, GraphTypes } from "./graph.ts";

/** The fragment types of `@uncutsql/query`, bound to the schema: name, then their parameters. */
const fragments: readonly (readonly [name: string, params: string, args: string, doc: string])[] = [
  ["TableName", "", "", "The tables of the schema, by name."],
  [
    "SelectOf",
    "<T extends TableName, Parent extends TableName = never>",
    "T, Parent",
    "The `select` of a node on `T`. `Parent`: the table of the row the node is read under, for `..`.",
  ],
  [
    "WhereOf",
    "<T extends TableName, Parent extends TableName = never>",
    "T, Parent",
    "A `where` on the rows of `T`.",
  ],
  ["ValuesOf", "<T extends TableName>", "T", "A row of the `values` of a create of `T`."],
  [
    "SourceValuesOf",
    "<T extends TableName>",
    "T",
    "The `values` of a create of `T` from a source: any path of the source is accepted.",
  ],
  ["SetOf", "<T extends TableName>", "T", "The `set` of an update of `T`."],
  [
    "RowOfSelect",
    "<T extends TableName, Sel, Parent extends TableName = never>",
    "T, Sel, Parent",
    "The row a `select` of `T` gives, the `select` written `as const`.",
  ],
  [
    "RowOfTable",
    "<T extends TableName>",
    "T",
    "A row of `T` with all its columns, as a query reads them.",
  ],
  [
    "ParamsOfSelect",
    "<T extends TableName, Sel, Parent extends TableName = never>",
    "T, Sel, Parent",
    "The params a `select` of `T` takes.",
  ],
  [
    "ParamsOfWhere",
    "<T extends TableName, W, Parent extends TableName = never>",
    "T, W, Parent",
    "The params a `where` on `T` takes.",
  ],
  [
    "ParamsOfValues",
    "<T extends TableName, V>",
    "T, V",
    "The params a row of the `values` of a create of `T` takes.",
  ],
  [
    "ParamsOfSet",
    "<T extends TableName, S>",
    "T, S",
    "The params the `set` of an update of `T` takes.",
  ],
];

/** The names the module declares besides the mapper's types. */
const reserved = [
  "Columns",
  "Query",
  "Schema",
  "graph",
  "schema",
  ...fragments.map(([name]) => name),
];

/**
 * The fragment types bound to the schema, so that an application writes `SelectOf<"users">`. They
 * read the schema alone, not the targets `database(schema, options)` is given: the module leaves
 * creating the database to the application.
 */
const fragmentTypes = [
  "/** The schema, as the fragment types of `@uncutsql/query` read it. */",
  "type Schema = { readonly schema: typeof schema };",
  "",
  ...fragments.flatMap(([name, params, args, doc]) => [
    `/** ${doc} */`,
    `export type ${name}${params} = Query.${name}<Schema${args === "" ? "" : `, ${args}`}>;`,
    "",
  ]),
];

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
    `import type * as Query from ${JSON.stringify(importFrom)};`,
    "",
  ];
  const literal = JSON.stringify(schema, null, 2);
  if (types.columns.length === 0) {
    return Result.succeed(
      [
        ...header,
        `export const schema = ${literal} as const satisfies Query.GraphSchema;`,
        "",
        ...fragmentTypes,
      ].join("\n"),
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
        `const graph = ${literal} as const satisfies Query.GraphSchema;`,
        "",
        'export const schema: typeof graph & { readonly "~columns"?: Columns } = graph;',
        "",
        ...fragmentTypes,
      ].join("\n");
    },
  );
};
