import type { TypeChangeSupport } from "./dialect.ts";
import {
  downOnlyRows,
  invertedEnumRenames,
  pairedColumns,
  recreatedVirtualTables,
  virtualTableAnswers,
} from "./diff.ts";
import type {
  DatabaseDiff,
  DropGuard,
  EnumValueRename,
  MigratedSubject,
  TableAlteration,
  TypeChangeAnswer,
} from "./diff.ts";
import { tableKey } from "./model.ts";
import type {
  CommentTarget,
  DatabaseAccessMethod,
  DatabaseCast,
  DatabaseCollation,
  DatabaseColumn,
  DatabaseConversion,
  DatabaseDefaultPrivileges,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseEventTrigger,
  DatabaseExtension,
  DatabaseForeignData,
  DatabaseFunction,
  DatabaseLanguage,
  DatabaseNamespace,
  DatabaseOperator,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  DatabasePolicy,
  DatabasePrivilegeItem,
  DatabasePublication,
  DatabasePublicationMember,
  DatabaseRule,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseStatistics,
  DatabaseSubscription,
  DatabaseTable,
  DatabaseTextSearchObject,
  DatabaseTransform,
  DatabaseTrigger,
  DatabaseType,
  DatabaseView,
  DatabaseVirtualTable,
  TableIdentity,
} from "./model.ts";

