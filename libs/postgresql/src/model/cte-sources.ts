// A data-modifying CTE read as a source (ADR 0054 Decision 4.3): its rows are the rows it writes
// and its `RETURNING` columns carry what it writes.
import { isRecord } from "@uncutsql/core/utils";

import { assignedColumns } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { subqueryTags } from "../codecs/expression/types.ts";
import type {
  CommonTableExpression,
  FromItem,
  Query,
  ResultColumn,
  TableExpression,
} from "../codecs/query/types.ts";
import type { NamesOf } from "./derived-tables.ts";
import { mapChildren } from "./query-nodes.ts";
import { namingColumn } from "./scopes.ts";

/**
 * The query of a `DELETE` or `UPDATE` CTE that reads as its `RETURNING` rows: its target and
 * `FROM` or `USING` items, its `WHERE`, and its outputs with the assigned values for `new`.
 * `undefined` when the carried values are not known exactly (the source is then `opaque`): an
 * `INSERT` or `MERGE`, `WHERE CURRENT OF`, a column set to `DEFAULT`, to a subfield or to a
 * subscript, a subquery in an output, or a `*` beside several `FROM` items. In a `DELETE`, `new`
 * (or the new alias) is NULL, as PostgreSQL 18 returns; `old`, the alias and unqualified names
 * keep the column before the statement.
 */
export const carriedWrite =
  (namesOf: NamesOf) =>
  ({ query: write }: CommonTableExpression): Query | undefined => {
    if ((write._tag !== "Delete" && write._tag !== "Update") || write.cursor !== undefined) {
      return undefined;
    }
    const returning = write.returning;
    const columns = namesOf({
      _tag: "TableReference",
      ...(write.schema === undefined ? {} : { schema: write.schema }),
      table: write.name,
    });
    if (returning === undefined || columns === undefined) {
      return undefined;
    }
    const alias = write.alias ?? write.name;
    const item = (write._tag === "Update" ? write.from : write.using) as FromItem | undefined;
    const others: readonly TableExpression[] =
      item === undefined ? [] : item._tag === "FromList" ? item.items : [item];
    const old = new Set(["old", returning.oldAlias]);
    const fresh = new Set(["new", returning.newAlias]);
    const assigned = new Map<string, Expression | undefined>();
    for (const target of write._tag === "Update" ? assignedColumns(write.assignments) : []) {
      assigned.set(
        target.column,
        target.path !== undefined || target.value._tag === "DefaultValue"
          ? undefined
          : (target.value as Expression),
      );
    }
    const deleted = write._tag === "Delete";
    let exact = true;
    /** The value of a target column: `after` for `new` and unqualified names. */
    const column = (name: string, after: boolean): Expression => {
      if (after && assigned.has(name)) {
        const value = assigned.get(name);
        exact &&= value !== undefined;
        return value ?? { _tag: "ColumnReference", column: name, table: alias };
      }
      return { _tag: "ColumnReference", column: name, table: alias };
    };
    const rewrite = (node: unknown): unknown => {
      if (!isRecord(node)) {
        return mapChildren(node, rewrite);
      }
      if (subqueryTags.has(node["_tag"] as string)) {
        exact = false;
        return node;
      }
      if (node["_tag"] === "ColumnReference") {
        const {
          column: name,
          schema,
          table,
        } = node as { column: string; schema?: string; table?: string };
        if (
          schema === undefined &&
          (table === undefined
            ? columns.includes(name)
            : table === alias || old.has(table) || fresh.has(table))
        ) {
          if (deleted && table !== undefined && fresh.has(table) && !old.has(table)) {
            return columns.includes(name) ? { _tag: "NullLiteral" } : node;
          }
          return column(name, table === undefined || !old.has(table));
        }
        return node;
      }
      return mapChildren(node, rewrite);
    };
    const outputs: ResultColumn[] = [];
    for (const output of returning.outputs) {
      if (output._tag === "ExpressionColumn") {
        const label = output.label ?? namingColumn(output.expression);
        outputs.push({
          ...output,
          expression: rewrite(output.expression) as Expression,
          ...(label === undefined ? {} : { label }),
        });
        continue;
      }
      const { table } = output;
      if (table === undefined && others.length > 1) {
        return undefined;
      }
      if (table === undefined || table === alias || old.has(table) || fresh.has(table)) {
        const after = table === undefined || !old.has(table);
        outputs.push(
          ...columns.map((name): ResultColumn => ({
            _tag: "ExpressionColumn",
            expression:
              deleted && table !== undefined && fresh.has(table) && !old.has(table)
                ? { _tag: "NullLiteral" }
                : column(name, after),
            label: name,
          })),
        );
        const rest = others[0];
        if (table === undefined && rest !== undefined) {
          const name =
            rest._tag === "TableReference"
              ? (rest.alias ?? rest.table)
              : rest._tag === "DerivedTable"
                ? rest.alias
                : undefined;
          if (name === undefined) {
            return undefined;
          }
          outputs.push({ _tag: "AllColumns", table: name });
        }
        continue;
      }
      outputs.push(output);
    }
    if (!exact) {
      return undefined;
    }
    const target: TableExpression = {
      _tag: "TableReference",
      ...(write.alias === undefined ? {} : { alias: write.alias }),
      ...(write.only === undefined ? {} : { only: write.only }),
      ...(write.schema === undefined ? {} : { schema: write.schema }),
      table: write.name,
    };
    return {
      _tag: "Query",
      body: {
        _tag: "SelectCore",
        columns: outputs,
        distinct: false,
        from: others.length === 0 ? target : { _tag: "FromList", items: [target, ...others] },
        ...(write.where === undefined ? {} : { where: write.where }),
      },
    };
  };
