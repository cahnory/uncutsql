import { Result } from "effect";

import { NotModelledYet, tableKey } from "@uncutsql/core";
import type {
  DatabaseColumn,
  DatabaseTable,
  DataFlow,
  DataStatementUse,
  MissingObject,
  SemanticColumn,
  TableIdentity,
  ValueExpression,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { TableName } from "../codecs/create-table/clauses.ts";
import { canonicalIntegerText } from "../codecs/data-statements.ts";
import type {
  DataStatement,
  Delete,
  Insert,
  InsertValue,
  Truncate,
} from "../codecs/data-statements.ts";
import { fromDataType, toDataType } from "../model/data-type.ts";
import type { DataType } from "../model/data-type.ts";
import { resolveTableColumns } from "../semantic/columns.ts";
import { referencesTable } from "./alterations.ts";
import { lowerDelete, lowerInsert, lowerTruncate } from "./data-flow.ts";
import type { DataLocation } from "./data-flow.ts";
import { relationIdentity, relationLabel } from "./identity.ts";
import { foldKey } from "./names.ts";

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
  /**
   * The walk's diagnostic reporter, with its optional column and missing parameters, so a
   * resolution reports the same structured diagnostics as the walk itself.
   */
  readonly report: (
    table: TableIdentity,
    code: string,
    message: string,
    column?: string,
    missing?: MissingObject,
  ) => void;
}

/** One resolved data statement, before its canonical print is encoded on success. */
export interface DataStatementFacts {
  readonly flow: DataFlow;
  readonly use: Omit<DataStatementUse, "print">;
}

/** The per-tag metadata of the internal data statements, exhaustive over `DataStatement`. */
export const dataStatementMeta: Readonly<
  Record<
    DataStatement["_tag"],
    {
      readonly kind: string;
      readonly noun: string;
      readonly placeholder: string;
      readonly verb: string;
    }
  >
> = {
  Delete: { kind: "DELETE", noun: "deleted", placeholder: "<delete>", verb: "DELETE FROM" },
  Insert: { kind: "INSERT", noun: "inserted", placeholder: "<insert>", verb: "INSERT INTO" },
  Truncate: {
    kind: "TRUNCATE",
    noun: "truncated",
    placeholder: "<truncate>",
    verb: "TRUNCATE TABLE",
  },
};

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
  dataStatementMeta[statement._tag].verb;

/**
 * The message prefix of a hand-built data statement — `TRUNCATE TABLE name`, `DELETE FROM name`
 * or `INSERT INTO name`, with `<unknown>` for a malformed target.
 */
export const dataStatementLabel = (statement: DataStatement): string =>
  `${dataStatementVerb(statement)} ${dataStatementName(statement)}`;

/**
 * The shared guards of one managed data statement (MYF-05 restricted internal slice), in the
 * ratified order: the shape validated by `dataStatementTable`, the walk's own target check —
 * unknown, view, case-mismatch and qualified-database targets keep their original diagnostics —
 * then the temporary boundary: no foreign keys of the target, no managed foreign key referencing
 * it, and no external table present, each NotModelledYet with no flow or use. This is a
 * conservative internal boundary, not a claim about MySQL server behavior. Returns the target
 * identity on success, and undefined after reporting on any refusal.
 */