/** The members that publication member procedures name, for the refusals of a dialect. */
export const procedureMembers = (
  procedures: readonly MigrationProcedure[],
): readonly DatabasePublicationMember[] =>
  procedures.flatMap((procedure) => {
    switch (procedure._tag) {
      case "CreatePublicationMember":
      case "DropPublicationMember":
        return [procedure.member];
      case "AlterPublicationMember":
        return [procedure.before, procedure.after];
      default:
        return [];
    }
  });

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
  | { readonly _tag: "CreateType" | "DropType"; readonly type: DatabaseType }
  | {
      readonly _tag: "AlterType" | "RenameType";
      readonly after: DatabaseType;
      /** Attributes the reviewer renamed, before → after (ADR 0057 Decision 6.2). */
      readonly attributeRenames?: ReadonlyMap<string, string>;
      readonly before: DatabaseType;
    }
  | { readonly _tag: "CreateDomain" | "DropDomain"; readonly domain: DatabaseDomain }
  | {
      readonly _tag: "AlterDomain" | "RenameDomain";
      readonly after: DatabaseDomain;
      readonly before: DatabaseDomain;
    }
  | { readonly _tag: "CreateCollation" | "DropCollation"; readonly collation: DatabaseCollation }
  | {
      readonly _tag: "AlterCollation" | "RenameCollation";
      readonly after: DatabaseCollation;
      readonly before: DatabaseCollation;
    }
  | {
      readonly _tag: "CreateEventTrigger" | "DropEventTrigger";
      readonly eventTrigger: DatabaseEventTrigger;
    }
  | {
      readonly _tag: "AlterEventTrigger";
      readonly after: DatabaseEventTrigger;
      readonly before: DatabaseEventTrigger;
    }
  | { readonly _tag: "CreateLanguage" | "DropLanguage"; readonly language: DatabaseLanguage }
  | {
      readonly _tag: "AlterLanguage";
      readonly after: DatabaseLanguage;
      readonly before: DatabaseLanguage;
    }
  | { readonly _tag: "CreateTransform" | "DropTransform"; readonly transform: DatabaseTransform }
  | {
      readonly _tag: "AlterTransform";
      readonly after: DatabaseTransform;
      readonly before: DatabaseTransform;
    }
  | {
      readonly _tag: "CreateAccessMethod" | "DropAccessMethod";
      readonly accessMethod: DatabaseAccessMethod;
    }
  | {
      readonly _tag: "AlterAccessMethod";
      readonly after: DatabaseAccessMethod;
      readonly before: DatabaseAccessMethod;
    }
  | {
      readonly _tag: "CreateConversion" | "DropConversion";
      readonly conversion: DatabaseConversion;
    }
  | {
      readonly _tag: "AlterConversion";
      readonly after: DatabaseConversion;
      readonly before: DatabaseConversion;
    }
  | { readonly _tag: "CreateOperator" | "DropOperator"; readonly operator: DatabaseOperator }
  | {
      readonly _tag: "AlterOperator";
      readonly after: DatabaseOperator;
      readonly before: DatabaseOperator;
    }
  | { readonly _tag: "CreateCast" | "DropCast"; readonly cast: DatabaseCast }
  | {
      readonly _tag: "AlterCast";
      readonly after: DatabaseCast;
      readonly before: DatabaseCast;
    }
  /** A family is created or dropped with the classes listed inside it. */
  | {
      readonly _tag: "CreateOperatorFamily" | "DropOperatorFamily";
      readonly family: DatabaseOperatorFamily;
    }
  | {
      readonly _tag: "AlterOperatorFamily";
      readonly after: DatabaseOperatorFamily;
      readonly before: DatabaseOperatorFamily;
    }
  /** `family` is the class's family, by identity and access method. */
  | {
      readonly _tag: "CreateOperatorClass" | "DropOperatorClass";
      readonly family: { readonly identity: TableIdentity; readonly method: string };
      readonly operatorClass: DatabaseOperatorClass;
    }
  | {
      readonly _tag: "AlterOperatorClass";
      readonly after: DatabaseOperatorClass;
      readonly before: DatabaseOperatorClass;
      readonly family: { readonly identity: TableIdentity; readonly method: string };
    }
  | {
      readonly _tag: "CreateTextSearchObject" | "DropTextSearchObject";
      readonly textSearch: DatabaseTextSearchObject;
    }
  | {
      readonly _tag: "AlterTextSearchObject";
      readonly after: DatabaseTextSearchObject;
      readonly before: DatabaseTextSearchObject;
    }
  | {
      readonly _tag: "CreateForeignData" | "DropForeignData";
      readonly foreignData: DatabaseForeignData;
    }
  | {
      readonly _tag: "AlterForeignData";
      readonly after: DatabaseForeignData;
      readonly before: DatabaseForeignData;
    }
  | {
      readonly _tag: "CreatePublication" | "DropPublication";
      readonly publication: DatabasePublication;
    }
  | {
      readonly _tag: "AlterPublication";
      readonly after: DatabasePublication;
      readonly before: DatabasePublication;
    }
  | {
      readonly _tag: "CreatePublicationMember" | "DropPublicationMember";
      readonly member: DatabasePublicationMember;
    }
  | {
      readonly _tag: "AlterPublicationMember";
      readonly after: DatabasePublicationMember;
      readonly before: DatabasePublicationMember;
    }
  | {
      /** Sets, changes or (without `after`) removes the label of an object for one provider. */
      readonly _tag: "SetSecurityLabel";
      readonly after?: string;
      readonly before?: string;
      readonly provider?: string;
      readonly target: CommentTarget;
    }
  | {
      /** Turns the access list of an object into another; an absent side is the default list. */
      readonly _tag: "SetPrivileges";
      readonly after?: readonly DatabasePrivilegeItem[];
      readonly before?: readonly DatabasePrivilegeItem[];
      readonly target: CommentTarget;
    }
  | {
      /** Turns default privileges into others; an absent side is the default. */
      readonly _tag: "SetDefaultPrivileges";
      readonly after?: readonly DatabasePrivilegeItem[];
      readonly before?: readonly DatabasePrivilegeItem[];
      readonly objects: DatabaseDefaultPrivileges["objects"];
      readonly role: string;
      readonly schema?: string;
    }
  | {
      readonly _tag: "CreateSubscription" | "DropSubscription";
      readonly subscription: DatabaseSubscription;
    }
  | {
      readonly _tag: "AlterSubscription";
      readonly after: DatabaseSubscription;
      readonly before: DatabaseSubscription;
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
  | { readonly _tag: "CreateRule" | "DropRule"; readonly rule: DatabaseRule }
  | { readonly _tag: "ReplaceRule"; readonly after: DatabaseRule; readonly before: DatabaseRule }
  | { readonly _tag: "CreatePolicy" | "DropPolicy"; readonly policy: DatabasePolicy }
  | {
      readonly _tag: "AlterPolicy";
      readonly after: DatabasePolicy;
      readonly before: DatabasePolicy;
    }
  | {
      readonly _tag: "CreateStatistics" | "DropStatistics";
      readonly statistics: DatabaseStatistics;
    }
  | {
      readonly _tag: "AlterStatistics";
      readonly after: DatabaseStatistics;
      readonly before: DatabaseStatistics;
    }
  | { readonly _tag: "CreateTrigger" | "DropTrigger"; readonly trigger: DatabaseTrigger }
  | {
      readonly _tag: "ReplaceTrigger";
      readonly after: DatabaseTrigger;
      readonly before: DatabaseTrigger;
    }
  | { readonly _tag: "CreateView" | "DropView"; readonly view: DatabaseView }
  | {
      readonly _tag: "CreateVirtualTable" | "DropVirtualTable";
      readonly virtualTable: DatabaseVirtualTable;
    }
  | {
      readonly _tag: "ReplaceVirtualTable";
      readonly after: DatabaseVirtualTable;
      readonly before: DatabaseVirtualTable;
      /** How the new table gets the rows; absent: it is created empty. */
      readonly rows?: "copy" | "rebuild";
    }
  | {
      readonly _tag: "RenameVirtualTable";
      readonly after: DatabaseVirtualTable;
      readonly before: DatabaseVirtualTable;
    }
  | { readonly _tag: "ReplaceView"; readonly after: DatabaseView; readonly before: DatabaseView }
  | { readonly _tag: "CreateTable"; readonly table: DatabaseTable }
  | { readonly _tag: "DropTable"; readonly table: DatabaseTable }
  | (TableProcedure & { readonly _tag: "AlterTable" })
  | (TableProcedure & { readonly _tag: "RenameTable" })
  | {
      /** Sets, changes or (without `after`) removes the comment of an object that both models hold. */
      readonly _tag: "SetComment";
      readonly after?: string;
      readonly before?: string;
      readonly target: CommentTarget;
    };
export interface DatabaseMigration {
  /**
   * The caller will insert carried data statements (ADR 0050 Decision 1): the dialect lowers with
   * its expand, fill and contract layout even without a `migrate` subject. `planDownMigration`
   * copies it; `planDatabaseMigration` never sets it.
   */
  readonly carry?: true;
  /**
   * Set only on the plans of `planDownMigration` (ADR 0047 Decision 6). `recreated` lists what down
   * creates again, empty, because up removed it with `migrate`, named as the parent names it.
   */
  readonly down?: { readonly recreated: readonly MigratedSubject[] };
  readonly dropGuards?: readonly DropGuard[];
  readonly migrations?: DatabaseDiff["migrations"];
  readonly procedures: readonly MigrationProcedure[];
  readonly typeChanges?: readonly TypeChangeAnswer[];
}

/** Low-level logical lowering of caller-approved intent. Resolve migration decisions first in user-facing workflows. */
export const planDatabaseMigration = (diff: DatabaseDiff): DatabaseMigration => ({
  ...(diff.dropGuards ? { dropGuards: diff.dropGuards } : {}),
  ...(diff.migrations ? { migrations: diff.migrations } : {}),
  ...(diff.typeChanges ? { typeChanges: diff.typeChanges } : {}),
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
      case "TypeAdded":
      case "TypeRemoved":
        return { _tag: change._tag === "TypeAdded" ? "CreateType" : "DropType", type: change.type };
      case "TypeChanged":
      case "TypeRenamed":
        return {
          _tag: change._tag === "TypeRenamed" ? "RenameType" : "AlterType",
          after: change.after,
          before: change.before,
          ...(change.attributeRenames ? { attributeRenames: change.attributeRenames } : {}),
        };
      case "DomainAdded":
      case "DomainRemoved":
        return {
          _tag: change._tag === "DomainAdded" ? "CreateDomain" : "DropDomain",
          domain: change.domain,
        };
      case "DomainChanged":
      case "DomainRenamed":
        return {
          _tag: change._tag === "DomainRenamed" ? "RenameDomain" : "AlterDomain",
          after: change.after,
          before: change.before,
        };
      case "CollationAdded":
      case "CollationRemoved":
        return {
          _tag: change._tag === "CollationAdded" ? "CreateCollation" : "DropCollation",
          collation: change.collation,
        };
      case "CollationChanged":
      case "CollationRenamed":
        return {
          _tag: change._tag === "CollationRenamed" ? "RenameCollation" : "AlterCollation",
          after: change.after,
          before: change.before,
        };
      case "EventTriggerAdded":
      case "EventTriggerRemoved":
        return {
          _tag: change._tag === "EventTriggerAdded" ? "CreateEventTrigger" : "DropEventTrigger",
          eventTrigger: change.eventTrigger,
        };
      case "EventTriggerChanged":
        return { _tag: "AlterEventTrigger", after: change.after, before: change.before };
      case "LanguageAdded":
      case "LanguageRemoved":
        return {
          _tag: change._tag === "LanguageAdded" ? "CreateLanguage" : "DropLanguage",
          language: change.language,
        };
      case "LanguageChanged":
        return { _tag: "AlterLanguage", after: change.after, before: change.before };
      case "TransformAdded":
      case "TransformRemoved":
        return {
          _tag: change._tag === "TransformAdded" ? "CreateTransform" : "DropTransform",
          transform: change.transform,
        };
      case "TransformChanged":
        return { _tag: "AlterTransform", after: change.after, before: change.before };
      case "AccessMethodAdded":
      case "AccessMethodRemoved":
        return {
          _tag: change._tag === "AccessMethodAdded" ? "CreateAccessMethod" : "DropAccessMethod",
          accessMethod: change.accessMethod,
        };
      case "AccessMethodChanged":
        return { _tag: "AlterAccessMethod", after: change.after, before: change.before };
      case "ConversionAdded":
      case "ConversionRemoved":
        return {
          _tag: change._tag === "ConversionAdded" ? "CreateConversion" : "DropConversion",
          conversion: change.conversion,
        };
      case "ConversionChanged":
        return { _tag: "AlterConversion", after: change.after, before: change.before };
      case "OperatorAdded":
      case "OperatorRemoved":
        return {
          _tag: change._tag === "OperatorAdded" ? "CreateOperator" : "DropOperator",
          operator: change.operator,
        };
      case "OperatorChanged":
        return { _tag: "AlterOperator", after: change.after, before: change.before };
      case "CastAdded":
      case "CastRemoved":
        return {
          _tag: change._tag === "CastAdded" ? "CreateCast" : "DropCast",
          cast: change.cast,
        };
      case "CastChanged":
        return { _tag: "AlterCast", after: change.after, before: change.before };
      case "PublicationAdded":
      case "PublicationRemoved":
        return {
          _tag: change._tag === "PublicationAdded" ? "CreatePublication" : "DropPublication",
          publication: change.publication,
        };
      case "PublicationChanged":
        return { _tag: "AlterPublication", after: change.after, before: change.before };
      case "PublicationMemberAdded":
      case "PublicationMemberRemoved":
        return {
          _tag:
            change._tag === "PublicationMemberAdded"
              ? "CreatePublicationMember"
              : "DropPublicationMember",
          member: change.member,
        };
      case "PublicationMemberChanged":
        return { _tag: "AlterPublicationMember", after: change.after, before: change.before };
      case "SubscriptionAdded":
      case "SubscriptionRemoved":
        return {
          _tag: change._tag === "SubscriptionAdded" ? "CreateSubscription" : "DropSubscription",
          subscription: change.subscription,
        };
      case "SubscriptionChanged":
        return { _tag: "AlterSubscription", after: change.after, before: change.before };
      case "SecurityLabelAdded":
      case "SecurityLabelRemoved": {
        const { label, provider, target } = change.securityLabel;
        const added = change._tag === "SecurityLabelAdded";
        return {
          _tag: "SetSecurityLabel",
          target,
          ...(provider === undefined ? {} : { provider }),
          ...(added ? { after: label } : { before: label }),
        };
      }
      case "SecurityLabelChanged":
        return {
          _tag: "SetSecurityLabel",
          after: change.after.label,
          before: change.before.label,
          target: change.after.target,
          ...(change.after.provider === undefined ? {} : { provider: change.after.provider }),
        };
      case "PrivilegesAdded":
      case "PrivilegesRemoved": {
        const { items, target } = change.privileges;
        const added = change._tag === "PrivilegesAdded";
        return { _tag: "SetPrivileges", target, ...(added ? { after: items } : { before: items }) };
      }
      case "PrivilegesChanged":
        return {
          _tag: "SetPrivileges",
          after: change.after.items,
          before: change.before.items,
          target: change.after.target,
        };
      case "DefaultPrivilegesAdded":
      case "DefaultPrivilegesRemoved": {
        const { items, ...entry } = change.defaultPrivileges;
        const added = change._tag === "DefaultPrivilegesAdded";
        return {
          _tag: "SetDefaultPrivileges",
          ...entry,
          ...(added ? { after: items } : { before: items }),
        };
      }
      case "DefaultPrivilegesChanged": {
        const { items, ...entry } = change.after;
        return {
          _tag: "SetDefaultPrivileges",
          ...entry,
          after: items,
          before: change.before.items,
        };
      }
      case "OperatorFamilyAdded":
      case "OperatorFamilyRemoved":
        return {
          _tag:
            change._tag === "OperatorFamilyAdded" ? "CreateOperatorFamily" : "DropOperatorFamily",
          family: change.family,
        };
      case "OperatorFamilyChanged":
        return { _tag: "AlterOperatorFamily", after: change.after, before: change.before };
      case "OperatorClassAdded":
      case "OperatorClassRemoved":
        return {
          _tag: change._tag === "OperatorClassAdded" ? "CreateOperatorClass" : "DropOperatorClass",
          family: change.family,
          operatorClass: change.operatorClass,
        };
      case "OperatorClassChanged":
        return {
          _tag: "AlterOperatorClass",
          after: change.after,
          before: change.before,
          family: change.family,
        };
      case "TextSearchObjectAdded":
      case "TextSearchObjectRemoved":
        return {
          _tag:
            change._tag === "TextSearchObjectAdded"
              ? "CreateTextSearchObject"
              : "DropTextSearchObject",
          textSearch: change.textSearch,
        };
      case "TextSearchObjectChanged":
        return { _tag: "AlterTextSearchObject", after: change.after, before: change.before };
      case "ForeignDataAdded":
      case "ForeignDataRemoved":
        return {
          _tag: change._tag === "ForeignDataAdded" ? "CreateForeignData" : "DropForeignData",
          foreignData: change.foreignData,
        };
      case "ForeignDataChanged":
        return { _tag: "AlterForeignData", after: change.after, before: change.before };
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
      case "RuleAdded":
      case "RuleRemoved":
        return {
          _tag: change._tag === "RuleAdded" ? "CreateRule" : "DropRule",
          rule: change.rule,
        };
      case "RuleChanged":
        return { _tag: "ReplaceRule", after: change.after, before: change.before };
      case "PolicyAdded":
      case "PolicyRemoved":
        return {
          _tag: change._tag === "PolicyAdded" ? "CreatePolicy" : "DropPolicy",
          policy: change.policy,
        };
      case "PolicyChanged":
        return { _tag: "AlterPolicy", after: change.after, before: change.before };
      case "StatisticsAdded":
      case "StatisticsRemoved":
        return {
          _tag: change._tag === "StatisticsAdded" ? "CreateStatistics" : "DropStatistics",
          statistics: change.statistics,
        };
      case "StatisticsChanged":
        return { _tag: "AlterStatistics", after: change.after, before: change.before };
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
      case "VirtualTableAdded":
      case "VirtualTableRemoved":
        return {
          _tag: change._tag === "VirtualTableAdded" ? "CreateVirtualTable" : "DropVirtualTable",
          virtualTable: change.virtualTable,
        };
      case "VirtualTableChanged": {
        const { _tag, ...replaced } = change;
        return { _tag: "ReplaceVirtualTable", ...replaced };
      }
      case "VirtualTableRenamed":
        return { _tag: "RenameVirtualTable", after: change.after, before: change.before };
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
      case "CommentChanged": {
        const { _tag, ...comment } = change;
        return { _tag: "SetComment", ...comment };
      }
    }
  }),
});

