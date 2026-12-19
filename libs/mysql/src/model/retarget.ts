// The names of one statement that denote a missing object, renamed (ADR 0037 Decision 3). The
// walk is conservative: one `ALTER TABLE` action, one `DROP TABLE`/`DROP VIEW` target or one
// `RENAME TABLE` pair; a multi-action, ambiguous or unsupported case returns the statement
// unchanged or `undefined`, so core refuses rather than guesses. Relation identity is exact
// (`relationIdentity`/`tableKey`); column and foreign-key parent names compare folded (`foldKey`).
// Index and constraint rewriters rely on the caller pairing the diagnostic with the one-action
// statement that replay produced it for; they never infer a name from message text.
// Declaration targets (`RenameColumn.target`, `ChangeColumn.column.name`, `RenameIndex.target`,
// the `to` side of a `RENAME TABLE` pair) are never rewritten.
import { tableKey } from "@uncutsql/core";
import type { DiffDiagnostic, TableIdentity } from "@uncutsql/core";

import type { AlterTable, AlterTableAction } from "../codecs/alter-table.ts";
import type { TableName } from "../codecs/create-table/clauses.ts";
import type { ForeignKeyElement } from "../codecs/create-table/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { foreignKeyTargetDatabase } from "./constraints.ts";
import { relationIdentity } from "./identity.ts";
import { foldKey } from "./names.ts";

/** The missing object of a diagnostic: its relation by exact key, and its column folded. */
interface Missing {
  /** The folded column the relation misses; absent when the relation itself is missing. */
  readonly column?: string;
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

/** `statement` with the missing index renamed; only a drop or rename names one directly. */
const retargetIndex = (statement: Statement, missing: Missing, to: string): Statement => {
  if (statement._tag !== "AlterTable" || !denotes(missing, statement.table)) {
    return statement;
  }
  const action = oneAction(statement);
  if (action === undefined) {
    return statement;
  }
  switch (action._tag) {
    case "DropIndex":
      return { ...statement, actions: [{ ...action, name: to }] };
    case "RenameIndex":
      // `target` declares the new name; only `name` targets the existing index.
      return { ...statement, actions: [{ ...action, name: to }] };
    default:
      return statement;
  }
};

/** `statement` with the missing named constraint renamed; only a drop names one directly. */
const retargetConstraint = (statement: Statement, missing: Missing, to: string): Statement => {
  if (statement._tag !== "AlterTable" || !denotes(missing, statement.table)) {
    return statement;
  }
  const action = oneAction(statement);
  if (action === undefined) {
    return statement;
  }
  switch (action._tag) {
    case "DropCheck":
    case "DropForeignKey":
      return { ...statement, actions: [{ ...action, name: to }] };
    default:
      // `DROP PRIMARY KEY` names no constraint, and a `DROP INDEX PRIMARY` refusal is ambiguous.
      return statement;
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
  const missing: Missing = { relation: tableKey(table) };
  // Set when the statement refers to the missing object from another object (`checkReference`),
  // so `table` and `column` name the owner rather than the missing object.
  const referenced = diagnostic.missing !== undefined;
  switch (diagnostic.code) {
    case "UndeclaredTable":
    case "UndeclaredView":
      return retargetRelation(statement, missing, to, referenced);
    case "UndeclaredColumn": {
      const column = diagnostic.missing?.column ?? diagnostic.column;
      return column === undefined
        ? undefined
        : retargetColumn(statement, { ...missing, column: foldKey(column) }, to, referenced);
    }
    case "UndeclaredIndex":
      return referenced ? statement : retargetIndex(statement, missing, to);
    case "UndeclaredConstraint":
      return referenced ? statement : retargetConstraint(statement, missing, to);
    default:
      // `UndeclaredNamespace`, `UnknownTable`, `UnknownColumn` and every other code stay
      // unsupported.
      return undefined;
  }
};
