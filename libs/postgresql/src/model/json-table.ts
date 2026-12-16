// What the columns of a `JSON_TABLE` make of its row (ADR 0057 Decision 9.1, parse_jsontable.c): the
// names it gives, in PostgreSQL's order, and the name written twice.
import type {
  JsonTable,
  JsonTableColumn,
  JsonTableExistsColumn,
  JsonTableOrdinalityColumn,
  JsonTableValueColumn,
} from "../codecs/query/types.ts";

/** A column that holds a value: every kind but `NESTED PATH`. */
export type JsonTableLeaf =
  | JsonTableExistsColumn
  | JsonTableOrdinalityColumn
  | JsonTableValueColumn;

/**
 * The columns of the row: the columns of a level in the order written, then those of its nested
 * paths, each in turn the same.
 */
export const jsonTableLeaves = (columns: readonly JsonTableColumn[]): readonly JsonTableLeaf[] => [
  ...columns.filter((column): column is JsonTableLeaf => column._tag !== "JsonTableNestedPath"),
  ...columns.flatMap((column) =>
    column._tag === "JsonTableNestedPath" ? jsonTableLeaves(column.columns) : [],
  ),
];

export const jsonTableColumnNames = (item: Pick<JsonTable, "columns">): readonly string[] =>
  jsonTableLeaves(item.columns).map((column) => column.name);

/** The first column or path name that is written twice, `undefined` when there is none. */
export const jsonTableDuplicate = (
  item: Pick<JsonTable, "columns" | "pathName">,
): string | undefined => {
  const seen = new Set<string>();
  let twice: string | undefined;
  const register = (name: string | undefined) => {
    if (name !== undefined && twice === undefined) {
      if (seen.has(name)) {
        twice = name;
      }
      seen.add(name);
    }
  };
  const walk = (columns: readonly JsonTableColumn[]) => {
    for (const column of columns) {
      if (column._tag === "JsonTableNestedPath") {
        register(column.pathName);
        walk(column.columns);
      } else {
        register(column.name);
      }
    }
  };
  register(item.pathName);
  walk(item.columns);
  return twice;
};
