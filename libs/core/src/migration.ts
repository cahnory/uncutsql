import type { DatabaseDiff, DropGuard, EnumValueRename, TableAlteration } from "./diff.ts";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseFunction,
  DatabaseNamespace,
  DatabaseSequence,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
} from "./model.ts";

interface TableProcedure {
  readonly after: DatabaseTable;
  readonly before: DatabaseTable;
  readonly changes: readonly TableAlteration[];
}
/** Logical procedures, not execution order or physical operations such as a rebuild. */
export type MigrationProcedure =
  | { readonly _tag: "CreateNamespace" | "DropNamespace"; readonly namespace: DatabaseNamespace }
  | {
      readonly _tag: "AlterNamespace";
      readonly after: DatabaseNamespace;
      readonly before: DatabaseNamespace;
    }
  | { readonly _tag: "CreateEnum" | "DropEnum"; readonly enum: DatabaseEnum }
  | {
      readonly _tag: "RenameEnum" | "AlterEnum";
      readonly after: DatabaseEnum;
      readonly before: DatabaseEnum;
      /** Labels to rename; other label differences are additions, removals or order. */
      readonly values: readonly EnumValueRename[];
    }
  | { readonly _tag: "CreateExtension" | "DropExtension"; readonly extension: DatabaseExtension }
  | {
      /** Changes the pinned version. */
      readonly _tag: "UpdateExtension";
      readonly after: DatabaseExtension;
      readonly before: DatabaseExtension;
    }
  | {
      /** Changes the schema. */
      readonly _tag: "MoveExtension";
      readonly after: DatabaseExtension;
      readonly before: DatabaseExtension;
    }
  | { readonly _tag: "CreateFunction" | "DropFunction"; readonly function: DatabaseFunction }
  | {
      readonly _tag: "ReplaceFunction";
      readonly after: DatabaseFunction;
      readonly before: DatabaseFunction;
    }
  | { readonly _tag: "CreateSequence" | "DropSequence"; readonly sequence: DatabaseSequence }
  | {
      readonly _tag: "AlterSequence" | "RenameSequence";
      readonly after: DatabaseSequence;
      readonly before: DatabaseSequence;
    }
  | { readonly _tag: "CreateTrigger" | "DropTrigger"; readonly trigger: DatabaseTrigger }
  | {
      readonly _tag: "ReplaceTrigger";
      readonly after: DatabaseTrigger;
      readonly before: DatabaseTrigger;
    }
  | { readonly _tag: "CreateView" | "DropView"; readonly view: DatabaseView }
  | { readonly _tag: "ReplaceView"; readonly after: DatabaseView; readonly before: DatabaseView }
  | { readonly _tag: "CreateTable"; readonly table: DatabaseTable }
  | { readonly _tag: "DropTable"; readonly table: DatabaseTable }
  | (TableProcedure & { readonly _tag: "AlterTable" })
  | (TableProcedure & { readonly _tag: "RenameTable" });
export interface DatabaseMigration {
  readonly dropGuards?: readonly DropGuard[];
  readonly procedures: readonly MigrationProcedure[];
}

/** Low-level logical lowering of caller-approved intent. Resolve migration decisions first in user-facing workflows. */
export const planDatabaseMigration = (diff: DatabaseDiff): DatabaseMigration => ({
  ...(diff.dropGuards ? { dropGuards: diff.dropGuards } : {}),
  procedures: diff.changes.map((change): MigrationProcedure => {
    switch (change._tag) {
      case "NamespaceAdded":
      case "NamespaceRemoved":
        return {
          _tag: change._tag === "NamespaceAdded" ? "CreateNamespace" : "DropNamespace",
          namespace: change.namespace,
        };
      case "NamespaceChanged":
        return { _tag: "AlterNamespace", after: change.after, before: change.before };
      case "EnumAdded":
      case "EnumRemoved":
        return { _tag: change._tag === "EnumAdded" ? "CreateEnum" : "DropEnum", enum: change.enum };
      case "EnumRenamed":
      case "EnumChanged":
        return {
          _tag: change._tag === "EnumRenamed" ? "RenameEnum" : "AlterEnum",
          after: change.after,
          before: change.before,
          values: change.values,
        };
      case "ExtensionAdded":
      case "ExtensionRemoved":
        return {
          _tag: change._tag === "ExtensionAdded" ? "CreateExtension" : "DropExtension",
          extension: change.extension,
        };
      case "ExtensionVersionChanged":
      case "ExtensionSchemaChanged":
        return change._tag === "ExtensionVersionChanged"
          ? { _tag: "UpdateExtension", after: change.after, before: change.before }
          : { _tag: "MoveExtension", after: change.after, before: change.before };
      case "FunctionAdded":
      case "FunctionRemoved":
        return {
          _tag: change._tag === "FunctionAdded" ? "CreateFunction" : "DropFunction",
          function: change.function,
        };
      case "FunctionChanged":
        return { _tag: "ReplaceFunction", after: change.after, before: change.before };
      case "SequenceAdded":
      case "SequenceRemoved":
        return {
          _tag: change._tag === "SequenceAdded" ? "CreateSequence" : "DropSequence",
          sequence: change.sequence,
        };
      case "SequenceChanged":
        return { _tag: "AlterSequence", after: change.after, before: change.before };
      case "SequenceRenamed":
        return { _tag: "RenameSequence", after: change.after, before: change.before };
      case "TriggerAdded":
      case "TriggerRemoved":
        return {
          _tag: change._tag === "TriggerAdded" ? "CreateTrigger" : "DropTrigger",
          trigger: change.trigger,
        };
      case "TriggerChanged":
        return { _tag: "ReplaceTrigger", after: change.after, before: change.before };
      case "ViewAdded":
      case "ViewRemoved":
        return { _tag: change._tag === "ViewAdded" ? "CreateView" : "DropView", view: change.view };
      case "ViewChanged":
        return { _tag: "ReplaceView", after: change.after, before: change.before };
      case "TableAdded":
        return { _tag: "CreateTable", table: change.definition };
      case "TableRemoved":
        return { _tag: "DropTable", table: change.definition };
      case "TableChanged":
      case "TableRenamed":
        return {
          _tag: change._tag === "TableRenamed" ? "RenameTable" : "AlterTable",
          after: change.after,
          before: change.before,
          changes: change.changes,
        };
    }
  }),
});