/** Names a comment target of the `up` migration's after model as its before model names it. */
const targetBeforeRenames = (up: DatabaseMigration) => {
  const tables = new Map<string, TableIdentity>();
  const columns = new Map<string, Map<string, string>>();
  const sequences = new Map<string, TableIdentity>();
  const enums = new Map<string, TableIdentity>();
  const types = new Map<string, TableIdentity>();
  const domains = new Map<string, TableIdentity>();
  for (const step of up.procedures) {
    if (step._tag === "AlterTable" || step._tag === "RenameTable") {
      const key = tableKey(step.after.identity);
      if (step._tag === "RenameTable") {
        tables.set(key, step.before.identity);
      }
      const renamed = new Map<string, string>();
      for (const change of step.changes) {
        if (change._tag === "ColumnRenamed") {
          renamed.set(change.after.key, change.before.key);
        }
      }
      columns.set(key, renamed);
    } else if (step._tag === "RenameSequence") {
      sequences.set(tableKey(step.after.identity), step.before.identity);
    } else if (step._tag === "RenameEnum") {
      enums.set(tableKey(step.after.identity), step.before.identity);
    } else if (step._tag === "RenameType") {
      types.set(tableKey(step.after.identity), step.before.identity);
    } else if (step._tag === "RenameDomain") {
      domains.set(tableKey(step.after.identity), step.before.identity);
    }
  }
  const renamed = (names: ReadonlyMap<string, TableIdentity>, identity: TableIdentity) =>
    names.get(tableKey(identity)) ?? identity;
  return (target: CommentTarget): CommentTarget => {
    switch (target.kind) {
      case "table":
        return { ...target, identity: renamed(tables, target.identity) };
      case "sequence":
        return { ...target, identity: renamed(sequences, target.identity) };
      case "enum":
        return { ...target, identity: renamed(enums, target.identity) };
      case "domain":
        return { ...target, identity: renamed(domains, target.identity) };
      // A type target may name the row type of a table.
      case "type":
        return { ...target, identity: renamed(types, renamed(tables, target.identity)) };
      case "column":
        return {
          ...target,
          column: columns.get(tableKey(target.table))?.get(target.column) ?? target.column,
          table: renamed(tables, target.table),
        };
      case "index":
      case "constraint":
        return { ...target, table: renamed(tables, target.table) };
      case "trigger":
      case "rule":
      case "policy":
        return { ...target, target: renamed(tables, target.target) };
      default:
        return target;
    }
  };
};

