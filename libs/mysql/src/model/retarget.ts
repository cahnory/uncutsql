// The names of one statement that denote a missing object, renamed (ADR 0037 Decision 3). The
// walk is conservative: one `ALTER TABLE` action, one `DROP TABLE`/`DROP VIEW` target or one
// `RENAME TABLE` pair; a multi-action, ambiguous or unsupported case returns the statement
// unchanged or `undefined`, so core refuses rather than guesses. Relation identity is exact
// (`relationIdentity`/`tableKey`); column, index, constraint and foreign-key parent names compare
// folded (`foldKey`). Index and constraint rewriters compare the folded name the diagnostic
// carries in `missing` against the action's own name — and, for constraints, the carried kind
// against the action's kind — and refuse when either is absent or different; they never infer a
// name from message text or guess one from the owner table alone.
// Declaration targets (`RenameColumn.target`, `ChangeColumn.column.name`, `RenameIndex.target`,
// the `to` side of a `RENAME TABLE` pair) are never rewritten.
import { tableKey } from "@uncutsql/core";
import type { DiffDiagnostic, MissingObject, TableIdentity } from "@uncutsql/core";

import type { AlterTable, AlterTableAction } from "../codecs/alter-table.ts";
import type { TableName } from "../codecs/create-table/clauses.ts";
import type { ForeignKeyElement } from "../codecs/create-table/types.ts";
import type { DataStatement } from "../codecs/data-statements.ts";
import type { ColumnReference } from "../codecs/expression/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { mapColumnReferences } from "./column-references.ts";
import { foreignKeyTargetDatabase } from "./constraints.ts";
import { qualifies } from "./data-resolution.ts";
import { relationIdentity } from "./identity.ts";
import { foldKey } from "./names.ts";

/** The missing object of a diagnostic: its relation by exact key, and its member names folded. */
interface Missing {
  /** The folded column the relation misses; absent when the relation itself is missing. */
  readonly column?: string;
  /** The folded named constraint the relation misses, when the diagnostic carries it. */
  readonly constraint?: string;
  /** The kind of the missing named constraint, when the diagnostic carries it. */
  readonly constraintKind?: MissingObject["constraintKind"];
  /** The folded index the relation misses, when the diagnostic carries it. */
  readonly index?: string;
  /** `tableKey` of the missing relation. */
  readonly relation: string;
}

/** Whether a written `[database.]name` is the missing relation, by exact identity. */
const denotes = (missing: Missing, name: TableName): boolean =>
  tableKey(relationIdentity(name.database, name.name)) === missing.relation;

/**
 * The parent a foreign key element of `ALTER TABLE table` resolves to: its qualifier, else the
 * child table's database, as `foreignKeyModel` resolves it for `checkReference`.
 */
const parentOf = (element: ForeignKeyElement, table: TableName): TableIdentity =>
  relationIdentity(foreignKeyTargetDatabase(element, table.database), element.referencedTable);

/** The one action of a single-action `ALTER TABLE`, or `undefined` when there are several. */
const oneAction = (statement: AlterTable): AlterTableAction | undefined =>
  statement.actions.length === 1 ? statement.actions[0]! : undefined;

/**
 * The single-action `ALTER TABLE` with the foreign key's parent renamed where it denotes the
 * missing relation (`column` absent) or the missing parent column renamed in `referencedColumns`.
 * The child columns and the constraint and index names are declarations of the new key, not
 * references to the parent, and stay.
 */
const retargetForeignKey = (
  statement: AlterTable,
  missing: Missing,
  to: string,
  column: string | undefined,
): Statement => {
  const action = oneAction(statement);
  if (action?._tag !== "AddForeignKey") {
    return statement;
  }
  const element = action.element;
  if (tableKey(parentOf(element, statement.table)) !== missing.relation) {
    return statement;
  }
  if (column === undefined) {
    return { ...statement, actions: [{ ...action, element: { ...element, referencedTable: to } }] };
  }
  return {
    ...statement,
    actions: [
      {
        ...action,
        element: {
          ...element,
          referencedColumns: element.referencedColumns.map((name) =>
            foldKey(name) === column ? to : name,
          ),
        },
      },
    ],
  };
};

/** `statement` with the missing relation renamed where the conservative walk reaches it. */
const retargetRelation = (
  statement: Statement,
  missing: Missing,
  to: string,
  referenced: boolean,
): Statement => {
  if (referenced) {
    // The statement refers to the missing relation from another object: only a foreign key's
    // parent, which `missing` identifies.
    return statement._tag === "AlterTable"
      ? retargetForeignKey(statement, missing, to, undefined)
      : statement;
  }
  switch (statement._tag) {
    case "AlterTable":
      return oneAction(statement) !== undefined && denotes(missing, statement.table)
        ? { ...statement, table: { ...statement.table, name: to } }
        : statement;
    case "DropTable":
      return statement.tables.length === 1 && denotes(missing, statement.tables[0]!)
        ? { ...statement, tables: [{ ...statement.tables[0]!, name: to }] }
        : statement;
    case "DropView":
      return statement.views.length === 1 && denotes(missing, statement.views[0]!)
        ? { ...statement, views: [{ ...statement.views[0]!, name: to }] }
        : statement;
    case "RenameTable": {
      // The `to` side declares a name; only the `from` side targets an existing relation.
      const pair = statement.renames.length === 1 ? statement.renames[0]! : undefined;
      return pair !== undefined && denotes(missing, pair.from)
        ? { ...statement, renames: [{ ...pair, from: { ...pair.from, name: to } }] }
        : statement;
    }
    default:
      return statement;
  }
};