/** Reverse reviewed intent, retaining rename pairs and guarding newly added data. */
export const planDownMigration = (up: DatabaseMigration): DatabaseMigration | string => {
  const procedures: MigrationProcedure[] = [];
  const dropGuards: DropGuard[] = [];
  for (const step of up.procedures) {
    switch (step._tag) {
      case "DropTable":
        return `The up migration removed table ${step.table.name}.`;
      case "CreateTable":
        dropGuards.push({ table: step.table.identity });
        procedures.push({ ...step, _tag: "DropTable" });
        break;
      case "CreateEnum":
      case "DropEnum":
        procedures.push({ ...step, _tag: step._tag === "CreateEnum" ? "DropEnum" : "CreateEnum" });
        break;
      case "RenameEnum":
      case "AlterEnum":
        procedures.push({ ...swap(step), values: step.values.map(swap) });
        break;
      case "CreateExtension":
      case "DropExtension":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateExtension" ? "DropExtension" : "CreateExtension",
        });
        break;
      case "UpdateExtension":
        return `extension ${step.after.name} cannot be downgraded from ${step.after.version} to ${step.before.version ?? "an unpinned version"}`;
      case "MoveExtension":
        procedures.push(swap(step));
        break;
      case "CreateFunction":
      case "DropFunction":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateFunction" ? "DropFunction" : "CreateFunction",
        });
        break;
      case "ReplaceFunction":
        procedures.push(swap(step));
        break;
      case "CreateSequence":
      case "DropSequence":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateSequence" ? "DropSequence" : "CreateSequence",
        });
        break;
      case "AlterSequence":
      case "RenameSequence":
        procedures.push(swap(step));
        break;
      case "CreateTrigger":
      case "DropTrigger":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateTrigger" ? "DropTrigger" : "CreateTrigger",
        });
        break;
      case "CreateView":
      case "DropView":
        procedures.push({ ...step, _tag: step._tag === "CreateView" ? "DropView" : "CreateView" });
        break;
      case "CreateNamespace":
      case "DropNamespace":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateNamespace" ? "DropNamespace" : "CreateNamespace",
        });
        break;
      case "AlterNamespace":
      case "ReplaceView":
      case "ReplaceTrigger":
        procedures.push(swap(step));
        break;
      case "AlterTable":
      case "RenameTable": {
        const changes: TableAlteration[] = [];
        for (const change of step.changes) {
          switch (change._tag) {
            case "ColumnRemoved":
              return `The up migration removed column ${step.before.name}.${change.column.name}.`;
            case "ColumnAdded":
              dropGuards.push({ column: change.column.name, table: step.after.identity });
              changes.push({ ...change, _tag: "ColumnRemoved" });
              break;
            case "IndexAdded":
            case "IndexRemoved":
              changes.push({
                ...change,
                _tag: change._tag === "IndexAdded" ? "IndexRemoved" : "IndexAdded",
              });
              break;
            default:
              if ("fields" in change && change.fields.includes("dataType")) {
                return `The up migration changed the type of ${step.before.name}.${change.before.name}.`;
              }
              changes.push(swap(change));
          }
        }
        procedures.push({ ...swap(step), changes });
      }
    }
  }
  return { procedures, ...(dropGuards.length ? { dropGuards } : {}) };
};

function swap<T extends { readonly after: unknown; readonly before: unknown }>(value: T): T {
  return { ...value, after: value.before, before: value.after };
}