/** What classifies down's conversions: up's two schemas and the dialect's hook. */
export interface DownConversions {
  /** Up's target schema. */
  readonly after: DatabaseSchema;
  /** Up's parent schema. */
  readonly before: DatabaseSchema;
  readonly typeChange: TypeChangeSupport;
}

const columnKey = (table: TableIdentity, column: string) =>
  JSON.stringify([tableKey(table), column]);

/** Down's `migrate` answers: one per column up retyped with `migrate`, on the inverted pair. */
const downTypeChanges = (
  up: DatabaseMigration,
  migrated: ReadonlySet<string>,
  conversions?: DownConversions,
): TypeChangeAnswer[] => {
  const renames = invertedEnumRenames(
    up.procedures.flatMap((step) =>
      step._tag === "RenameEnum" || step._tag === "AlterEnum" ? [step] : [],
    ),
  );
  const classify = (
    table: TableProcedure,
    column: { readonly after: DatabaseColumn; readonly before: DatabaseColumn },
  ) =>
    conversions?.typeChange.classify({
      after: { column: column.before, schema: conversions.before, table: table.before },
      before: { column: column.after, schema: conversions.after, table: table.after },
      ...(renames ? { enumRenames: renames } : {}),
    });
  return up.procedures.flatMap((step) =>
    step._tag === "AlterTable" || step._tag === "RenameTable"
      ? pairedColumns(step.before, step.after, step.changes)
          .filter((pair) => migrated.has(columnKey(step.before.identity, pair.before.name)))
          .map((pair): TypeChangeAnswer => {
            const classification = classify(step, pair);
            return {
              ...(classification ? { classification } : {}),
              column: pair.after.name,
              migrate: true,
              table: step.after.identity,
            };
          })
      : [],
  );
};