/**
 * Whether a definition has no position or expression reference. Those references can produce an
 * `UndeclaredColumn` for the same folded name as the direct target; without this guard, retargeting
 * could silently modify another column while the edited statement replayed successfully.
 */
const hasUnambiguousDirectTarget = (action: AlterTableAction): boolean =>
  (action._tag === "ChangeColumn" || action._tag === "ModifyColumn") &&
  action.position === undefined &&
  !action.column.attributes.some((attribute) => "expression" in attribute);

/** `statement` with the missing column renamed where the conservative walk reaches it. */
const retargetColumn = (
  statement: Statement,
  missing: Missing & { readonly column: string },
  to: string,
  referenced: boolean,
): Statement => {
  if (referenced) {
    // A foreign key's parent column, which `missing` identifies.
    return statement._tag === "AlterTable"
      ? retargetForeignKey(statement, missing, to, missing.column)
      : statement;
  }
  // The direct column target of a single-action `ALTER TABLE` on the column's own table.
  if (statement._tag !== "AlterTable" || !denotes(missing, statement.table)) {
    return statement;
  }
  const action = oneAction(statement);
  if (action === undefined) {
    return statement;
  }
  const renamed = (next: AlterTableAction): Statement => ({
    ...statement,
    actions: [next],
  });
  switch (action._tag) {
    case "DropColumn":
      return foldKey(action.column) === missing.column
        ? renamed({ ...action, column: to })
        : statement;
    case "RenameColumn":
      // `target` declares the new name; only `name` targets the existing column.
      return foldKey(action.name) === missing.column ? renamed({ ...action, name: to }) : statement;
    case "ChangeColumn":
      // `column.name` declares the new name; only `name` targets the existing column.
      return hasUnambiguousDirectTarget(action) && foldKey(action.name) === missing.column
        ? renamed({ ...action, name: to })
        : statement;
    case "ModifyColumn":
      return hasUnambiguousDirectTarget(action) && foldKey(action.column.name) === missing.column
        ? renamed({ ...action, column: { ...action.column, name: to } })
        : statement;
    case "SetDefault":
    case "DropDefault":
      return foldKey(action.column) === missing.column
        ? renamed({ ...action, column: to })
        : statement;
    default:
      // Key parts, expressions, positions and foreign-key child columns are references the walk
      // does not reach, not the action's direct target.
      return statement;
  }
};

/**
 * `statement` with the missing index renamed; only a drop or rename names one directly. The
 * diagnostic must carry the folded name of the missing index: when it is absent or differs from
 * the action's own name, the rewrite refuses (`undefined`) rather than guessing from the owner
 * table alone.
 */
const retargetIndex = (
  statement: Statement,
  missing: Missing,
  to: string,
): Statement | undefined => {
  if (missing.index === undefined) {
    return undefined;
  }
  if (statement._tag !== "AlterTable" || !denotes(missing, statement.table)) {
    return statement;
  }
  const action = oneAction(statement);
  if (action === undefined) {
    return statement;
  }
  switch (action._tag) {
    case "DropIndex":
    case "RenameIndex":
      // `target` declares the new name; only `name` targets the existing index, and only when it
      // is the one the diagnostic misses.
      return foldKey(action.name) === missing.index
        ? { ...statement, actions: [{ ...action, name: to }] }
        : undefined;
    default:
      return statement;
  }
};

/**
 * `statement` with the missing named constraint renamed; only a drop names one directly. The
 * diagnostic must carry the folded name AND the kind of the missing constraint: when either is
 * absent, or the action names the other kind or a different name, the rewrite refuses
 * (`undefined`) rather than guessing from the owner table alone. A missing foreign key never
 * retargets a `DROP CHECK` of the same folded name, and the inverse.
 */
const retargetConstraint = (
  statement: Statement,
  missing: Missing,
  to: string,
): Statement | undefined => {
  if (missing.constraint === undefined || missing.constraintKind === undefined) {
    return undefined;
  }
  if (statement._tag !== "AlterTable" || !denotes(missing, statement.table)) {
    return statement;
  }
  const action = oneAction(statement);
  if (action === undefined) {
    return statement;
  }
  switch (action._tag) {
    case "DropCheck":
    case "DropForeignKey": {
      const kind = action._tag === "DropCheck" ? "check" : "foreignKey";
      return missing.constraintKind === kind && foldKey(action.name) === missing.constraint
        ? { ...statement, actions: [{ ...action, name: to }] }
        : undefined;
    }
    default:
      // `DROP PRIMARY KEY` names no constraint, and a `DROP INDEX PRIMARY` refusal is ambiguous.
      return statement;
  }
};

