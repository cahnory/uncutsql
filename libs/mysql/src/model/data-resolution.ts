import { NotModelledYet, tableKey } from "@uncutsql/core";
import type { DatabaseTable, DataFlow, DataStatementUse, TableIdentity } from "@uncutsql/core";

import type { TableName } from "../codecs/create-table/clauses.ts";
import type { DataStatement, Delete, Truncate } from "../codecs/data-statements.ts";
import { referencesTable } from "./alterations.ts";
import { lowerDelete, lowerTruncate } from "./data-flow.ts";
import type { DataLocation } from "./data-flow.ts";
import { relationIdentity, relationLabel } from "./identity.ts";

/**
 * The walk internals a data resolution reads (MYF-05 restricted internal slice): the managed
 * relations, the walk's own target check and reporter, and whether any external table is present.
 * The adapter reuses the walk's resolution rather than paralleling it.
 */
export interface DataResolutionContext {
  /** The walk's target check, reporting why a target is not a managed table of the kind. */
  readonly existing: (
    identity: TableIdentity,
    kind: "table" | "view",
    verb: string,
    action?: string,
  ) => boolean;
  /** Whether any external declaration or proven seed is present in the replay. */
  readonly externalsPresent: boolean;
  /** The walk's name-to-identity adapter. */
  readonly identityOf: (item: TableName) => TableIdentity;
  /** The managed relations at the statement, by table key. */
  readonly relations: ReadonlyMap<string, DatabaseTable>;
  /** The walk's diagnostic reporter. */
  readonly report: (table: TableIdentity, code: string, message: string) => void;
}

/** One resolved data statement, before its canonical print is encoded on success. */
export interface DataStatementFacts {
  readonly flow: DataFlow;
  readonly use: Omit<DataStatementUse, "print">;
}

/**
 * The target name of a hand-built data statement, validated before it is read: a plain record
 * with a string `name` and an absent or string `database`. Anything else is malformed.
 */
export const dataStatementTable = (statement: DataStatement): TableName | undefined => {
  const table: unknown = (statement as { readonly table?: unknown }).table;
  if (typeof table !== "object" || table === null || Array.isArray(table)) {
    return undefined;
  }
  const { database, name } = table as { readonly database?: unknown; readonly name?: unknown };
  if (typeof name !== "string" || (database !== undefined && typeof database !== "string")) {
    return undefined;
  }
  return { ...(database === undefined ? {} : { database }), name };
};

/** The bare target label of a hand-built data statement for messages, shape-validated. */
const dataStatementName = (statement: DataStatement): string => {
  const table = dataStatementTable(statement);
  return table === undefined
    ? "<unknown>"
    : relationLabel(relationIdentity(table.database, table.name));
};

/** The verb of a hand-built data statement, as the walk's target check and messages read it. */
const dataStatementVerb = (statement: DataStatement): string =>
  statement._tag === "Truncate" ? "TRUNCATE TABLE" : "DELETE FROM";

/**
 * The message prefix of a hand-built data statement — `TRUNCATE TABLE name` or
 * `DELETE FROM name`, with `<unknown>` for a malformed target.
 */
export const dataStatementLabel = (statement: DataStatement): string =>
  `${dataStatementVerb(statement)} ${dataStatementName(statement)}`;

/**
 * The shared guards of one managed removal (MYF-05 restricted internal slice), in the ratified
 * order: the shape validated by `dataStatementTable`, the walk's own target check — unknown,
 * view, case-mismatch and qualified-database targets keep their original diagnostics — then the
 * temporary boundary: no foreign keys of the target, no managed foreign key referencing it, and
 * no external table present, each NotModelledYet with no flow or use. This is a conservative
 * internal boundary, not a claim about MySQL server behavior. Returns the target identity on
 * success, and undefined after reporting on any refusal.
 */
const managedRemovalTarget = (
  statement: DataStatement,
  context: DataResolutionContext,
): TableIdentity | undefined => {
  const truncate = statement._tag === "Truncate";
  const what = dataStatementLabel(statement);
  const table = dataStatementTable(statement);
  if (table === undefined) {
    context.report(
      { name: dataStatementName(statement) },
      NotModelledYet,
      `${what}: a malformed ${truncate ? "TRUNCATE" : "DELETE"} is not supported yet`,
    );
    return undefined;
  }
  const identity = context.identityOf(table);
  if (!context.existing(identity, "table", dataStatementVerb(statement))) {
    return undefined;
  }
  const target = context.relations.get(tableKey(identity))!;
  const noun = truncate ? "truncated" : "deleted";
  if (target.constraints.some((item) => item.kind === "ForeignKey")) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: foreign keys of the ${noun} table are not supported yet`,
    );
    return undefined;
  }
  if (
    [...context.relations.values()].some((other) =>
      other.constraints.some((item) => referencesTable(item, target)),
    )
  ) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: foreign keys referencing the ${noun} table are not supported yet`,
    );
    return undefined;
  }
  if (context.externalsPresent) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: external tables in the replay are not supported yet`,
    );
    return undefined;
  }
  return identity;
};

/**
 * Resolves one Truncate of the internal replay (MYF-05 restricted slice): the shared
 * managed-removal guards, then the TRUNCATE flow and use. Returns the facts without the
 * canonical print on success, and undefined after reporting on any refusal.
 */
export const resolveTruncate = (
  statement: Truncate,
  location: DataLocation,
  context: DataResolutionContext,
): DataStatementFacts | undefined => {
  const identity = managedRemovalTarget(statement, context);
  if (identity === undefined) {
    return undefined;
  }
  return {
    flow: lowerTruncate(identity, location),
    use: {
      kind: "truncate",
      overwrites: [],
      reads: { columns: [], tables: [] },
      ...location,
      target: identity,
      writes: { columns: [], tables: [identity] },
    },
  };
};

/**
 * Resolves one Delete of the internal replay: the same shared guards, then the DELETE flow and
 * use. The use deliberately reports the target in `reads.tables`, like PostgreSQL and unlike
 * TRUNCATE; the flow's own `reads` stays empty.
 */
export const resolveDelete = (
  statement: Delete,
  location: DataLocation,
  context: DataResolutionContext,
): DataStatementFacts | undefined => {
  const identity = managedRemovalTarget(statement, context);
  if (identity === undefined) {
    return undefined;
  }
  return {
    flow: lowerDelete(identity, location),
    use: {
      kind: "delete",
      overwrites: [],
      reads: { columns: [], tables: [identity] },
      ...location,
      target: identity,
      writes: { columns: [], tables: [identity] },
    },
  };
};

/**
 * Fail-closed refusal of a statement tag outside the old union and the internal data tags, for
 * the internal replay only (MYF-05 restricted slice): the public walk keeps its old unknown-tag
 * default. The walk's `locate` attaches the statement location to the reported diagnostic.
 */
export const refuseUnknownTag = (
  tag: string,
  context: Pick<DataResolutionContext, "report">,
): void => {
  context.report(
    { name: tag },
    NotModelledYet,
    `${tag} statements: this statement tag is not supported yet`,
  );
};
