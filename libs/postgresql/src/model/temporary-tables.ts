// Temporary tables and data statements of static replay (ADR 0036 Decisions 3 and 4). A temporary
// table is kept apart from the structure, which never holds it.
import { tableKey } from "@uncutsql/core";
import type { DatabaseSequence, DatabaseTable } from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import type { LockTable } from "../codecs/session-data.ts";
import { relationKindOf } from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { relationIdentity } from "./identity.ts";
import { isMaterialized } from "./views.ts";

/** The schema of the session's temporary tables. */
export const temporarySchema = "pg_temp";

export interface TemporaryTable {
  /** `ON COMMIT`; `PRESERVE ROWS`, the default, is absent. */
  readonly onCommit?: "DELETE ROWS" | "DROP";
  readonly table: DatabaseTable;
  /** A temporary view (ADR 0061 Decision 3.3): `table` holds its output columns. */
  readonly view?: true;
}

/** The temporary tables that exist at a statement, by name. */
export type Temporaries = Map<string, TemporaryTable>;

/**
 * A temporary sequence (ADR 0061 Decision 6.3): kept apart from the structure, as the temporary
 * tables are. It shares their `pg_temp` name space. `owner` is the temporary table column that
 * owns it, which takes it away when the table goes.
 */
export interface TemporarySequence {
  readonly definition: DatabaseSequence["definition"];
  readonly owner?: { readonly column: string; readonly table: string };
}

/** The temporary sequences that exist at a statement, by name. */
export type TemporarySequences = Map<string, TemporarySequence>;

/** The temporary sequence `[schema.]name` names: `pg_temp` is searched before `public`. */
export const temporarySequenceOf = (
  sequences: TemporarySequences,
  schema: string | undefined,
  name: string,
): TemporarySequence | undefined =>
  schema === undefined || schema === temporarySchema ? sequences.get(name) : undefined;

/** The `onCommit` field of an entry for what is written: `PRESERVE ROWS` is the default. */
export const onCommitOf = (
  written: "DELETE ROWS" | "DROP" | "PRESERVE ROWS" | undefined,
): Pick<TemporaryTable, "onCommit"> =>
  written === "DELETE ROWS" || written === "DROP" ? { onCommit: written } : {};

/** The temporary table `[schema.]name` names: `pg_temp` is searched before `public`. */
export const temporaryOf = (
  temporaries: Temporaries,
  schema: string | undefined,
  name: string,
): TemporaryTable | undefined =>
  schema === undefined || schema === temporarySchema ? temporaries.get(name) : undefined;

/** `COMMIT` drops the `ON COMMIT DROP` tables; `DELETE ROWS` ones are emptied, which no structure shows. */
export const endTransaction = (temporaries: Temporaries): void => {
  for (const [name, { onCommit }] of temporaries) {
    if (onCommit === "DROP") {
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
    case "AlterTriggerDependsOn":
    case "AlterTriggerRename":
      return of("ALTER TRIGGER", statement.schema, statement.table);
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

export const externalTable = (state: Structure, key: string): DatabaseTable | undefined =>
  state.externalTables.find((item) => tableKey(item.identity) === key);

export const undeclared = (state: Structure, key: string, label: string): Refusal => {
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