/**
 * Reverse reviewed intent, retaining rename pairs and guarding newly added data. What up removed or
 * retyped with `migrate` is mirrored; any other removal or type change returns why there is no down.
 */
export const planDownMigration = (
  up: DatabaseMigration,
  conversions?: DownConversions,
): DatabaseMigration | string => {
  const recreated = up.migrations ?? [];
  const removed = new Set(
    recreated.flatMap((subject) =>
      "enum" in subject
        ? []
        : [
            subject.column === undefined
              ? tableKey(subject.table)
              : columnKey(subject.table, subject.column),
          ],
    ),
  );
  const retyped = new Set(
    (up.typeChanges ?? []).flatMap((answer) =>
      answer.migrate ? [columnKey(answer.table, answer.column)] : [],
    ),
  );
  const procedures: MigrationProcedure[] = [];
  const dropGuards: DropGuard[] = [];
  const downTarget = targetBeforeRenames(up);
  const virtual = conversions?.typeChange.virtualTables;
  const memberBeforeRenames = (member: DatabasePublicationMember): DatabasePublicationMember => {
    const target = downTarget({ identity: member.table, kind: "table" });
    return "identity" in target ? { ...member, table: target.identity } : member;
  };
  for (const step of up.procedures) {
    switch (step._tag) {
      case "SetComment": {
        const { after, before, target } = step;
        procedures.push({
          _tag: "SetComment",
          ...(before === undefined ? {} : { after: before }),
          ...(after === undefined ? {} : { before: after }),
          target: downTarget(target),
        });
        break;
      }
      case "SetSecurityLabel": {
        const { after, before, provider, target } = step;
        procedures.push({
          _tag: "SetSecurityLabel",
          ...(provider === undefined ? {} : { provider }),
          ...(before === undefined ? {} : { after: before }),
          ...(after === undefined ? {} : { before: after }),
          target: downTarget(target),
        });
        break;
      }
      case "SetPrivileges": {
        const { after, before, target } = step;
        procedures.push({
          _tag: "SetPrivileges",
          ...(before === undefined ? {} : { after: before }),
          ...(after === undefined ? {} : { before: after }),
          target: downTarget(target),
        });
        break;
      }
      case "SetDefaultPrivileges": {
        const { after, before, ...entry } = step;
        procedures.push({
          ...entry,
          ...(before === undefined ? {} : { after: before }),
          ...(after === undefined ? {} : { before: after }),
        });
        break;
      }
      case "DropTable":
        if (!removed.has(tableKey(step.table.identity))) {
          return `The up migration removed table ${step.table.name}.`;
        }
        procedures.push({ ...step, _tag: "CreateTable" });
        break;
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
      case "CreateType":
      case "DropType":
        procedures.push({ ...step, _tag: step._tag === "CreateType" ? "DropType" : "CreateType" });
        break;
      case "AlterType":
      case "RenameType":
        procedures.push({
          ...swap(step),
          ...(step.attributeRenames
            ? {
                attributeRenames: new Map(
                  [...step.attributeRenames].map(([from, to]) => [to, from] as const),
                ),
              }
            : {}),
        });
        break;
      case "AlterDomain":
      case "RenameDomain":
      case "AlterCollation":
      case "RenameCollation":
        procedures.push(swap(step));
        break;
      case "CreateDomain":
      case "DropDomain":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateDomain" ? "DropDomain" : "CreateDomain",
        });
        break;
      case "CreateCollation":
      case "DropCollation":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateCollation" ? "DropCollation" : "CreateCollation",
        });
        break;
      case "CreateEventTrigger":
      case "DropEventTrigger":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateEventTrigger" ? "DropEventTrigger" : "CreateEventTrigger",
        });
        break;
      case "AlterEventTrigger":
        procedures.push(swap(step));
        break;
      case "CreateLanguage":
      case "DropLanguage":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateLanguage" ? "DropLanguage" : "CreateLanguage",
        });
        break;
      case "AlterLanguage":
        procedures.push(swap(step));
        break;
      case "CreateTransform":
      case "DropTransform":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateTransform" ? "DropTransform" : "CreateTransform",
        });
        break;
      case "AlterTransform":
        procedures.push(swap(step));
        break;
      case "CreateAccessMethod":
      case "DropAccessMethod":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateAccessMethod" ? "DropAccessMethod" : "CreateAccessMethod",
        });
        break;
      case "AlterAccessMethod":
        procedures.push(swap(step));
        break;
      case "CreateConversion":
      case "DropConversion":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateConversion" ? "DropConversion" : "CreateConversion",
        });
        break;
      case "AlterConversion":
        procedures.push(swap(step));
        break;
      case "CreateOperator":
      case "DropOperator":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateOperator" ? "DropOperator" : "CreateOperator",
        });
        break;
      case "AlterOperator":
        procedures.push(swap(step));
        break;
      case "CreateCast":
      case "DropCast":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateCast" ? "DropCast" : "CreateCast",
        });
        break;
      case "AlterCast":
        procedures.push(swap(step));
        break;
      case "CreatePublication":
      case "DropPublication":
        procedures.push({
          ...step,
          _tag: step._tag === "CreatePublication" ? "DropPublication" : "CreatePublication",
        });
        break;
      case "AlterPublication":
        procedures.push(swap(step));
        break;
      case "CreatePublicationMember":
      case "DropPublicationMember":
        procedures.push({
          _tag:
            step._tag === "CreatePublicationMember"
              ? "DropPublicationMember"
              : "CreatePublicationMember",
          member: memberBeforeRenames(step.member),
        });
        break;
      case "AlterPublicationMember":
        procedures.push({
          _tag: "AlterPublicationMember",
          after: memberBeforeRenames(step.before),
          before: memberBeforeRenames(step.after),
        });
        break;
      case "CreateSubscription":
      case "DropSubscription":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateSubscription" ? "DropSubscription" : "CreateSubscription",
        });
        break;
      case "AlterSubscription":
        procedures.push(swap(step));
        break;
      case "CreateOperatorFamily":
      case "DropOperatorFamily":
        procedures.push({
          ...step,
          _tag:
            step._tag === "CreateOperatorFamily" ? "DropOperatorFamily" : "CreateOperatorFamily",
        });
        break;
      case "AlterOperatorFamily":
        procedures.push(swap(step));
        break;
      case "CreateOperatorClass":
      case "DropOperatorClass":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateOperatorClass" ? "DropOperatorClass" : "CreateOperatorClass",
        });
        break;
      case "AlterOperatorClass":
        procedures.push(swap(step));
        break;
      case "CreateTextSearchObject":
      case "DropTextSearchObject":
        procedures.push({
          ...step,
          _tag:
            step._tag === "CreateTextSearchObject"
              ? "DropTextSearchObject"
              : "CreateTextSearchObject",
        });
        break;
      case "CreateForeignData":
      case "DropForeignData":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateForeignData" ? "DropForeignData" : "CreateForeignData",
        });
        break;
      case "AlterForeignData":
        procedures.push(swap(step));
        break;
      case "AlterTextSearchObject":
        procedures.push(swap(step));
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
      case "CreateRule":
      case "DropRule":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateRule" ? "DropRule" : "CreateRule",
        });
        break;
      case "CreatePolicy":
      case "DropPolicy":
        procedures.push({
          ...step,
          _tag: step._tag === "CreatePolicy" ? "DropPolicy" : "CreatePolicy",
        });
        break;
      case "CreateStatistics":
      case "DropStatistics":
        procedures.push({
          ...step,
          _tag: step._tag === "CreateStatistics" ? "DropStatistics" : "CreateStatistics",
        });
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
      case "CreateVirtualTable":
        if (virtualTableAnswers(virtual, step.virtualTable).includes("drop_if_empty")) {
          dropGuards.push({ table: step.virtualTable.identity });
        }
        procedures.push({ ...step, _tag: "DropVirtualTable" });
        break;
      case "DropVirtualTable":
        if (
          !removed.has(tableKey(step.virtualTable.identity)) &&
          virtualTableAnswers(virtual, step.virtualTable).length
        ) {
          return `The up migration removed virtual table ${step.virtualTable.name}.`;
        }
        procedures.push({ ...step, _tag: "CreateVirtualTable" });
        break;
      case "RenameVirtualTable":
        procedures.push(swap(step));
        break;
      case "ReplaceVirtualTable": {
        const { after, before, rows } = step;
        const offered = virtualTableAnswers(virtual, after, before);
        if (rows) {
          if (!offered.includes(rows)) {
            return `The up migration recreated virtual table ${before.name}, whose rows down cannot ${rows === "copy" ? "copy back" : "rebuild"}.`;
          }
        } else {
          if (
            !removed.has(tableKey(before.identity)) &&
            virtualTableAnswers(virtual, before, after).length
          ) {
            return `The up migration recreated virtual table ${before.name} without its data.`;
          }
          if (offered.includes("drop_if_empty")) {
            dropGuards.push({ table: after.identity });
          }
        }
        procedures.push(swap(step));
        break;
      }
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
      case "ReplaceRule":
      case "AlterPolicy":
      case "AlterStatistics":
        procedures.push(swap(step));
        break;
      case "AlterTable":
      case "RenameTable": {
        const changes: TableAlteration[] = [];
        const holdsNoData = conversions?.typeChange.holdsNoData;
        // Up made a local table from a foreign one: down turns it foreign again and drops its rows.
        if (holdsNoData?.(step.before) === true && holdsNoData(step.after) !== true) {
          dropGuards.push({ table: step.after.identity });
        }
        for (const change of step.changes) {
          switch (change._tag) {
            case "ColumnRemoved":
              if (!removed.has(columnKey(step.before.identity, change.column.name))) {
                return `The up migration removed column ${step.before.name}.${change.column.name}.`;
              }
              changes.push({ ...change, _tag: "ColumnAdded" });
              break;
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
              if (
                "fields" in change &&
                change.fields.includes("dataType") &&
                !retyped.has(columnKey(step.before.identity, change.before.name))
              ) {
                return `The up migration changed the type of ${step.before.name}.${change.before.name}.`;
              }
              changes.push(swap(change));
          }
        }
        procedures.push({ ...swap(step), changes });
      }
    }
  }
  // Down also recreates what only its own direction requires (decision F).
  if (conversions) {
    const own = recreatedVirtualTables(
      virtual,
      conversions.after,
      conversions.before,
      up.procedures,
    );
    for (const { after, before } of own) {
      const offered = virtualTableAnswers(virtual, before, after);
      const rows = downOnlyRows(offered);
      if (!rows && offered.length) {
        return `Down must recreate virtual table ${before.name}, whose rows it cannot keep.`;
      }
      procedures.push({ _tag: "ReplaceVirtualTable", after, before, ...(rows && { rows }) });
    }
  }
  const typeChanges = downTypeChanges(up, retyped, conversions);
  return {
    ...(up.carry ? { carry: up.carry } : {}),
    down: { recreated },
    procedures,
    ...(dropGuards.length ? { dropGuards } : {}),
    ...(typeChanges.length ? { typeChanges } : {}),
  };
};

function swap<T extends { readonly after: unknown; readonly before: unknown }>(value: T): T {
  return { ...value, after: value.before, before: value.after };
}
