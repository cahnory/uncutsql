// Temporary tables and data statements of static replay (ADR 0036 Decisions 3 and 4). A temporary
// table is kept apart from the structure, which never holds it; data statements only resolve names.
import { tableKey } from "@uncutsql/core";
import type { DatabaseTable, TableIdentity } from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import type { Insert, LockTable } from "../codecs/session-data.ts";
import { columnsOf, missingColumn, relationKindOf } from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { unresolvedNames } from "./column-uses.ts";
import { relationIdentity } from "./identity.ts";
import { isMaterialized, resolveQuery, rewriteReferences } from "./views.ts";

/** The schema of the session's temporary tables. */
export const temporarySchema = "pg_temp";

export interface TemporaryTable {
  readonly onCommitDrop: boolean;
  readonly table: DatabaseTable;
}

/** The temporary tables that exist at a statement, by name. */
export type Temporaries = Map<string, TemporaryTable>;

/** The temporary table `[schema.]name` names: `pg_temp` is searched before `public`. */
export const temporaryOf = (
  temporaries: Temporaries,
  schema: string | undefined,
  name: string,
): TemporaryTable | undefined =>
  schema === undefined || schema === temporarySchema ? temporaries.get(name) : undefined;

/** `COMMIT` drops the `ON COMMIT DROP` tables. */
export const endTransaction = (temporaries: Temporaries): void => {
  for (const [name, { onCommitDrop }] of temporaries) {
    if (onCommitDrop) {
      temporaries.delete(name);
    }
  }
};

/** The temporary table a statement that static replay cannot apply to one targets. */
export const temporaryTarget = (
  temporaries: Temporaries,
  statement: Statement,
): { readonly name: string; readonly verb: string } | undefined => {
  const of = (verb: string, schema: string | undefined, name: string) =>
    temporaryOf(temporaries, schema, name) === undefined ? undefined : { name, verb };
  switch (statement._tag) {
    case "AlterTable":
      return of("ALTER TABLE", statement.schema, statement.table);
    case "CreateIndex":
      return of("CREATE INDEX", statement.schema, statement.table);
    case "CreateTrigger":
      return of("CREATE TRIGGER", statement.schema, statement.table);
    case "DropTrigger":
      return of("DROP TRIGGER", statement.schema, statement.table);
    case "CommentOn": {
      const { target } = statement;
      return target.kind === "TABLE"
        ? of("COMMENT ON TABLE", target.schema, target.name)
        : target.kind === "COLUMN" || target.kind === "CONSTRAINT" || target.kind === "TRIGGER"
          ? of(`COMMENT ON ${target.kind}`, target.schema, target.table)
          : undefined;
    }
    default:
      return undefined;
  }
};

const externalTable = (state: Structure, key: string): DatabaseTable | undefined =>
  state.externalTables.find((item) => tableKey(item.identity) === key);

const undeclared = (state: Structure, key: string, label: string): Refusal => {
  const other = relationKindOf(state, key);
  return other === undefined
    ? {
        code: "UndeclaredTable",
        missing: key,
        reason: `table ${label} is not declared by an earlier statement`,
      }
    : { code: "WrongObjectKind", reason: `${label} is ${other}, not a table` };
};

/** Why `LOCK TABLE` names nothing it can lock: a table or a view. */
export const lockRefusal = (
  state: Structure,
  temporaries: Temporaries,
  statement: LockTable,
): Refusal | undefined => {
  if (temporaryOf(temporaries, statement.schema, statement.name) !== undefined) {
    return undefined;
  }
  const identity = relationIdentity(statement.schema, statement.name);
  const key = tableKey(identity);
  const view = state.views.get(key);
  return state.relations.has(key) ||
    externalTable(state, key) !== undefined ||
    (view !== undefined && !isMaterialized(view))
    ? undefined
    : undeclared(state, key, `${identity.schema}.${identity.name}`);
};

/** Every name of an `INSERT` that does not resolve in the structure at the statement. */
export const insertRefusals = (
  state: Structure,
  temporaries: Temporaries,
  statement: Insert,
  onRead?: (identity: TableIdentity) => void,
): readonly Refusal[] => {
  const identity = relationIdentity(statement.schema, statement.name);
  const key = tableKey(identity);
  const label = `${identity.schema}.${identity.name}`;
  const table =
    temporaryOf(temporaries, statement.schema, statement.name)?.table ??
    state.relations.get(key) ??
    externalTable(state, key);
  const refusals: Refusal[] = [];
  if (table === undefined) {
    const view = state.views.get(key);
    refusals.push(
      view !== undefined && !isMaterialized(view)
        ? { code: "UnsupportedStatement", reason: `an INSERT into a view is not supported yet` }
        : undeclared(state, key, label),
    );
  } else {
    for (const column of statement.columns ?? []) {
      if (!table.columns.some((item) => item.name === column)) {
        refusals.push({
          code: "UndeclaredColumn",
          column,
          missing: missingColumn(tableKey(table.identity), column),
          reason: `table ${label} has no column ${column}`,
        });
      }
    }
  }
  // Unqualified names read `pg_temp` before `public`.
  const query =
    statement.query === undefined
      ? undefined
      : resolveQuery(
          rewriteReferences(statement.query, (reference, cte) =>
            !cte &&
            reference["schema"] === undefined &&
            temporaries.has(reference["table"] as string)
              ? { ...reference, schema: temporarySchema }
              : reference,
          ) as NonNullable<Insert["query"]>,
        );
  const read = columnsOf(state);
  const exists = (schema: string, name: string): boolean => {
    if (schema === temporarySchema) {
      return temporaries.has(name);
    }
    onRead?.({ name, schema });
    const relation = tableKey({ name, schema });
    return (
      state.relations.has(relation) ||
      state.views.has(relation) ||
      state.sequences.has(relation) ||
      externalTable(state, relation) !== undefined
    );
  };
  const columns = (schema: string, name: string) =>
    schema === temporarySchema
      ? temporaries.get(name)?.table.columns.map((column) => column.name)
      : read(schema, name);
  for (const item of query === undefined ? [] : unresolvedNames(query, exists, columns)) {
    refusals.push({
      code: item.code,
      ...(item.column === undefined ? {} : { column: item.column }),
      ...(item.relation === undefined
        ? {}
        : {
            object: {
              ...(item.column === undefined ? {} : { column: item.column }),
              table: item.relation,
            },
          }),
      reason:
        item.code === "UndeclaredTable"
          ? `relation ${item.name} is not declared by an earlier statement`
          : `column ${item.name} is not declared`,
    });
  }
  return refusals;
};