const isDataStatement = (statement: Statement): statement is DataStatement =>
  statement._tag === "Delete" ||
  statement._tag === "Insert" ||
  statement._tag === "Truncate" ||
  statement._tag === "Update";

/** `statement` with every column reference of its expressions replaced by `map`'s result. */
const mapExpressions = (
  statement: DataStatement,
  map: (reference: ColumnReference) => ColumnReference,
): DataStatement => {
  switch (statement._tag) {
    case "Delete":
      return statement.where === undefined
        ? statement
        : { ...statement, where: mapColumnReferences(statement.where, map) };
    case "Insert":
      return { ...statement, values: mapColumnReferences(statement.values, map) };
    case "Update":
      return {
        ...statement,
        assignments: statement.assignments.map((item) => ({
          ...item,
          value: mapColumnReferences(item.value, map),
        })),
        ...(statement.where === undefined
          ? {}
          : { where: mapColumnReferences(statement.where, map) }),
      };
    case "Truncate":
      return statement;
  }
};

/**
 * A data statement with its missing target table renamed, and the qualifiers that name it when it
 * has no alias. A qualifier that names another relation is reported as `UndeclaredTable` on the
 * target too, so a statement that has one is ambiguous (`undefined`).
 */
const retargetDataTable = (
  statement: DataStatement,
  missing: Missing,
  to: string,
): Statement | undefined => {
  let foreign = false;
  const requalified = <A extends { readonly database?: string; readonly table?: string }>(
    written: A,
  ): A => {
    if (!qualifies(statement, written)) {
      foreign = true;
      return written;
    }
    const aliased = statement._tag === "Update" && statement.alias !== undefined;
    return written.table === undefined || aliased ? written : { ...written, table: to };
  };
  const mapped = mapExpressions(statement, requalified);
  const next =
    mapped._tag === "Update"
      ? { ...mapped, assignments: mapped.assignments.map(requalified) }
      : mapped;
  if (!denotes(missing, statement.table)) {
    return statement;
  }
  return foreign ? undefined : { ...next, table: { ...next.table, name: to } };
};

/** A data statement with the missing column of its target renamed wherever it names it. */
const retargetDataColumn = (
  statement: DataStatement,
  missing: Missing & { readonly column: string },
  to: string,
): Statement => {
  if (!denotes(missing, statement.table)) {
    return statement;
  }
  const renamed = <A extends { readonly column: string }>(written: A): A =>
    foldKey(written.column) === missing.column ? { ...written, column: to } : written;
  const next = mapExpressions(statement, renamed);
  switch (next._tag) {
    case "Insert":
      return next.columns === undefined
        ? next
        : {
            ...next,
            columns: next.columns.map((column) => renamed({ column }).column),
          };
    case "Update":
      return { ...next, assignments: next.assignments.map(renamed) };
    default:
      return next;
  }
};

/**
 * `statement` with the names that denote the object `diagnostic` misses renamed to `to`;
 * `undefined` when the failure's kind cannot be retargeted. A statement that names the object in
 * no place that the walk reaches is returned unchanged.
 */
export const retargetStatement = (
  statement: Statement,
  diagnostic: DiffDiagnostic,
  to: string,
): Statement | undefined => {
  const table = diagnostic.missing?.table ?? diagnostic.table;
  const missing: Missing = {
    relation: tableKey(table),
    ...(diagnostic.missing?.constraint === undefined
      ? {}
      : { constraint: foldKey(diagnostic.missing.constraint) }),
    ...(diagnostic.missing?.constraintKind === undefined
      ? {}
      : { constraintKind: diagnostic.missing.constraintKind }),
    ...(diagnostic.missing?.index === undefined
      ? {}
      : { index: foldKey(diagnostic.missing.index) }),
  };
  // Set when the statement refers to the missing object from another object (`checkReference`),
  // so `table` and `column` name the owner rather than the missing object. Only the relation and
  // column cases read it: an index or constraint name carried by `missing` identifies a direct
  // target on the owner table, which those rewriters compare against the action's own name.
  const referenced = diagnostic.missing !== undefined;
  switch (diagnostic.code) {
    case "UndeclaredTable":
    case "UndeclaredView":
      return isDataStatement(statement)
        ? retargetDataTable(statement, missing, to)
        : retargetRelation(statement, missing, to, referenced);
    case "UndeclaredColumn": {
      const column = diagnostic.missing?.column ?? diagnostic.column;
      if (column === undefined) {
        return undefined;
      }
      const absent = { ...missing, column: foldKey(column) };
      return isDataStatement(statement)
        ? retargetDataColumn(statement, absent, to)
        : retargetColumn(statement, absent, to, referenced);
    }
    case "UndeclaredIndex":
      return retargetIndex(statement, missing, to);
    case "UndeclaredConstraint":
      return retargetConstraint(statement, missing, to);
    default:
      // `UndeclaredNamespace`, `UnknownTable`, `UnknownColumn` and every other code stay
      // unsupported.
      return undefined;
  }
};
