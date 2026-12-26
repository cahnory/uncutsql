import { NotModelledYet, tableKey } from "@uncutsql/core";
import type { DatabaseTable, DataFlow, DataStatementUse, TableIdentity } from "@uncutsql/core";

import type { TableName } from "../codecs/create-table/clauses.ts";
import type { Truncate } from "../codecs/data-statements.ts";
import { referencesTable } from "./alterations.ts";
import { lowerTruncate } from "./data-flow.ts";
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
 * The target name of a hand-built Truncate, validated before it is read: a plain record with a
 * string `name` and an absent or string `database`. Anything else is malformed.
 */
export const truncateTable = (statement: Truncate): TableName | undefined => {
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

/** The label of a Truncate target for messages, shape-validated like `truncateTable`. */
export const truncateLabel = (statement: Truncate): string => {
  const table = truncateTable(statement);
  return table === undefined
    ? "<unknown>"
    : relationLabel(relationIdentity(table.database, table.name));
};

/**
 * Resolves one Truncate of the internal replay (MYF-05 restricted slice). The target must be a
 * managed table the walk's own check accepts — unknown, view, case-mismatch and qualified-database
 * targets are reported by that check — and the temporary boundary refuses, with `NotModelledYet`
 * and no flow or use: a table with its own foreign keys, a table any managed foreign key
 * references, and any replay with an external declaration or seed present. This is a conservative
 * internal boundary, not a claim about MySQL server behavior. Returns the flow and the use without
 * its canonical print on success, and undefined after reporting on any refusal.
 */
export const resolveTruncate = (
  statement: Truncate,
  location: DataLocation,
  context: DataResolutionContext,
): DataStatementFacts | undefined => {
  const what = `TRUNCATE TABLE ${truncateLabel(statement)}`;
  const table = truncateTable(statement);
  if (table === undefined) {
    context.report(
      { name: truncateLabel(statement) },
      NotModelledYet,
      `${what}: a malformed TRUNCATE is not supported yet`,
    );
    return undefined;
  }
  const identity = context.identityOf(table);
  if (!context.existing(identity, "table", "TRUNCATE TABLE")) {
    return undefined;
  }
  const target = context.relations.get(tableKey(identity))!;
  if (target.constraints.some((item) => item.kind === "ForeignKey")) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: foreign keys of the truncated table are not supported yet`,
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
      `${what}: foreign keys referencing the truncated table are not supported yet`,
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
 * Fail-closed refusal of a statement tag outside the old union + Truncate, for the internal replay
 * only (MYF-05 restricted slice): the public walk keeps its old unknown-tag default. The walk's
 * `locate` attaches the statement location to the reported diagnostic.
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
