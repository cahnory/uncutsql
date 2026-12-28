import type { DatabaseTable } from "@uncutsql/core";

import type { AlterTable, AlterTableStatementAction } from "../codecs/alter-table.ts";
import {
  columnTaken,
  constraintTaken,
  inheritsDown,
  markedConstraint,
  markedNotNull,
  reachDown,
  treeChildKeys,
  treeDescendantKeys,
} from "./inheritance.ts";

/**
 * The pass of PostgreSQL 18's `AlterTablePass` (`tablecmds.c`) in which `ATPrepCmd` and
 * `ATParseTransformCmd` queue each action; a smaller pass runs first. Adding a column with its own
 * constraints applies them with the column.
 */
const alterPass = (action: AlterTableStatementAction): number => {
  switch (action._tag) {
    case "DropColumn":
    case "DropConstraint":
    case "DropDefault":
    case "DropExpression":
    case "DropIdentity":
    case "DropNotNull":
    case "SetWithoutOids":
      return 0;
    case "AlterColumnType":
      return 1;
    case "AddColumn":
      return 2;
    case "SetExpression":
      return 3;
    case "SetNotNull":
      return 7;
    case "AddConstraint":
      // A NOT NULL constraint comes after `SET NOT NULL` and before a key's own, as checked natively.
      return action.constraint._tag === "NotNull"
        ? 8
        : action.constraint._tag === "PrimaryKey" || action.constraint._tag === "Unique"
          ? 9
          : 10;
    case "AddConstraintUsingIndex":
      return 9;
    case "AddIdentity":
    case "SetDefault":
      return 10;
    case "AlterColumnOptions":
    case "ClusterOn":
    case "OwnerTo":
    case "ReplicaIdentity":
    case "ResetColumnOptions":
    case "ResetParameters":
    case "SetAccessMethod":
    case "SetColumnOptions":
    case "SetCompression":
    case "SetIdentity":
    case "SetWithoutCluster":
    case "SetParameters":
    case "SetForceRowSecurity":
    case "SetOptions":
    case "SetPersistence":
    case "SetRowSecurity":
    case "SetRule":
    case "SetStatistics":
    case "SetStorage":
    case "SetTablespace":
    case "SetTriggerState":
    case "AlterConstraint":
    case "SetConstraintInheritance":
    case "AttachPartition":
    case "DetachPartition":
    case "Inherit":
    case "NoInherit":
    case "NotOf":
    case "Of":
    case "ValidateConstraint":
      return 11;
    case "RenameColumn":
    case "RenameConstraint":
    case "RenameTable":
    case "SetSchema":
      return 12;
  }
};

/** The actions of `statement` in the order PostgreSQL applies them, with their written position. */
export const applicationOrder = ({
  actions,
}: AlterTable): readonly { readonly action: AlterTableStatementAction; readonly at: number }[] =>
  actions
    .map((action, at) => ({ action, at }))
    .sort((a, b) => alterPass(a.action) - alterPass(b.action) || a.at - b.at);

/** The actions that PostgreSQL applies to every descendant once, unless `ONLY` is written. */
const reachesAllDescendants: ReadonlySet<AlterTableStatementAction["_tag"]> = new Set([
  "AlterColumnType",
  "DropDefault",
  "DropExpression",
  "RenameColumn",
  "SetDefault",
  "SetExpression",
  "SetStatistics",
  "SetStorage",
]);

/**
 * The tables below `key` that `action` of `statement` changes, read on the structure before it
 * (ADR 0056 Decision 4.2): none for `ONLY` where PostgreSQL does not recurse, and for the actions it
 * keeps on the named table. An action that adds or drops a column or a constraint goes one level at
 * a time and stops where the child already holds it, or keeps it. `ONLY … DROP COLUMN` and
 * `DROP CONSTRAINT` still change the marks of the children.
 */
export const reachedTables = (
  relations: ReadonlyMap<string, DatabaseTable>,
  key: string,
  statement: AlterTable,
  action: AlterTableStatementAction,
): readonly string[] => {
  const table = relations.get(key);
  if (table === undefined || treeChildKeys(relations, key).length === 0) {
    return [];
  }
  const only = statement.only === true;
  const all = () => (only ? [] : treeDescendantKeys(relations, key));
  if (reachesAllDescendants.has(action._tag)) {
    return all();
  }
  switch (action._tag) {
    case "AddColumn": {
      const { name } = action.column;
      // PostgreSQL locks every descendant; a child with the column merges and goes on only for a
      // constraint it lacks, so the descendants are all listed.
      return only || table.columns.some((column) => column.name === name)
        ? []
        : treeDescendantKeys(relations, key);
    }
    case "DropColumn": {
      return table.columns.some((column) => column.name === action.column)
        ? reachDown(relations, key, (child) => "drop" in columnTaken(child, action.column, only))
        : [];
    }
    case "DropConstraint":
    case "DropNotNull": {
      const item =
        action._tag === "DropConstraint"
          ? markedConstraint(table, action.name)
          : markedNotNull(table, action.column);
      return item === undefined || !inheritsDown(item)
        ? []
        : reachDown(relations, key, (child) => "drop" in constraintTaken(child, item, only));
    }
    case "SetNotNull": {
      return only || markedNotNull(table, action.column) !== undefined
        ? []
        : reachDown(relations, key, (child) => markedNotNull(child, action.column) === undefined);
    }
    case "AddConstraint": {
      const added = action.constraint;
      return added._tag === "PrimaryKey"
        ? treeDescendantKeys(relations, key)
        : (added._tag === "Check" || added._tag === "NotNull") && added.noInherit !== true
          ? all()
          : [];
    }
    case "AddConstraintUsingIndex": {
      return action.key === "PrimaryKey" ? treeDescendantKeys(relations, key) : [];
    }
    case "RenameConstraint":
    case "ValidateConstraint": {
      const item = markedConstraint(table, action.name);
      return item === undefined || !inheritsDown(item) ? [] : all();
    }
    case "SetConstraintInheritance": {
      return treeChildKeys(relations, key);
    }
    default: {
      return [];
    }
  }
};