const managedDataTarget = (
  statement: DataStatement,
  context: DataResolutionContext,
): TableIdentity | undefined => {
  const meta = dataStatementMeta[statement._tag];
  const what = dataStatementLabel(statement);
  const table = dataStatementTable(statement);
  if (table === undefined) {
    context.report(
      { name: dataStatementName(statement) },
      NotModelledYet,
      `${what}: a malformed ${meta.kind} is not supported yet`,
    );
    return undefined;
  }
  const identity = context.identityOf(table);
  if (!context.existing(identity, "table", meta.verb)) {
    return undefined;
  }
  const target = context.relations.get(tableKey(identity))!;
  if (target.constraints.some((item) => item.kind === "ForeignKey")) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: foreign keys of the ${meta.noun} table are not supported yet`,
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
      `${what}: foreign keys referencing the ${meta.noun} table are not supported yet`,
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
 * managed-statement guards, then the TRUNCATE flow and use. Returns the facts without the
 * canonical print on success, and undefined after reporting on any refusal.
 */
export const resolveTruncate = (
  statement: Truncate,
  location: DataLocation,
  context: DataResolutionContext,
): DataStatementFacts | undefined => {
  const identity = managedDataTarget(statement, context);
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
  const identity = managedDataTarget(statement, context);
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

/** The shape of a hand-built Insert, validated before anything else is read. */
interface InsertShape {
  readonly columns: readonly string[] | undefined;
  readonly table: TableName;
  readonly values: readonly InsertValue[];
}

/**
 * The shape of a hand-built Insert: the shared table shape, an absent or string-array column
 * list, and one nonempty row of Null/Integer cells. Anything else is malformed.
 */
const insertShape = (statement: Insert): InsertShape | undefined => {
  const table = dataStatementTable(statement);
  if (table === undefined) {
    return undefined;
  }
  const columns: unknown = (statement as { readonly columns?: unknown }).columns;
  if (columns !== undefined) {
    if (!Array.isArray(columns)) {
      return undefined;
    }
    // for…of observes array holes as undefined, unlike some/map, so a sparse hand-built list is
    // malformed here instead of crashing foldKey on an undefined name later.
    for (const item of columns) {
      if (typeof item !== "string") {
        return undefined;
      }
    }
  }
  const values: unknown = (statement as { readonly values?: unknown }).values;
  if (!Array.isArray(values) || values.length === 0) {
    return undefined;
  }
  for (const value of values) {
    if (!isRecord(value)) {
      return undefined;
    }
    if (value["_tag"] === "Null") {
      continue;
    }
    if (value["_tag"] !== "Integer" || typeof value["text"] !== "string") {
      return undefined;
    }
  }
  return {
    columns: columns as readonly string[] | undefined,
    table,
    values: values as readonly InsertValue[],
  };
};

/**
 * The canonical model type of a column `dataType`, or undefined when it does not round-trip.
 * Local to this slice: the exported `fromDataType`/`toDataType` round-trip, the same proof the
 * semantic column-type resolver uses, so no semantic module-internal wrapper is needed.
 */
const canonicalType = (value: unknown): DataType | undefined => {
  const syntax = fromDataType(value);
  if (Result.isFailure(syntax)) {
    return undefined;
  }
  const model = toDataType(syntax.success);
  return Result.isSuccess(model) ? model.success : undefined;
};

/** The canonical integer type names of this slice; BOOLEAN and YEAR are refused by name. */
const integerNames: ReadonlySet<string> = new Set([
  "bigint",
  "int",
  "mediumint",
  "smallint",
  "tinyint",
]);

/**
 * The proven ValueExpression of one cell for one column, or undefined after reporting a
 * conservative NotModelledYet refusal. The proof is local to this slice: the canonical type-name
 * whitelist, the enforced singleton integer domain from `resolveTableColumns`, the exact BigInt
 * against its bounds and the JS-safe bounds before the number conversion, and the known
 * insert.allowed / explicitNull facts. No domain is attached to the lowered literal.
 */
const provenValue = (
  cell: InsertValue,
  column: DatabaseColumn,
  semantic: SemanticColumn | undefined,
  what: string,
  context: DataResolutionContext,
  target: TableIdentity,
): ValueExpression | undefined => {
  const refuse = (message: string): undefined => {
    context.report(target, NotModelledYet, `${what}: ${message}`);
    return undefined;
  };
  const type = canonicalType(column.dataType);
  if (type === undefined) {
    return refuse(`the type of column ${column.name} is not proven, which is not supported yet`);
  }
  if (!integerNames.has(type.name)) {
    return refuse(`column ${column.name} of type ${type.name.toUpperCase()} is not supported yet`);
  }
  if (semantic === undefined) {
    return refuse(`the column facts of ${column.name} are not proven, which is not supported yet`);
  }
  const allowed = semantic.insert.allowed;
  if (allowed.status !== "known" || allowed.value !== true) {
    return refuse(`column ${column.name} has no proven insert policy, which is not supported yet`);
  }
  const enforcement = semantic.type.enforcement;
  if (enforcement.status !== "known" || enforcement.value !== "enforced") {
    return refuse(`column ${column.name} has no enforced domain, which is not supported yet`);
  }
  const possible = semantic.type.possibleValues;
  const domain = possible.status === "known" ? possible.value[0] : undefined;
  if (
    possible.status !== "known" ||
    possible.value.length !== 1 ||
    domain === undefined ||
    domain.kind !== "integer"
  ) {
    return refuse(`column ${column.name} has no proven integer domain, which is not supported yet`);
  }
  if (cell._tag === "Null") {
    const explicitNull = semantic.insert.explicitNull;
    if (explicitNull.status !== "known" || explicitNull.value !== "accepted") {
      return refuse(`NULL for column ${column.name} is not supported yet`);
    }
    return { _tag: "Null" };
  }
  // Integer cell: re-validate the canonical text (hand-built statements included), then prove the
  // exact BigInt against the domain bounds and the JS-safe bounds before converting to number.
  if (!canonicalIntegerText(cell.text)) {
    return refuse(`value ${cell.text} for column ${column.name} is not supported yet`);
  }
  let exact: bigint;
  let minimum: bigint | undefined;
  let maximum: bigint | undefined;
  try {
    exact = BigInt(cell.text);
    minimum = domain.minimum === undefined ? undefined : BigInt(domain.minimum);
    maximum = domain.maximum === undefined ? undefined : BigInt(domain.maximum);
  } catch {
    return refuse(`value ${cell.text} for column ${column.name} is not supported yet`);
  }
  if ((minimum !== undefined && exact < minimum) || (maximum !== undefined && exact > maximum)) {
    return refuse(
      `value ${cell.text} for column ${column.name} is out of range, which is not supported yet`,
    );
  }
  const value = Number(exact);
  if (!Number.isSafeInteger(value) || BigInt(value) !== exact) {
    return refuse(
      `value ${cell.text} for column ${column.name} is not a safe integer, which is not supported yet`,
    );
  }
  return { _tag: "Literal", value };
};

/**
 * Resolves one Insert of the internal replay (MYF-05 restricted slice): the shape of a hand-built
 * statement, the shared managed-statement guards, then the unknown-name pass — after the
 * target/FK/external guards and before duplicate, arity and coverage checks, so a genuine unknown
 * column is never masked by a NotModelledYet — then the wholesale default-policy boundary, folded
 * duplicates, arity and full folded coverage, the conservatively mapped semantic facts, and the
 * per-value proof. The assignments and the use's writes keep the written order of an explicit
 * column list and the model order of an omitted one. Returns the facts without the canonical
 * print on success, and undefined after reporting on any refusal.
 */
export const resolveInsert = (
  statement: Insert,
  location: DataLocation,
  context: DataResolutionContext,
): DataStatementFacts | undefined => {
  const what = dataStatementLabel(statement);
  const shape = insertShape(statement);
  if (shape === undefined) {
    context.report(
      { name: dataStatementName(statement) },
      NotModelledYet,
      `${what}: a malformed INSERT is not supported yet`,
    );
    return undefined;
  }
  const identity = managedDataTarget(statement, context);
  if (identity === undefined) {
    return undefined;
  }
  const target = context.relations.get(tableKey(identity))!;
  const label = relationLabel(identity);
  const listed = shape.columns;
  const names = listed ?? target.columns.map((column) => column.name);
  const byKey = new Map(target.columns.map((column) => [column.key, column]));
  const pairs: { readonly column: DatabaseColumn; readonly written: string }[] = [];
  for (const name of names) {
    const key = foldKey(name);
    const column = byKey.get(key);
    if (column === undefined) {
      context.report(
        identity,
        "UndeclaredColumn",
        `column ${name} is not a column of ${label}`,
        key,
        { column: key, table: identity },
      );
      return undefined;
    }
    pairs.push({ column, written: name });
  }
  // The wholesale default-policy boundary: any Default, AutoIncrement or Generated constraint in
  // the table refuses the insert, even when every value is explicit.
  const policy = [
    ...target.constraints,
    ...target.columns.flatMap((column) => column.constraints),
  ].find(
    (item) => item.kind === "Default" || item.kind === "AutoIncrement" || item.kind === "Generated",
  );
  if (policy !== undefined) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: tables with ${policy.kind} constraints are not supported yet`,
    );
    return undefined;
  }
  const seen = new Set<string>();
  for (const { column, written } of pairs) {
    if (seen.has(column.key)) {
      context.report(
        identity,
        NotModelledYet,
        `${what}: column ${written} is listed more than once, which is not supported yet`,
      );
      return undefined;
    }
    seen.add(column.key);
  }
  if (listed !== undefined) {
    if (pairs.length !== shape.values.length) {
      context.report(
        identity,
        NotModelledYet,
        `${what}: ${shape.values.length} values for ${pairs.length} listed columns, which is not supported yet`,
      );
      return undefined;
    }
    if (pairs.length !== target.columns.length) {
      context.report(
        identity,
        NotModelledYet,
        `${what}: the column list does not cover every column of ${label}, which is not supported yet`,
      );
      return undefined;
    }
  } else if (shape.values.length !== target.columns.length) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: ${shape.values.length} values for the ${target.columns.length} columns of ${label}, which is not supported yet`,
    );
    return undefined;
  }
  // The semantic facts, conservatively mapped: any diagnostic refuses. Production relations are
  // walk-produced and primary-key columns already carry NotNull, so the unused keys parameter is
  // passed as [] and no key fact is invented here.
  const resolution = resolveTableColumns(target, []);
  if (resolution.diagnostics.length > 0) {
    context.report(
      identity,
      NotModelledYet,
      `${what}: the column facts of ${label} are not fully proven, which is not supported yet`,
    );
    return undefined;
  }
  const semantic = new Map(resolution.columns.map((column) => [column.identity.key, column]));
  const assignments: { readonly column: string; readonly value: ValueExpression }[] = [];
  for (const [index, { column }] of pairs.entries()) {
    const value = provenValue(
      shape.values[index]!,
      column,
      semantic.get(column.key),
      what,
      context,
      identity,
    );
    if (value === undefined) {
      return undefined;
    }
    assignments.push({ column: column.key, value });
  }
  return {
    flow: lowerInsert(identity, assignments, location),
    use: {
      kind: "insert",
      overwrites: [],
      reads: { columns: [], tables: [] },
      ...location,
      target: identity,
      writes: {
        columns: assignments.map(({ column }) => ({ column, table: identity })),
        tables: [identity],
      },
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
