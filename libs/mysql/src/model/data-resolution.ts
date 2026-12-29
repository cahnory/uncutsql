// Name resolution and read/write sets of data statements (ADR 0046 Decisions 1.2–1.4), against the
// structure at the statement (ADR 0036 Decision 3). A data statement changes no structure.
import { NotModelledYet, tableKey } from "@uncutsql/core";
import type {
  DatabaseColumn,
  DatabaseTable,
  DataStatementUse,
  MissingObject,
  TableIdentity,
} from "@uncutsql/core";
import { taggedNodes } from "@uncutsql/core/utils";

import type { TableName } from "../codecs/create-table/clauses.ts";
import type { DataStatement, Insert } from "../codecs/data-statements.ts";
import type { ColumnReference } from "../codecs/expression/types.ts";
import { referencesTable } from "./alterations.ts";
import { relationIdentity, relationLabel } from "./identity.ts";
import { foldKey } from "./names.ts";

/** The walk internals a data resolution reads, so it reuses the walk's resolution. */
export interface DataResolutionContext {
  /** The walk's target check, reporting why a target is not a managed table of the kind. */
  readonly existing: (identity: TableIdentity, kind: "table" | "view", verb: string) => boolean;
  /**
   * The visible external table that `identity` denotes, when no managed relation does; `refused`
   * after reporting why the name cannot be resolved against the externals.
   */
  readonly external: (
    identity: TableIdentity,
    what: string,
  ) => DatabaseTable | "refused" | undefined;
  /** The walk's name-to-identity adapter. */
  readonly identityOf: (item: TableName) => TableIdentity;
  /** The managed relations at the statement, by table key. */
  readonly relations: ReadonlyMap<string, DatabaseTable>;
  /** The walk's diagnostic reporter. */
  readonly report: (
    table: TableIdentity,
    code: string,
    message: string,
    column?: string,
    missing?: MissingObject,
  ) => void;
}

/** What one data statement reads, writes and overwrites, without its print and location. */
export type DataStatementFacts = Pick<DataStatementUse, "kind" | "overwrites" | "target"> & {
  readonly reads: Exclude<DataStatementUse["reads"], "every table">;
  readonly writes: Exclude<DataStatementUse["writes"], "every table">;
};

/** One resolved data statement. */
export interface ResolvedDataStatement {
  /** The external table the statement targets, with the column keys it uses. */
  readonly external?: { readonly columns: readonly string[]; readonly table: DatabaseTable };
  readonly facts: DataStatementFacts;
}

const verbs: Readonly<Record<DataStatement["_tag"], string>> = {
  Delete: "DELETE FROM",
  Insert: "INSERT INTO",
  Truncate: "TRUNCATE TABLE",
  Update: "UPDATE",
};

/** The message prefix of a data statement, such as `DELETE FROM name`. */
export const dataStatementLabel = ({ _tag, table }: DataStatement): string =>
  `${verbs[_tag]} ${relationLabel(relationIdentity(table.database, table.name))}`;

const isGenerated = (column: DatabaseColumn): boolean =>
  column.constraints.some((item) => item.kind === "Generated");

const hasCheck = (table: DatabaseTable): boolean =>
  [...table.constraints, ...table.columns.flatMap((column) => column.constraints)].some(
    (item) => item.kind === "Check",
  );

/** The expressions of a statement, in written order. */
const expressionsOf = (statement: DataStatement): unknown => {
  switch (statement._tag) {
    case "Insert":
      return statement.values;
    case "Update":
      return [statement.assignments.map((item) => item.value), statement.where];
    case "Delete":
      return statement.where;
    case "Truncate":
      return undefined;
  }
};

/** Whether a qualifier names the written table: its alias, or without one its written name. */
export const qualifies = (
  statement: DataStatement,
  { database, table }: { readonly database?: string; readonly table?: string },
): boolean => {
  const alias = statement._tag === "Update" ? statement.alias : undefined;
  if (table === undefined) {
    return true;
  }
  if (database === undefined) {
    return table === (alias ?? statement.table.name);
  }
  return (
    alias === undefined && table === statement.table.name && database === statement.table.database
  );
};

/**
 * Whether a column is qualified by a database while its table is not: the server accepts it when
 * that is the connection database, which the document does not name.
 */
const namesConnectionDatabase = (
  statement: DataStatement,
  { database, table }: { readonly database?: string; readonly table?: string },
): boolean =>
  database !== undefined &&
  statement.table.database === undefined &&
  table === statement.table.name &&
  (statement._tag !== "Update" || statement.alias === undefined);

/** The row widths of an `INSERT` that differ from the number of columns it writes. */
const wrongWidth = (
  statement: Insert,
  target: DatabaseTable,
  external: boolean,
): { readonly expected: number; readonly found: number } | undefined => {
  // An external declaration may leave columns out, so only the rows' own widths can be compared.
  const expected =
    statement.columns?.length ?? (external ? statement.values[0]!.length : target.columns.length);
  const found = statement.values.find((row) => row.length !== expected);
  return found === undefined ? undefined : { expected, found: found.length };
};

