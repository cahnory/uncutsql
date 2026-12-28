// Temporary tables and data statements of static replay (ADR 0036 Decisions 3 and 4). A temporary
// table is kept apart from the structure, which never holds it.
import { tableKey } from "@uncutsql/core";
import type { DatabaseSequence, DatabaseTable } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import type { LockTable } from "../codecs/session-data.ts";
import { namedConstraints } from "../migration/names.ts";
import { holderOfName, relationKindOf } from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { hasOwnIndex } from "./constraints.ts";
import { isForeignTable } from "./foreign-tables.ts";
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
  sequences: ReadonlyMap<string, TemporarySequence>,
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

/** The tags whose `name` is a relation they read or write. */
const namingTags: ReadonlySet<unknown> = new Set([
  "CopyFrom",
  "CopyTo",
  "Delete",
  "Insert",
  "Merge",
  "Update",
]);

/** `DISCARD TEMP` and `DISCARD ALL`, which drop every temporary table, view and sequence. */
export const dropsTemporaries = (statement: Statement): boolean =>
  statement._tag === "Discard" && (statement.target === "TEMP" || statement.target === "ALL");

/**
 * Whether `statement` creates a temporary object, names one of them or drops them all, which stops
 * `PREPARE TRANSACTION` (ADR 0075 planner decision T11).
 */
export const usesTemporaries = (
  statement: Statement,
  temporaries: Temporaries,
  sequences: TemporarySequences,
): boolean => {
  // With nothing to drop, `DISCARD TEMP` opens no temporary relation.
  if (dropsTemporaries(statement)) {
    return temporaries.size > 0 || sequences.size > 0;
  }
  // `REINDEX` names a temporary table or index apart; `ANALYZE` without a table list processes the
  // temporary tables (not the views, which it skips). `CLUSTER` is matched by `visit` below.
  if (
    (statement._tag === "Reindex" &&
      statement.kind === "TABLE" &&
      statement.name !== undefined &&
      temporaryOf(temporaries, statement.schema, statement.name) !== undefined) ||
    (statement._tag === "Reindex" &&
      statement.kind === "INDEX" &&
      (statement.schema === undefined || statement.schema === temporarySchema) &&
      [...temporaries.values()].some(
        ({ table }) =>
          table.indexes?.some((index) => index.name === statement.name) === true ||
          namedConstraints(table).some(
            (item) => item.name === statement.name && hasOwnIndex(item.kind),
          ),
      )) ||
    (statement._tag === "Analyze" &&
      statement.tables === undefined &&
      [...temporaries.values()].some(({ view }) => view !== true))
  ) {
    return true;
  }
  const named = ({ name, schema }: Readonly<Record<string, unknown>>): boolean =>
    typeof name === "string" &&
    (schema === temporarySchema ||
      temporaryOf(temporaries, schema as string | undefined, name) !== undefined ||
      temporarySequenceOf(sequences, schema as string | undefined, name) !== undefined);
  const visit = (node: unknown): boolean => {
    if (Array.isArray(node)) {
      return node.some(visit);
    }
    if (!isRecord(node)) {
      return false;
    }
    const { _tag, persistence, schema, table, tables, temporary } = node;
    return (
      _tag === "CreateTemporaryTable" ||
      temporary === true ||
      persistence === "TEMP" ||
      persistence === "TEMPORARY" ||
      schema === temporarySchema ||
      (typeof table === "string" && named({ name: table, schema })) ||
      (namingTags.has(_tag) && named(node)) ||
      (Array.isArray(tables) && tables.some((item) => isRecord(item) && named(item))) ||
      Object.values(node).some(visit)
    );
  };
  return visit(statement);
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

/**
 * Why `LOCK TABLE` cannot lock `table`, one of its names: PostgreSQL locks a table, a partitioned
 * table or a view.
 */
export const lockRefusal = (
  state: Structure,
  temporaries: Temporaries,
  { name, schema }: LockTable["tables"][number],
): Refusal | undefined => {
  if (temporaryOf(temporaries, schema, name) !== undefined) {
    return undefined;
  }
  const refused = { code: "WrongObjectKind", reason: `cannot lock relation "${name}"` };
  if (
    state.temporarySequences !== undefined &&
    temporarySequenceOf(state.temporarySequences, schema, name) !== undefined
  ) {
    return refused;
  }
  const identity = relationIdentity(schema, name);
  const key = tableKey(identity);
  const view = state.views.get(key);
  const table = state.relations.get(key) ?? externalTable(state, key);
  if (
    (view !== undefined && !isMaterialized(view)) ||
    (table !== undefined && !isForeignTable(table))
  ) {
    return undefined;
  }
  return holderOfName(state, identity) !== undefined || state.types?.get(key)?.kind === "composite"
    ? refused
    : undeclared(state, key, `${identity.schema}.${identity.name}`);
};
