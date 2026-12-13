import type { AlterTable, AlterTableStatementAction } from "../codecs/alter-table.ts";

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
    case "SetPersistence":
    case "SetRowSecurity":
    case "SetRule":
    case "SetStatistics":
    case "SetStorage":
    case "SetTablespace":
    case "SetTriggerState":
    case "AlterConstraint":
    case "SetConstraintInheritance":
    case "Inherit":
    case "NoInherit":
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
