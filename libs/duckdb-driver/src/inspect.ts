// Live introspection of ADR 0014 Decision 7 item 1: the connected database read from the
// `duckdb_*()` functions into the shape of `canonicalDatabaseSchema`. The driver never parses SQL
// (invariant 8): data types go through the dialect's `liveDataType`, and expressions are reduced
// to presence or to the columns the catalog reports.
import type { DuckDBConnection } from "@duckdb/node-api";
import { Effect } from "effect";

import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseIndex, DatabaseSchema, DatabaseTable } from "@uncutsql/core";
import { compareCodePoints, lowercaseAscii } from "@uncutsql/core/utils";
import { liveDataType } from "@uncutsql/duckdb";

import { current, notHistory, readRows } from "./catalog.ts";
import { DuckdbExecutionError } from "./error.ts";

type Row = Readonly<Record<string, unknown>>;

const unsupported = (kind: string, name: string, detail?: string) =>
  new DuckdbExecutionError({
    message: `Unsupported live schema object ${kind} ${name}${detail === undefined ? "" : ` (${detail})`}`,
  });

/**
 * The items of DuckDB's rendering of the `duckdb_indexes().expressions` list: bare, or `'…'` with
 * `\` escapes, separated by `, `.
 */
const listItems = (text: string): readonly string[] => {
  const items: string[] = [];
  const body = text.slice(1, -1);
  let index = 0;
  while (index < body.length) {
    let item = "";
    if (body[index] === "'") {
      index += 1;
      while (index < body.length && body[index] !== "'") {
        index += body[index] === "\\" ? 1 : 0;
        item += body[index];
        index += 1;
      }
      index += 1;
    } else {
      const end = body.indexOf(", ", index);
      item = body.slice(index, end < 0 ? body.length : end);
      index += item.length;
    }
    items.push(item);
    index += body.startsWith(", ", index) ? 2 : 0;
  }
  return items;
};

/** An index term: DuckDB renders expression terms in parentheses and column terms as names. */
const indexTerm = (item: string): DatabaseIndex["terms"][number] =>
  item.startsWith("(")
    ? { expression: null }
    : {
        column: lowercaseAscii(
          item.startsWith('"') ? item.slice(1, -1).replaceAll('""', '"') : item,
        ),
      };

const constraintKinds: Readonly<Record<string, string>> = {
  CHECK: "Check",
  "FOREIGN KEY": "ForeignKey",
  "PRIMARY KEY": "PrimaryKey",
  UNIQUE: "Unique",
};

const names = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.map((item) => lowercaseAscii(String(item))) : [];

/**
 * Fails on the first live object outside the model: a sequence, a user type, a macro, or a column
 * whose type `liveDataType` refuses (such as `JSON` or `GEOMETRY`).
 */
const refuseUnsupported = (
  connection: DuckDBConnection,
): Effect.Effect<void, DuckdbExecutionError> =>
  Effect.gen(function* () {
    const objects = yield* readRows(
      connection,
      `SELECT 'sequence' AS kind, schema_name, sequence_name AS name
       FROM duckdb_sequences() WHERE ${current}
       UNION ALL
       SELECT 'type', schema_name, type_name FROM duckdb_types() WHERE ${current} AND NOT internal
       UNION ALL
       SELECT replace(function_type, '_', ' '), schema_name, function_name
       FROM duckdb_functions() WHERE ${current} AND NOT internal
       ORDER BY ALL`,
    );
    const [first] = objects;
    if (first !== undefined) {
      return yield* Effect.fail(
        unsupported(String(first["kind"]), `${first["schema_name"]}.${first["name"]}`),
      );
    }
  });

/**
 * The canonical model of the connected database, in the shape of `canonicalDatabaseSchema`
 * (ADR 0014 Decision 7). The history table and the `temp` catalog are excluded; unsupported live
 * objects fail with "Unsupported live schema object <kind> <schema.name>".
 */