/**
 * Resolves one data statement: its target, a table; every column it names, with its qualifier; and
 * the forms the server refuses whatever the rows. Returns undefined after reporting.
 */
export const resolveDataStatement = (
  statement: DataStatement,
  context: DataResolutionContext,
): ResolvedDataStatement | undefined => {
  const what = dataStatementLabel(statement);
  const identity = context.identityOf(statement.table);
  const external = context.external(identity, what);
  if (external === "refused") {
    return undefined;
  }
  if (external === undefined && !context.existing(identity, "table", verbs[statement._tag])) {
    return undefined;
  }
  const target = external ?? context.relations.get(tableKey(identity))!;
  const label = relationLabel(identity);
  const byKey = new Map(target.columns.map((column) => [column.key, column]));
  let refused = false;
  const refuse = (code: string, message: string, column?: string, missing?: MissingObject) => {
    refused = true;
    context.report(identity, code, `${what}: ${message}`, column, missing);
  };
  const columnOf = (written: {
    readonly column: string;
    readonly database?: string;
    readonly table?: string;
  }): DatabaseColumn | undefined => {
    if (namesConnectionDatabase(statement, written)) {
      refuse(
        NotModelledYet,
        "a database-qualified column of an unqualified table is not supported yet",
      );
      return undefined;
    }
    if (!qualifies(statement, written)) {
      const qualifier = [written.database, written.table]
        .filter((part) => part !== undefined)
        .join(".");
      refuse("UndeclaredTable", `${qualifier} does not name the table of the statement`);
      return undefined;
    }
    const key = foldKey(written.column);
    const column = byKey.get(key);
    if (column === undefined) {
      refuse("UndeclaredColumn", `column ${written.column} is not a column of ${label}`, key, {
        column: key,
        table: identity,
      });
    }
    return column;
  };

  // The written columns, in written order; an INSERT without a list writes every column.
  const written: DatabaseColumn[] = [];
  if (statement._tag === "Insert") {
    if (statement.columns === undefined) {
      written.push(...target.columns);
    } else {
      for (const name of statement.columns) {
        const column = columnOf({ column: name });
        if (column === undefined) {
          continue;
        }
        if (written.includes(column)) {
          refuse("DuplicateColumn", `column ${name} is specified twice`, column.key);
        }
        written.push(column);
      }
    }
  } else if (statement._tag === "Update") {
    for (const assignment of statement.assignments) {
      const column = columnOf(assignment);
      // MySQL accepts a column assigned twice: the assignments apply left to right.
      if (column !== undefined && !written.includes(column)) {
        written.push(column);
      }
    }
  }
  const read = new Set<string>();
  for (const node of taggedNodes(expressionsOf(statement), "ColumnReference")) {
    const column = columnOf(node as unknown as ColumnReference);
    if (column !== undefined) {
      read.add(column.key);
    }
  }
  if (refused) {
    return undefined;
  }
  // DEFAULT is not read, so every written value of a generated column is explicit.
  for (const column of written.filter(isGenerated)) {
    refuse(
      "IncompatibleChange",
      `the value of generated column ${column.name} cannot be written`,
      column.key,
    );
  }
  if (statement._tag === "Insert") {
    const width = wrongWidth(statement, target, external !== undefined);
    if (width !== undefined) {
      refuse("IncompatibleChange", `a row has ${width.found} values for ${width.expected} columns`);
    } else if (hasCheck(target)) {
      refuse(NotModelledYet, "tables with Check constraints are not supported yet");
    }
  }
  if (statement._tag === "Truncate") {
    // The server refuses it even when both tables are empty; a self-reference is allowed.
    const child = [...context.relations.values()].find(
      (other) =>
        tableKey(other.identity) !== tableKey(identity) &&
        other.constraints.some((item) => referencesTable(item, target)),
    );
    if (child !== undefined) {
      refuse(
        "DependentObject",
        `a foreign key of table ${relationLabel(child.identity)} references it`,
      );
    }
  }
  if (refused) {
    return undefined;
  }

  const reference = (column: string) => ({ column, table: identity });
  const columns = written.map((column) => column.key);
  const reads = [...read].map(reference);
  const facts: DataStatementFacts = {
    kind: statement._tag.toLowerCase() as "delete" | "insert" | "truncate" | "update",
    overwrites: statement._tag === "Update" ? columns : [],
    reads: {
      columns: reads,
      // UPDATE and DELETE read the rows they match; an INSERT reads only through a column.
      tables:
        statement._tag === "Update" || statement._tag === "Delete" || reads.length > 0
          ? [identity]
          : [],
    },
    target: identity,
    writes: { columns: columns.map(reference), tables: [identity] },
  };
  return {
    ...(external === undefined
      ? {}
      : { external: { columns: [...new Set([...columns, ...read])], table: external } }),
    facts,
  };
};

/**
 * Fail-closed refusal of a statement tag the walk does not know. The walk's `locate` attaches the
 * statement location to the reported diagnostic.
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