export const inspectDatabase = (
  connection: DuckDBConnection,
): Effect.Effect<DatabaseSchema, DuckdbExecutionError> =>
  Effect.gen(function* () {
    yield* refuseUnsupported(connection);
    const schemas = yield* readRows(
      connection,
      `SELECT schema_name FROM duckdb_schemas() WHERE ${current} AND NOT internal`,
    );
    const namespaces = [
      { identity: { name: "main" }, name: "main", options: { "duckdb:predefined": true } },
      ...schemas.map((row) => {
        const name = String(row["schema_name"]);
        return { identity: { name: lowercaseAscii(name) }, name, options: {} };
      }),
    ].toSorted((left, right) => compareCodePoints(left.identity.name, right.identity.name));

    const keyOf = (row: Row) =>
      tableKey({
        name: lowercaseAscii(String(row["table_name"])),
        schema: lowercaseAscii(String(row["schema_name"])),
      });
    const tables = new Map<string, DatabaseTable>();
    const update = (row: Row, change: (table: DatabaseTable) => DatabaseTable) => {
      const key = keyOf(row);
      const table = tables.get(key);
      if (table !== undefined) {
        tables.set(key, change(table));
      }
    };

    for (const row of yield* readRows(
      connection,
      `SELECT schema_name, table_name FROM duckdb_tables()
       WHERE ${current} AND NOT internal AND ${notHistory}`,
    )) {
      const name = String(row["table_name"]);
      tables.set(keyOf(row), {
        columns: [],
        constraints: [],
        identity: {
          name: lowercaseAscii(name),
          schema: lowercaseAscii(String(row["schema_name"])),
        },
        name,
        options: {},
      });
    }

    for (const row of yield* readRows(
      connection,
      `SELECT schema_name, table_name, column_name, data_type, is_nullable, column_default,
         is_generated
       FROM duckdb_columns() WHERE ${current} AND NOT internal AND ${notHistory}
       ORDER BY schema_name, table_name, column_index`,
    )) {
      const name = String(row["column_name"]);
      const text = String(row["data_type"]);
      const dataType = yield* liveDataType(text).pipe(
        Effect.mapError(() =>
          unsupported(
            "column",
            `${row["schema_name"]}.${row["table_name"]}.${name}`,
            `data type ${text}`,
          ),
        ),
      );
      const generated = row["is_generated"] === true;
      // A generated column reports its expression as `column_default` too.
      const constraints = [
        ...(row["is_nullable"] === false ? ["NotNull"] : []),
        ...(row["column_default"] !== null && !generated ? ["Default"] : []),
        ...(generated ? ["Generated"] : []),
      ].map((kind) => ({ kind, properties: {} }));
      update(row, (table) => ({
        ...table,
        columns: [...table.columns, { constraints, dataType, key: lowercaseAscii(name), name }],
      }));
    }

    for (const row of yield* readRows(
      connection,
      `SELECT schema_name, table_name, constraint_type, constraint_column_names, referenced_table,
         referenced_column_names
       FROM duckdb_constraints() WHERE ${current} AND ${notHistory}`,
    )) {
      // `NOT NULL` is read from `is_nullable`.
      const kind = constraintKinds[String(row["constraint_type"])];
      if (kind === undefined) {
        continue;
      }
      const columns = names(row["constraint_column_names"]);
      const properties: Constraint["properties"] =
        kind === "Check"
          ? // A CHECK lists a column once per read.
            { columns: [...new Set(columns)].toSorted(compareCodePoints) }
          : kind === "ForeignKey"
            ? {
                columns,
                referencedColumns: names(row["referenced_column_names"]),
                schema: lowercaseAscii(String(row["schema_name"])),
                table: lowercaseAscii(String(row["referenced_table"])),
              }
            : { columns };
      update(row, (table) => ({
        ...table,
        constraints: [...table.constraints, { kind, properties }],
      }));
    }

    for (const row of yield* readRows(
      connection,
      `SELECT schema_name, table_name, index_name, is_unique, expressions
       FROM duckdb_indexes() WHERE ${current} AND ${notHistory}`,
    )) {
      const name = String(row["index_name"]);
      update(row, (table) => ({
        ...table,
        indexes: [
          ...(table.indexes ?? []),
          {
            key: lowercaseAscii(name),
            name,
            terms: listItems(String(row["expressions"])).map(indexTerm),
            unique: row["is_unique"] === true,
            where: null,
          },
        ],
      }));
    }

    const views = (yield* readRows(
      connection,
      `SELECT schema_name, view_name FROM duckdb_views() WHERE ${current} AND NOT internal`,
    ))
      .map((row) => {
        const name = String(row["view_name"]);
        return {
          identity: {
            name: lowercaseAscii(name),
            schema: lowercaseAscii(String(row["schema_name"])),
          },
          name,
          query: null,
        };
      })
      .toSorted((left, right) =>
        compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
      );

    return {
      namespaces,
      tables: [...tables.values()]
        .map((table) => ({
          ...table,
          constraints: table.constraints
            .map((item) => [JSON.stringify([item.kind, item.properties]), item] as const)
            .toSorted(([left], [right]) => compareCodePoints(left, right))
            .map(([, item]) => item),
          ...(table.indexes === undefined
            ? {}
            : {
                indexes: table.indexes.toSorted((left, right) =>
                  compareCodePoints(left.key, right.key),
                ),
              }),
        }))
        .toSorted((left, right) =>
          compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
        ),
      ...(views.length ? { views } : {}),
    };
  });
