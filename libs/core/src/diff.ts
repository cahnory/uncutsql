import { Data, Effect } from "effect";

import { normalizeManagedSchemaRules } from "./dialect.ts";
import type {
  ManagedSchemaRules,
  TypeChangeClassification,
  VirtualTableAnswer,
  VirtualTableSupport,
} from "./dialect.ts";
import {
  castKey,
  commentObjects,
  conversionKey,
  defaultPrivilegesKey,
  foreignDataKey,
  functionKey,
  functionLabel,
  languageKey,
  namespaceKey,
  namespaceOf,
  operatorClassKey,
  operatorFamilyKey,
  operatorKey,
  operatorLabel,
  policyKey,
  privilegesKey,
  publicationMemberKey,
  publicationMemberLabel,
  ruleKey,
  schemaValueEqual,
  securityLabelKey,
  statisticsKey,
  tableKey,
  textSearchKey,
  textSearchTargetKind,
  transformKey,
  triggerKey,
} from "./model.ts";
import type {
  CommentTarget,
  Constraint,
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
  DatabaseIndex,
  DatabaseLanguage,
  DatabaseNamespace,
  DatabaseOperator,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  DatabasePolicy,
  DatabasePrivilegeItem,
  DatabasePrivileges,
  DatabasePublication,
  DatabasePublicationMember,
  DatabaseRule,
  DatabaseSchema,
  DatabaseSecurityLabel,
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
  SchemaValue,
  TableIdentity,
} from "./model.ts";

/** A table or other relation by catalog names, or one of its columns, indexes or constraints. */
export interface MissingObject {
  readonly column?: string;
  /** The folded name of the missing named constraint, when the dialect carries it. */
  readonly constraint?: string;
  /**
   * The kind of the missing named constraint, when the dialect carries it: dialect-neutral
   * lowercase identifiers, so a retarget never rewrites an action of the other kind that shares
   * the folded name. MySQL maps its model kinds `Check` and `ForeignKey` to `check` and
   * `foreignKey`.
   */
  readonly constraintKind?: "check" | "foreignKey";
  /** The folded name of the missing index, when the dialect carries it. */
  readonly index?: string;
  readonly table: TableIdentity;
}

export interface DiffDiagnostic {
  /** Dialect adapters may contribute their own validation codes. */
  readonly code: string;
  readonly column?: string;
  /**
   * 0-based index of the failing statement's document in the parts given to
   * `Dialect.combineSchemas`; absent for one document.
   */
  readonly document?: number;
  readonly message: string;
  /**
   * The object an `Undeclared<Kind>` diagnostic misses, when `table` and `column` do not name it
   * completely: the statement refers to it from another object, or the missing index or
   * constraint name is one those fields cannot hold. Set and read by the dialect.
   */
  readonly missing?: MissingObject;
  readonly side: "before" | "after";
  /** 0-based index of the failing statement in its document. */
  readonly statement?: number;
  readonly table: TableIdentity;
}
export class SchemaDiffError extends Data.TaggedError("SchemaDiffError")<{
  readonly diagnostics: readonly DiffDiagnostic[];
}> {
  override get message(): string {
    return this.diagnostics.map((item) => `${item.side}: ${item.message}`).join("\n");
  }
}
export type TableAlteration =
  | { readonly _tag: "IndexAdded"; readonly index: DatabaseIndex }
  | { readonly _tag: "IndexRemoved"; readonly index: DatabaseIndex }
  | { readonly _tag: "IndexChanged"; readonly after: DatabaseIndex; readonly before: DatabaseIndex }
  | {
      readonly _tag: "ColumnRenamed";
      readonly after: DatabaseColumn;
      readonly before: DatabaseColumn;
      readonly fields: readonly ("dataType" | "constraints")[];
    }
  | { readonly _tag: "ColumnAdded"; readonly column: DatabaseColumn; readonly position: number }
  | { readonly _tag: "ColumnRemoved"; readonly column: DatabaseColumn; readonly position: number }
  | {
      readonly _tag: "ColumnChanged";
      readonly after: DatabaseColumn;
      readonly before: DatabaseColumn;
      readonly fields: readonly ("dataType" | "constraints")[];
    }
  | {
      readonly _tag: "ColumnOrderChanged";
      readonly after: readonly string[];
      readonly before: readonly string[];
    }
  | {
      readonly _tag: "TableConstraintsChanged";
      readonly after: readonly Constraint[];
      readonly before: readonly Constraint[];
    }
  | {
      readonly _tag: "TableOptionsChanged";
      readonly after: { readonly [key: string]: SchemaValue };
      readonly before: { readonly [key: string]: SchemaValue };
    };
/** A column whose values a table change carries over, renamed or not. */
export interface ColumnPair {
  readonly after: DatabaseColumn;
  readonly before: DatabaseColumn;
  readonly renamed: boolean;
}
/**
 * Every column a table change carries over: changed, renamed and unchanged ones. A table option
 * can change how a column with an unchanged declaration stores values (SQLite `STRICT`), so the
 * dialect classifies every pair, not only declaration changes (ADR 0042).
 */
export const pairedColumns = (
  before: DatabaseTable,
  after: DatabaseTable,
  changes: readonly TableAlteration[],
): ColumnPair[] => {
  const pairs: ColumnPair[] = [];
  const touchedBefore = new Set<string>();
  const touchedAfter = new Set<string>();
  for (const change of changes) {
    if (change._tag === "ColumnChanged" || change._tag === "ColumnRenamed") {
      pairs.push({
        after: change.after,
        before: change.before,
        renamed: change._tag === "ColumnRenamed",
      });
      touchedBefore.add(change.before.key);
      touchedAfter.add(change.after.key);
    } else if (change._tag === "ColumnAdded") {
      touchedAfter.add(change.column.key);
    } else if (change._tag === "ColumnRemoved") {
      touchedBefore.add(change.column.key);
    }
  }
  for (const column of after.columns) {
    const source = touchedAfter.has(column.key)
      ? undefined
      : before.columns.find((item) => item.key === column.key && !touchedBefore.has(item.key));
    if (source) {
      pairs.push({ after: column, before: source, renamed: false });
    }
  }
  return pairs;
};
interface TableChanges {
  readonly after: DatabaseTable;
  readonly before: DatabaseTable;
  readonly changes: readonly TableAlteration[];
  readonly table: TableIdentity;
}
export type TableChange =
  | {
      readonly _tag: "TableAdded";
      readonly definition: DatabaseTable;
      readonly table: TableIdentity;
    }
  | {
      readonly _tag: "TableRemoved";
      readonly definition: DatabaseTable;
      readonly table: TableIdentity;
    }
  | (TableChanges & { readonly _tag: "TableChanged" })
  | (TableChanges & { readonly _tag: "TableRenamed" });
export type ViewChange =
  | { readonly _tag: "ViewAdded" | "ViewRemoved"; readonly view: DatabaseView }
  | { readonly _tag: "ViewChanged"; readonly after: DatabaseView; readonly before: DatabaseView };

export type VirtualTableChange =
  | {
      readonly _tag: "VirtualTableAdded" | "VirtualTableRemoved";
      readonly virtualTable: DatabaseVirtualTable;
    }
  | {
      readonly _tag: "VirtualTableChanged";
      readonly after: DatabaseVirtualTable;
      readonly before: DatabaseVirtualTable;
      /** How the reviewed answer keeps the rows; absent: they are not copied or rebuilt. */
      readonly rows?: "copy" | "rebuild";
    }
  | {
      readonly _tag: "VirtualTableRenamed";
      readonly after: DatabaseVirtualTable;
      readonly before: DatabaseVirtualTable;
    };

export type TriggerChange =
  | { readonly _tag: "TriggerAdded" | "TriggerRemoved"; readonly trigger: DatabaseTrigger }
  | {
      readonly _tag: "TriggerChanged";
      readonly after: DatabaseTrigger;
      readonly before: DatabaseTrigger;
    };

export type RuleChange =
  | { readonly _tag: "RuleAdded" | "RuleRemoved"; readonly rule: DatabaseRule }
  | { readonly _tag: "RuleChanged"; readonly after: DatabaseRule; readonly before: DatabaseRule };

export type PolicyChange =
  | { readonly _tag: "PolicyAdded" | "PolicyRemoved"; readonly policy: DatabasePolicy }
  | {
      readonly _tag: "PolicyChanged";
      readonly after: DatabasePolicy;
      readonly before: DatabasePolicy;
    };

export type StatisticsChange =
  | {
      readonly _tag: "StatisticsAdded" | "StatisticsRemoved";
      readonly statistics: DatabaseStatistics;
    }
  | {
      readonly _tag: "StatisticsChanged";
      readonly after: DatabaseStatistics;
      readonly before: DatabaseStatistics;
    };

export type SequenceChange =
  | { readonly _tag: "SequenceAdded" | "SequenceRemoved"; readonly sequence: DatabaseSequence }
  | {
      readonly _tag: "SequenceChanged" | "SequenceRenamed";
      readonly after: DatabaseSequence;
      readonly before: DatabaseSequence;
    };

export type FunctionChange =
  | { readonly _tag: "FunctionAdded" | "FunctionRemoved"; readonly function: DatabaseFunction }
  | {
      readonly _tag: "FunctionChanged";
      readonly after: DatabaseFunction;
      readonly before: DatabaseFunction;
    };

export interface EnumValueRename {
  readonly after: string;
  readonly before: string;
}

export type EnumChange =
  | { readonly _tag: "EnumAdded" | "EnumRemoved"; readonly enum: DatabaseEnum }
  | {
      readonly _tag: "EnumRenamed" | "EnumChanged";
      readonly after: DatabaseEnum;
      readonly before: DatabaseEnum;
      /** The accepted value renames. Other label differences are additions, removals or order. */
      readonly values: readonly EnumValueRename[];
    };

interface ObjectEntry {
  readonly comment?: string;
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly kind?: string;
}

/** Added, removed and renamed or changed entries of a definition list, paired like enums. */
const diffObjects = <T extends ObjectEntry>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
  renames: ReadonlyMap<string, TableIdentity>,
): {
  readonly added: readonly T[];
  readonly changed: readonly (readonly [T, T, boolean])[];
  readonly removed: readonly T[];
} => {
  const oldItems = new Map((before ?? []).map((item) => [tableKey(item.identity), item]));
  const newItems = new Map((after ?? []).map((item) => [tableKey(item.identity), item]));
  const renamed = new Map<string, T>();
  for (const [key, item] of oldItems) {
    const target = renames.get(key);
    if (target && tableKey(target) !== key && newItems.has(tableKey(target))) {
      renamed.set(tableKey(target), item);
    }
  }
  const sources = new Set(renamed.values());
  const removed = [...oldItems].flatMap(([key, item]) =>
    !sources.has(item) && (!newItems.has(key) || renamed.has(key)) ? [item] : [],
  );
  const added: T[] = [];
  const changed: (readonly [T, T, boolean])[] = [];
  for (const [key, item] of newItems) {
    const source = renamed.get(key);
    const old = source ?? oldItems.get(key);
    if (!old || (!source && sources.has(old))) {
      added.push(item);
    } else if (
      source ||
      old.kind !== item.kind ||
      old.comment !== item.comment ||
      !schemaValueEqual(old.definition, item.definition)
    ) {
      changed.push([old, item, source !== undefined]);
    }
  }
  return { added, changed, removed };
};

/** Renamed attributes of composite types, per type key before the rename: before → after. */
export type AttributeRenames = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** Type, domain and collation renames of a migration, keyed by the key before the rename. */
export interface ObjectRenames {
  /** Per type (key before), each renamed attribute before and after (ADR 0057 Decision 6.2). */
  readonly attributes?: AttributeRenames;
  readonly collations?: ReadonlyMap<string, TableIdentity>;
  readonly domains?: ReadonlyMap<string, TableIdentity>;
  readonly types?: ReadonlyMap<string, TableIdentity>;
}

const noRenames: ReadonlyMap<string, TableIdentity> = new Map();

/** Type object changes (composite, range, base, shell), paired by `tableKey`. */
export const diffTypeObjects = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: ObjectRenames = {},
): readonly TypeObjectChange[] => {
  const { added, changed, removed } = diffObjects(
    before.types,
    after.types,
    renames.types ?? noRenames,
  );
  return [
    ...removed.map((item): TypeObjectChange => ({ _tag: "TypeRemoved", type: item })),
    ...added.map((item): TypeObjectChange => ({ _tag: "TypeAdded", type: item })),
    ...changed.map(([old, item, moved]): TypeObjectChange => {
      const attributes = renames.attributes?.get(tableKey(old.identity));
      return {
        _tag: moved ? "TypeRenamed" : "TypeChanged",
        after: item,
        before: old,
        ...(attributes?.size ? { attributeRenames: attributes } : {}),
      };
    }),
  ];
};

/** The type and attribute renames that undo those of `changes`; undefined when there are none. */
export const invertedTypeRenames = (
  changes: readonly TypeObjectChange[],
): Pick<EnumRenames, "attributes" | "types"> | undefined => {
  const types = new Map<string, TableIdentity>();
  const attributes = new Map<string, ReadonlyMap<string, string>>();
  for (const change of changes) {
    if (change._tag !== "TypeChanged" && change._tag !== "TypeRenamed") {
      continue;
    }
    const key = tableKey(change.after.identity);
    if (key !== tableKey(change.before.identity)) {
      types.set(key, change.before.identity);
    }
    if (change.attributeRenames?.size) {
      attributes.set(
        key,
        new Map([...change.attributeRenames].map(([from, to]) => [to, from] as const)),
      );
    }
  }
  return types.size || attributes.size ? { attributes, types } : undefined;
};

/** Domain changes, paired by `tableKey`. */
export const diffDomains = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: ObjectRenames = {},
): readonly DomainChange[] => {
  const { added, changed, removed } = diffObjects(
    before.domains,
    after.domains,
    renames.domains ?? noRenames,
  );
  return [
    ...removed.map((item): DomainChange => ({ _tag: "DomainRemoved", domain: item })),
    ...added.map((item): DomainChange => ({ _tag: "DomainAdded", domain: item })),
    ...changed.map(([old, item, moved]): DomainChange => ({
      _tag: moved ? "DomainRenamed" : "DomainChanged",
      after: item,
      before: old,
    })),
  ];
};

/** Collation changes, paired by `tableKey`. */
export const diffCollations = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: ObjectRenames = {},
): readonly CollationChange[] => {
  const { added, changed, removed } = diffObjects(
    before.collations,
    after.collations,
    renames.collations ?? noRenames,
  );
  return [
    ...removed.map((item): CollationChange => ({ _tag: "CollationRemoved", collation: item })),
    ...added.map((item): CollationChange => ({ _tag: "CollationAdded", collation: item })),
    ...changed.map(([old, item, moved]): CollationChange => ({
      _tag: moved ? "CollationRenamed" : "CollationChanged",
      after: item,
      before: old,
    })),
  ];
};

/** An extension that changes both its version and its schema has one change of each. */
export type TypeObjectChange =
  | { readonly _tag: "TypeAdded" | "TypeRemoved"; readonly type: DatabaseType }
  | {
      readonly _tag: "TypeChanged" | "TypeRenamed";
      readonly after: DatabaseType;
      /** Attributes the reviewer renamed, before → after; other differences are additions and drops. */
      readonly attributeRenames?: ReadonlyMap<string, string>;
      readonly before: DatabaseType;
    };

export type DomainChange =
  | { readonly _tag: "DomainAdded" | "DomainRemoved"; readonly domain: DatabaseDomain }
  | {
      readonly _tag: "DomainChanged" | "DomainRenamed";
      readonly after: DatabaseDomain;
      readonly before: DatabaseDomain;
    };

export type CollationChange =
  | { readonly _tag: "CollationAdded" | "CollationRemoved"; readonly collation: DatabaseCollation }
  | {
      readonly _tag: "CollationChanged" | "CollationRenamed";
      readonly after: DatabaseCollation;
      readonly before: DatabaseCollation;
    };

export type ExtensionChange =
  | { readonly _tag: "ExtensionAdded" | "ExtensionRemoved"; readonly extension: DatabaseExtension }
  | {
      readonly _tag: "ExtensionVersionChanged" | "ExtensionSchemaChanged";
      readonly after: DatabaseExtension;
      readonly before: DatabaseExtension;
    };

export type EventTriggerChange =
  | {
      readonly _tag: "EventTriggerAdded" | "EventTriggerRemoved";
      readonly eventTrigger: DatabaseEventTrigger;
    }
  | {
      readonly _tag: "EventTriggerChanged";
      readonly after: DatabaseEventTrigger;
      readonly before: DatabaseEventTrigger;
    };

export type LanguageChange =
  | { readonly _tag: "LanguageAdded" | "LanguageRemoved"; readonly language: DatabaseLanguage }
  | {
      readonly _tag: "LanguageChanged";
      readonly after: DatabaseLanguage;
      readonly before: DatabaseLanguage;
    };

export type TransformChange =
  | { readonly _tag: "TransformAdded" | "TransformRemoved"; readonly transform: DatabaseTransform }
  | {
      readonly _tag: "TransformChanged";
      readonly after: DatabaseTransform;
      readonly before: DatabaseTransform;
    };

/** An access method whose kind changes is removed and added under the same name. */
export type AccessMethodChange =
  | {
      readonly _tag: "AccessMethodAdded" | "AccessMethodRemoved";
      readonly accessMethod: DatabaseAccessMethod;
    }
  | {
      readonly _tag: "AccessMethodChanged";
      readonly after: DatabaseAccessMethod;
      readonly before: DatabaseAccessMethod;
    };

export type ConversionChange =
  | {
      readonly _tag: "ConversionAdded" | "ConversionRemoved";
      readonly conversion: DatabaseConversion;
    }
  | {
      readonly _tag: "ConversionChanged";
      readonly after: DatabaseConversion;
      readonly before: DatabaseConversion;
    };

export type PublicationChange =
  | {
      readonly _tag: "PublicationAdded" | "PublicationRemoved";
      readonly publication: DatabasePublication;
    }
  | {
      readonly _tag: "PublicationChanged";
      readonly after: DatabasePublication;
      readonly before: DatabasePublication;
    };

/** A member of an external publication is paired by publication and table. */
export type PublicationMemberChange =
  | {
      readonly _tag: "PublicationMemberAdded" | "PublicationMemberRemoved";
      readonly member: DatabasePublicationMember;
    }
  | {
      readonly _tag: "PublicationMemberChanged";
      readonly after: DatabasePublicationMember;
      readonly before: DatabasePublicationMember;
    };

export type SubscriptionChange =
  | {
      readonly _tag: "SubscriptionAdded" | "SubscriptionRemoved";
      readonly subscription: DatabaseSubscription;
    }
  | {
      readonly _tag: "SubscriptionChanged";
      readonly after: DatabaseSubscription;
      readonly before: DatabaseSubscription;
    };

/** A security label is paired by target and provider: a change of provider is a removal and an addition. */
export type SecurityLabelChange =
  | {
      readonly _tag: "SecurityLabelAdded" | "SecurityLabelRemoved";
      readonly securityLabel: DatabaseSecurityLabel;
    }
  | {
      readonly _tag: "SecurityLabelChanged";
      readonly after: DatabaseSecurityLabel;
      readonly before: DatabaseSecurityLabel;
    };

/** An access list is paired by its target; `PrivilegesAdded` leaves the default list. */
export type PrivilegesChange =
  | {
      readonly _tag: "PrivilegesAdded" | "PrivilegesRemoved";
      readonly privileges: DatabasePrivileges;
    }
  | {
      readonly _tag: "PrivilegesChanged";
      readonly after: DatabasePrivileges;
      readonly before: DatabasePrivileges;
    };

/** Default privileges are paired by role, schema and object kind. */
export type DefaultPrivilegesChange =
  | {
      readonly _tag: "DefaultPrivilegesAdded" | "DefaultPrivilegesRemoved";
      readonly defaultPrivileges: DatabaseDefaultPrivileges;
    }
  | {
      readonly _tag: "DefaultPrivilegesChanged";
      readonly after: DatabaseDefaultPrivileges;
      readonly before: DatabaseDefaultPrivileges;
    };

export type OperatorChange =
  | { readonly _tag: "OperatorAdded" | "OperatorRemoved"; readonly operator: DatabaseOperator }
  | {
      readonly _tag: "OperatorChanged";
      readonly after: DatabaseOperator;
      readonly before: DatabaseOperator;
    };

export type CastChange =
  | { readonly _tag: "CastAdded" | "CastRemoved"; readonly cast: DatabaseCast }
  | {
      readonly _tag: "CastChanged";
      readonly after: DatabaseCast;
      readonly before: DatabaseCast;
    };

/** A family's own changes; its classes are listed by `OperatorClassChange`. */
export type OperatorFamilyChange =
  | {
      readonly _tag: "OperatorFamilyAdded" | "OperatorFamilyRemoved";
      readonly family: DatabaseOperatorFamily;
    }
  | {
      readonly _tag: "OperatorFamilyChanged";
      readonly after: DatabaseOperatorFamily;
      readonly before: DatabaseOperatorFamily;
    };

/** A class change names the family the class is in, by its identity and access method. */
export type OperatorClassChange =
  | {
      readonly _tag: "OperatorClassAdded" | "OperatorClassRemoved";
      readonly family: { readonly identity: TableIdentity; readonly method: string };
      readonly operatorClass: DatabaseOperatorClass;
    }
  | {
      readonly _tag: "OperatorClassChanged";
      readonly after: DatabaseOperatorClass;
      readonly before: DatabaseOperatorClass;
      readonly family: { readonly identity: TableIdentity; readonly method: string };
    };

/** Foreign data is compared by its key, then by definition and options. */
export type ForeignDataChange =
  | {
      readonly _tag: "ForeignDataAdded" | "ForeignDataRemoved";
      readonly foreignData: DatabaseForeignData;
    }
  | {
      readonly _tag: "ForeignDataChanged";
      readonly after: DatabaseForeignData;
      readonly before: DatabaseForeignData;
    };

/** A text search object is compared by kind and identity, then by definition. */
export type TextSearchObjectChange =
  | {
      readonly _tag: "TextSearchObjectAdded" | "TextSearchObjectRemoved";
      readonly textSearch: DatabaseTextSearchObject;
    }
  | {
      readonly _tag: "TextSearchObjectChanged";
      readonly after: DatabaseTextSearchObject;
      readonly before: DatabaseTextSearchObject;
    };

/** A namespace change lists the namespace only; objects inside it keep their own changes. */
export type NamespaceChange =
  | { readonly _tag: "NamespaceAdded" | "NamespaceRemoved"; readonly namespace: DatabaseNamespace }
  | {
      readonly _tag: "NamespaceChanged";
      readonly after: DatabaseNamespace;
      readonly before: DatabaseNamespace;
    };

/** A changed comment of an object that both models hold. `target` names it in the after model. */
export interface CommentChange {
  readonly _tag: "CommentChanged";
  readonly after?: string;
  readonly before?: string;
  readonly target: CommentTarget;
}

export interface DropGuard {
  /** Source column name. Omit to require an empty table. */
  readonly column?: string;
  readonly table: TableIdentity;
}
export interface TypeChangeAnswer {
  /**
   * Up answers are never `lossless` and always classified. A down answer takes the inverted
   * change's classification, absent when none was computed.
   */
  readonly classification?: TypeChangeClassification;
  /** Source column name. */
  readonly column: string;
  readonly failure?:
    | { readonly action: "accept_failure" }
    | { readonly fallback: { readonly literal: SchemaValue } };
  readonly loss?: "accept_loss" | "guard";
  /** The author carries the data (ADR 0047): there is no `loss` or `failure`. */
  readonly migrate?: true;
  readonly table: TableIdentity;
}
/** A removed table or column whose data the author carries. */
export interface MigratedTableSubject {
  /** Source column name. Omit for a removed table. */
  readonly column?: string;
  readonly table: TableIdentity;
}
/** A removed enum label whose rows the author remaps. */
export interface MigratedEnumValueSubject {
  /** The enum's identity before the migration. */
  readonly enum: TableIdentity;
  /** The removed label. */
  readonly value: string;
}
/** ADR 0047's migrated subjects. Narrow with `"enum" in subject`. */
export type MigratedSubject = MigratedTableSubject | MigratedEnumValueSubject;
export interface DatabaseDiff {
  readonly changes: readonly (
    | NamespaceChange
    | EnumChange
    | TypeObjectChange
    | DomainChange
    | CollationChange
    | ExtensionChange
    | EventTriggerChange
    | LanguageChange
    | TransformChange
    | AccessMethodChange
    | PublicationChange
    | PublicationMemberChange
    | SubscriptionChange
    | SecurityLabelChange
    | PrivilegesChange
    | DefaultPrivilegesChange
    | ConversionChange
    | OperatorChange
    | CastChange
    | OperatorFamilyChange
    | OperatorClassChange
    | TextSearchObjectChange
    | ForeignDataChange
    | TableChange
    | ViewChange
    | VirtualTableChange
    | RuleChange
    | PolicyChange
    | StatisticsChange
    | TriggerChange
    | SequenceChange
    | FunctionChange
    | CommentChange
  )[];
  readonly dropGuards?: readonly DropGuard[];
  /** ADR 0047's migrated subjects: removals answered `migrate`. */
  readonly migrations?: readonly MigratedSubject[];
  readonly typeChanges?: readonly TypeChangeAnswer[];
}

/** A security label's target and provider, for messages. */
const securityLabelDescription = (item: DatabaseSecurityLabel) => ({
  provider: item.provider ?? null,
  target: item.target,
});

/** One change of a diff as `Tag {identity}`, for messages. */
const operatorDescription = (operator: DatabaseOperator) => ({
  identity: operator.identity,
  left: operator.left,
  right: operator.right,
});

const castDescription = (cast: DatabaseCast) => ({ source: cast.source, target: cast.target });

const textSearchDescription = (item: DatabaseTextSearchObject) => ({
  identity: item.identity,
  kind: item.kind,
});

const foreignDataDescription = (item: DatabaseForeignData) =>
  item.kind === "userMapping"
    ? { kind: item.kind, role: item.role, server: item.server }
    : { kind: item.kind, name: item.name };

const operatorFamilyDescription = (
  family: Pick<DatabaseOperatorFamily, "identity" | "method">,
) => ({
  identity: family.identity,
  method: family.method,
});

const operatorClassDescription = (
  family: { readonly method: string },
  operatorClass: Pick<DatabaseOperatorClass, "identity">,
) => ({ identity: operatorClass.identity, method: family.method });

const publicationMemberDescription = (item: DatabasePublicationMember) => ({
  publication: item.publication,
  table: item.table,
});

const defaultPrivilegesDescription = ({ objects, role, schema }: DatabaseDefaultPrivileges) => ({
  objects,
  role,
  schema,
});

export const describeChange = (change: DatabaseDiff["changes"][number]): string => {
  if ("member" in change) {
    return `${change._tag} ${JSON.stringify(publicationMemberDescription(change.member))}`;
  }
  if (change._tag === "PublicationMemberChanged") {
    return `${change._tag} ${JSON.stringify(publicationMemberDescription(change.after))}`;
  }
  const identity =
    "securityLabel" in change
      ? securityLabelDescription(change.securityLabel)
      : change._tag === "SecurityLabelChanged"
        ? securityLabelDescription(change.after)
        : "privileges" in change
          ? { target: change.privileges.target }
          : change._tag === "PrivilegesChanged"
            ? { target: change.after.target }
            : "defaultPrivileges" in change
              ? defaultPrivilegesDescription(change.defaultPrivileges)
              : change._tag === "DefaultPrivilegesChanged"
                ? defaultPrivilegesDescription(change.after)
                : "foreignData" in change
                  ? foreignDataDescription(change.foreignData)
                  : change._tag === "ForeignDataChanged"
                    ? foreignDataDescription(change.after)
                    : "table" in change
                      ? change.table
                      : "target" in change
                        ? change.target
                        : "view" in change
                          ? change.view.identity
                          : "virtualTable" in change
                            ? change.virtualTable.identity
                            : change._tag === "VirtualTableRenamed"
                              ? change.before.identity
                              : "trigger" in change
                                ? change.trigger.identity
                                : "rule" in change
                                  ? change.rule.identity
                                  : "policy" in change
                                    ? change.policy.identity
                                    : "statistics" in change
                                      ? change.statistics.identity
                                      : "namespace" in change
                                        ? change.namespace.identity
                                        : "sequence" in change
                                          ? change.sequence.identity
                                          : "function" in change
                                            ? change.function.identity
                                            : "enum" in change
                                              ? change.enum.identity
                                              : "type" in change
                                                ? change.type.identity
                                                : "domain" in change
                                                  ? change.domain.identity
                                                  : "collation" in change
                                                    ? change.collation.identity
                                                    : "extension" in change
                                                      ? { name: change.extension.name }
                                                      : "eventTrigger" in change
                                                        ? { name: change.eventTrigger.name }
                                                        : "language" in change
                                                          ? { name: change.language.name }
                                                          : "transform" in change
                                                            ? {
                                                                language: change.transform.language,
                                                                type: change.transform.type,
                                                              }
                                                            : "accessMethod" in change
                                                              ? { name: change.accessMethod.name }
                                                              : "publication" in change
                                                                ? { name: change.publication.name }
                                                                : "subscription" in change
                                                                  ? {
                                                                      name: change.subscription
                                                                        .name,
                                                                    }
                                                                  : "conversion" in change
                                                                    ? change.conversion.identity
                                                                    : "textSearch" in change
                                                                      ? textSearchDescription(
                                                                          change.textSearch,
                                                                        )
                                                                      : change._tag ===
                                                                          "TextSearchObjectChanged"
                                                                        ? textSearchDescription(
                                                                            change.after,
                                                                          )
                                                                        : "operator" in change
                                                                          ? operatorDescription(
                                                                              change.operator,
                                                                            )
                                                                          : "cast" in change
                                                                            ? castDescription(
                                                                                change.cast,
                                                                              )
                                                                            : "operatorClass" in
                                                                                change
                                                                              ? operatorClassDescription(
                                                                                  change.family,
                                                                                  change.operatorClass,
                                                                                )
                                                                              : "before" in
                                                                                    change &&
                                                                                  "family" in change
                                                                                ? operatorClassDescription(
                                                                                    change.family,
                                                                                    change.after,
                                                                                  )
                                                                                : "family" in change
                                                                                  ? operatorFamilyDescription(
                                                                                      change.family,
                                                                                    )
                                                                                  : "right" in
                                                                                      change.after
                                                                                    ? operatorDescription(
                                                                                        change.after,
                                                                                      )
                                                                                    : "source" in
                                                                                        change.after
                                                                                      ? castDescription(
                                                                                          change.after,
                                                                                        )
                                                                                      : "method" in
                                                                                          change.after
                                                                                        ? operatorFamilyDescription(
                                                                                            change.after,
                                                                                          )
                                                                                        : "language" in
                                                                                            change.after
                                                                                          ? {
                                                                                              language:
                                                                                                change
                                                                                                  .after
                                                                                                  .language,
                                                                                              type: change
                                                                                                .after
                                                                                                .type,
                                                                                            }
                                                                                          : "identity" in
                                                                                              change.after
                                                                                            ? change
                                                                                                .after
                                                                                                .identity
                                                                                            : {
                                                                                                name: change
                                                                                                  .after
                                                                                                  .name,
                                                                                              };
  return `${change._tag} ${JSON.stringify(identity)}`;
};

export const validateDatabase = (
  database: DatabaseSchema,
  side: DiffDiagnostic["side"],
): readonly DiffDiagnostic[] => {
  const diagnostics: DiffDiagnostic[] = [];
  const tables = new Set<string>();
  const indexes = new Set<string>();
  const duplicateColumns = (table: DatabaseTable) => {
    const columns = new Set<string>();
    for (const column of table.columns) {
      if (columns.has(column.key)) {
        diagnostics.push({
          code: "DuplicateColumn",
          column: column.key,
          message: `Duplicate column ${JSON.stringify(column.key)} in table ${tableKey(table.identity)}`,
          side,
          table: table.identity,
        });
      }
      columns.add(column.key);
    }
  };
  for (const table of database.tables) {
    const id = tableKey(table.identity);
    if (tables.has(id)) {
      diagnostics.push({
        code: "DuplicateTable",
        message: `Duplicate table ${id}`,
        side,
        table: table.identity,
      });
    }
    tables.add(id);
    duplicateColumns(table);
  }
  for (const table of database.tables) {
    for (const index of table.indexes ?? []) {
      const id = JSON.stringify([tableKey(table.identity), index.key]);
      if (indexes.has(id)) {
        diagnostics.push({
          code: "DuplicateIndex",
          message: `Duplicate or conflicting index identity ${id}`,
          side,
          table: table.identity,
        });
      }
      indexes.add(id);
      if (!index.terms.length) {
        diagnostics.push({
          code: "EmptyIndex",
          message: `Index ${id} requires at least one term`,
          side,
          table: table.identity,
        });
      }
    }
  }
  const views = new Set<string>();
  for (const view of database.views ?? []) {
    const id = tableKey(view.identity);
    if (views.has(id)) {
      diagnostics.push({
        code: "DuplicateView",
        message: `Duplicate view ${id}`,
        side,
        table: view.identity,
      });
    }
    views.add(id);
  }
  const virtualTables = new Set<string>();
  for (const virtualTable of database.virtualTables ?? []) {
    const id = tableKey(virtualTable.identity);
    if (tables.has(id) || views.has(id) || virtualTables.has(id)) {
      diagnostics.push({
        code: "RelationNameCollision",
        message: `Virtual table ${id} has the name of another relation`,
        side,
        table: virtualTable.identity,
      });
    }
    virtualTables.add(id);
  }
  const triggers = new Set<string>();
  const externalTables = new Set(
    (database.externals?.tables ?? []).map((table) => tableKey(table.identity)),
  );
  for (const trigger of database.triggers ?? []) {
    const id = triggerKey(trigger);
    if (triggers.has(id)) {
      diagnostics.push({
        code: "DuplicateTrigger",
        message: `Duplicate trigger ${id}`,
        side,
        table: trigger.identity,
      });
    }
    triggers.add(id);
    const target = tableKey(trigger.target);
    if (!tables.has(target) && !views.has(target)) {
      const { catalog, name, schema } = trigger.target;
      const label = [catalog, schema, name].filter((part) => part !== undefined).join(".");
      const isExternal = externalTables.has(target);
      diagnostics.push({
        code: isExternal ? "ExternalTriggerTarget" : "UnknownTriggerTarget",
        message: isExternal
          ? `Trigger ${trigger.name} on ${label} cannot be created: ${label} is external, and a trigger on it would alter an object outside the managed scope`
          : `Trigger ${trigger.name} targets ${label}, which is not a table or view of the model`,
        side,
        table: trigger.identity,
      });
    }
  }
  const rules = new Set<string>();
  for (const rule of database.rules ?? []) {
    const id = ruleKey(rule);
    if (rules.has(id)) {
      const { catalog, name, schema } = rule.target;
      const label = [catalog, schema, name].filter((part) => part !== undefined).join(".");
      diagnostics.push({
        code: "DuplicateRule",
        message: `rule "${rule.name}" for relation "${label}" already exists`,
        side,
        table: rule.identity,
      });
    }
    rules.add(id);
  }
  const policies = new Set<string>();
  for (const policy of database.policies ?? []) {
    const id = policyKey(policy);
    if (policies.has(id)) {
      const { catalog, name, schema } = policy.target;
      const label = [catalog, schema, name].filter((part) => part !== undefined).join(".");
      diagnostics.push({
        code: "DuplicatePolicy",
        message: `policy "${policy.name}" for table "${label}" already exists`,
        side,
        table: policy.identity,
      });
    }
    policies.add(id);
  }
  const statistics = new Set<string>();
  for (const item of database.statistics ?? []) {
    const id = statisticsKey(item);
    if (statistics.has(id)) {
      const { catalog, name, schema } = item.target;
      const label = [catalog, schema, name].filter((part) => part !== undefined).join(".");
      diagnostics.push({
        code: "DuplicateStatistics",
        message: `statistics "${item.name}" for table "${label}" already exists`,
        side,
        table: item.identity,
      });
    }
    statistics.add(id);
  }
  const sequences = new Set<string>();
  for (const sequence of database.sequences ?? []) {
    const id = tableKey(sequence.identity);
    if (sequences.has(id)) {
      diagnostics.push({
        code: "DuplicateSequence",
        message: `Duplicate sequence ${id}`,
        side,
        table: sequence.identity,
      });
    }
    sequences.add(id);
    const owner = sequence.owner;
    if (owner) {
      const ownerTable = database.tables.find(
        (table) => tableKey(table.identity) === tableKey(owner.table),
      );
      if (!ownerTable?.columns.some((column) => column.key === owner.column)) {
        diagnostics.push({
          code: "UndeclaredSequenceOwner",
          column: owner.column,
          message: `Sequence ${id} is owned by ${tableKey(owner.table)} column ${JSON.stringify(owner.column)}, which is not in the model`,
          side,
          table: sequence.identity,
        });
      }
    }
  }
  const functions = new Set<string>();
  for (const fn of database.functions ?? []) {
    const id = functionKey(fn);
    if (functions.has(id)) {
      diagnostics.push({
        code: "DuplicateFunction",
        message: `Duplicate function ${id}`,
        side,
        table: fn.identity,
      });
    }
    functions.add(id);
  }
  const namespaces = new Set<string>();
  for (const namespace of database.namespaces ?? []) {
    const id = namespaceKey(namespace.identity);
    if (namespaces.has(id)) {
      diagnostics.push({
        code: "DuplicateNamespace",
        message: `Duplicate namespace ${id}`,
        side,
        table: namespace.identity,
      });
    }
    namespaces.add(id);
  }
  const externals = new Set<string>();
  const external = (key: string, identity: TableIdentity, label: string, statement: string) => {
    if (externals.has(key)) {
      diagnostics.push({
        code: "DuplicateExternal",
        message: `Duplicate ${label}`,
        side,
        table: identity,
      });
    }
    externals.add(key);
    const namespace = namespaceOf(identity);
    if (namespace && namespaces.has(namespaceKey(namespace))) {
      diagnostics.push({
        code: "ExternalInManagedNamespace",
        message: `External ${label} is in managed schema ${namespace.name}; declare it with ${statement}, or move it out of the managed scope`,
        side,
        table: identity,
      });
    }
  };
  for (const table of database.externals?.tables ?? []) {
    const { catalog, name, schema } = table.identity;
    external(
      `table ${tableKey(table.identity)}`,
      table.identity,
      `table ${[catalog, schema, name].filter((part) => part !== undefined).join(".")}`,
      "CREATE TABLE",
    );
    duplicateColumns(table);
  }
  for (const fn of database.externals?.functions ?? []) {
    external(
      `function ${functionKey(fn)}`,
      fn.identity,
      `function ${functionLabel(fn)}`,
      "CREATE FUNCTION",
    );
  }
  for (const item of commentObjects([{ externals: database.externals ?? {}, tables: [] }])) {
    diagnostics.push({
      code: "ExternalComment",
      message: `${item.label} is on an external object, which migrations never alter; remove the comment`,
      side,
      table: item.identity,
    });
  }
  const enums = new Set<string>();
  const duplicateEnum = (identity: TableIdentity, message: string) =>
    diagnostics.push({ code: "DuplicateEnum", message, side, table: identity });
  const duplicateValues = ({ identity, values }: DatabaseEnum) => {
    const labels = new Set<string>();
    for (const label of values) {
      if (labels.has(label)) {
        diagnostics.push({
          code: "DuplicateEnumValue",
          message: `Duplicate value ${JSON.stringify(label)} in enum ${tableKey(identity)}`,
          side,
          table: identity,
        });
      }
      labels.add(label);
    }
  };
  for (const item of database.enums ?? []) {
    const id = tableKey(item.identity);
    if (enums.has(id)) {
      duplicateEnum(item.identity, `Duplicate enum ${id}`);
    }
    enums.add(id);
    duplicateValues(item);
  }
  for (const item of database.externals?.enums ?? []) {
    const { catalog, name, schema } = item.identity;
    const id = tableKey(item.identity);
    if (enums.has(id)) {
      duplicateEnum(item.identity, `Enum ${id} is both managed and external`);
    }
    external(
      `enum ${id}`,
      item.identity,
      `enum ${[catalog, schema, name].filter((part) => part !== undefined).join(".")}`,
      "CREATE TYPE",
    );
    duplicateValues(item);
  }
  const eventTriggers = new Set<string>();
  for (const { name } of database.eventTriggers ?? []) {
    if (eventTriggers.has(name)) {
      diagnostics.push({
        code: "DuplicateEventTrigger",
        message: `Duplicate event trigger ${name}`,
        side,
        table: { name },
      });
    }
    eventTriggers.add(name);
  }
  const languages = new Set<string>();
  for (const { name } of database.languages ?? []) {
    if (languages.has(name)) {
      diagnostics.push({
        code: "DuplicateLanguage",
        message: `language "${name}" already exists`,
        side,
        table: { name },
      });
    }
    languages.add(name);
  }
  const transforms = new Set<string>();
  for (const item of database.transforms ?? []) {
    const id = transformKey(item);
    if (transforms.has(id)) {
      diagnostics.push({
        code: "DuplicateTransform",
        message: `transform for type ${JSON.stringify(item.type)} language "${item.language}" already exists`,
        side,
        table: { name: item.language },
      });
    }
    transforms.add(id);
  }
  const accessMethods = new Set<string>();
  for (const { name } of database.accessMethods ?? []) {
    if (accessMethods.has(name)) {
      diagnostics.push({
        code: "DuplicateAccessMethod",
        message: `access method "${name}" already exists`,
        side,
        table: { name },
      });
    }
    accessMethods.add(name);
  }
  const conversions = new Set<string>();
  for (const { identity } of database.conversions ?? []) {
    const id = tableKey(identity);
    if (conversions.has(id)) {
      diagnostics.push({
        code: "DuplicateConversion",
        message: `conversion "${[identity.catalog, identity.schema, identity.name].filter((part) => part !== undefined).join(".")}" already exists`,
        side,
        table: identity,
      });
    }
    conversions.add(id);
  }
  const operators = new Set<string>();
  for (const item of database.operators ?? []) {
    const id = operatorKey(item);
    if (operators.has(id)) {
      diagnostics.push({
        code: "DuplicateOperator",
        message: `operator ${operatorLabel(item)} already exists`,
        side,
        table: item.identity,
      });
    }
    operators.add(id);
  }
  const casts = new Set<string>();
  for (const item of database.casts ?? []) {
    const id = castKey(item);
    if (casts.has(id)) {
      diagnostics.push({
        code: "DuplicateCast",
        message: `cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} already exists`,
        side,
        table: { name: JSON.stringify(item.source) },
      });
    }
    casts.add(id);
  }
  const publications = new Set<string>();
  for (const { name } of database.publications ?? []) {
    if (publications.has(name)) {
      diagnostics.push({
        code: "DuplicatePublication",
        message: `publication "${name}" already exists`,
        side,
        table: { name },
      });
    }
    publications.add(name);
  }
  const members = new Set<string>();
  for (const item of database.publicationMembers ?? []) {
    const id = publicationMemberKey(item);
    if (members.has(id)) {
      diagnostics.push({
        code: "DuplicatePublication",
        message: `Duplicate member ${publicationMemberLabel(item)} of publication ${item.publication}`,
        side,
        table: item.table,
      });
    }
    members.add(id);
  }
  const externalPublications = new Set<string>();
  for (const { name } of database.externals?.publications ?? []) {
    if (externalPublications.has(name)) {
      diagnostics.push({
        code: "DuplicateExternal",
        message: `Duplicate publication ${name}`,
        side,
        table: { name },
      });
    } else if (publications.has(name)) {
      diagnostics.push({
        code: "DuplicatePublication",
        message: `Publication ${name} is both managed and external`,
        side,
        table: { name },
      });
    }
    externalPublications.add(name);
  }
  const externalForeignData = new Set<string>();
  for (const { kind, name } of database.externals?.foreignData ?? []) {
    const id = `${kind} ${name}`;
    const noun = kind === "server" ? "Server" : "Foreign data wrapper";
    if (externalForeignData.has(id)) {
      diagnostics.push({
        code: "DuplicateExternal",
        message: `Duplicate ${noun.toLowerCase()} ${name}`,
        side,
        table: { name },
      });
    } else if (
      (database.foreignData ?? []).some(
        (item) => item.kind === kind && "name" in item && item.name === name,
      )
    ) {
      diagnostics.push({
        code: kind === "server" ? "DuplicateServer" : "DuplicateForeignDataWrapper",
        message: `${noun} ${name} is both managed and external`,
        side,
        table: { name },
      });
    }
    externalForeignData.add(id);
  }
  const subscriptions = new Set<string>();
  for (const { name } of database.subscriptions ?? []) {
    if (subscriptions.has(name)) {
      diagnostics.push({
        code: "DuplicateSubscription",
        message: `subscription "${name}" already exists`,
        side,
        table: { name },
      });
    }
    subscriptions.add(name);
  }
  const families = new Set<string>();
  const classes = new Set<string>();
  for (const family of database.operatorFamilies ?? []) {
    const id = operatorFamilyKey(family);
    if (families.has(id)) {
      diagnostics.push({
        code: "DuplicateOperatorFamily",
        message: `operator family "${family.identity.name}" for access method "${family.method}" already exists in schema "${family.identity.schema ?? ""}"`,
        side,
        table: family.identity,
      });
    }
    families.add(id);
    for (const operatorClass of family.classes ?? []) {
      const classId = operatorClassKey(family.method, operatorClass);
      if (classes.has(classId)) {
        diagnostics.push({
          code: "DuplicateOperatorClass",
          message: `operator class "${operatorClass.identity.name}" for access method "${family.method}" already exists in schema "${operatorClass.identity.schema ?? ""}"`,
          side,
          table: operatorClass.identity,
        });
      }
      classes.add(classId);
    }
  }
  const textSearch = new Set<string>();
  for (const item of database.textSearch ?? []) {
    const id = textSearchKey(item);
    if (textSearch.has(id)) {
      diagnostics.push({
        code: duplicateTextSearchCode[item.kind],
        message: `text search ${item.kind} "${item.identity.name}" already exists in schema "${item.identity.schema ?? ""}"`,
        side,
        table: item.identity,
      });
    }
    textSearch.add(id);
  }
  const foreignData = new Set<string>();
  for (const item of database.foreignData ?? []) {
    const id = foreignDataKey(item);
    if (foreignData.has(id)) {
      diagnostics.push(
        item.kind === "userMapping"
          ? {
              code: "DuplicateUserMapping",
              message: `user mapping for "${item.role}" already exists for server "${item.server}"`,
              side,
              table: { name: item.server },
            }
          : item.kind === "server"
            ? {
                code: "DuplicateServer",
                message: `server "${item.name}" already exists`,
                side,
                table: { name: item.name },
              }
            : {
                code: "DuplicateForeignDataWrapper",
                message: `foreign-data wrapper "${item.name}" already exists`,
                side,
                table: { name: item.name },
              },
      );
    }
    foreignData.add(id);
  }
  const extensions = new Set<string>();
  const extensionIdentity = ({ name, schema }: DatabaseExtension): TableIdentity =>
    schema === undefined ? { name } : { name, schema };
  const managedNamespace = (identity: TableIdentity) => {
    const namespace = namespaceOf(identity);
    return namespace && namespaces.has(namespaceKey(namespace));
  };
  for (const extension of database.extensions ?? []) {
    if (extensions.has(extension.name)) {
      diagnostics.push({
        code: "DuplicateExtension",
        message: `Duplicate extension ${extension.name}`,
        side,
        table: extensionIdentity(extension),
      });
    }
    extensions.add(extension.name);
    if (
      database.namespaces &&
      extension.schema !== undefined &&
      !managedNamespace(extensionIdentity(extension))
    ) {
      diagnostics.push({
        code: "UndeclaredNamespace",
        message: `Extension ${extension.name} belongs to undeclared namespace ${namespaceKey({ name: extension.schema })}; declare an extension that another tool installs with DECLARE EXTERNAL EXTENSION`,
        side,
        table: extensionIdentity(extension),
      });
    }
  }
  const externalExtensions = new Set<string>();
  for (const extension of database.externals?.extensions ?? []) {
    const table = extensionIdentity(extension);
    if (externalExtensions.has(extension.name)) {
      diagnostics.push({
        code: "DuplicateExternal",
        message: `Duplicate extension ${extension.name}`,
        side,
        table,
      });
    } else if (extensions.has(extension.name)) {
      diagnostics.push({
        code: "DuplicateExtension",
        message: `Extension ${extension.name} is both managed and external`,
        side,
        table,
      });
    }
    externalExtensions.add(extension.name);
    if (managedNamespace(table)) {
      diagnostics.push({
        code: "ExternalInManagedNamespace",
        message: `External extension ${extension.name} is in managed schema ${extension.schema}; declare it with CREATE EXTENSION`,
        side,
        table,
      });
    }
  }
  for (const [kind, items] of [
    ["role", database.externals?.roles],
    ["database", database.externals?.databases],
    ["tablespace", database.externals?.tablespaces],
  ] as const) {
    const seen = new Set<string>();
    for (const item of items ?? []) {
      if (seen.has(item.name)) {
        diagnostics.push({
          code: "DuplicateExternal",
          message: `Duplicate ${kind} ${item.name}`,
          side,
          table: { name: item.name },
        });
      }
      seen.add(item.name);
    }
  }
  if (database.namespaces) {
    const undeclared = (identity: TableIdentity, owner: TableIdentity, role: string) => {
      const namespace = namespaceOf(identity);
      if (namespace && !namespaces.has(namespaceKey(namespace))) {
        diagnostics.push({
          code: "UndeclaredNamespace",
          message: `${role} ${tableKey(identity)} belongs to undeclared namespace ${namespaceKey(namespace)}`,
          side,
          table: owner,
        });
      }
    };
    for (const table of database.tables) {
      undeclared(table.identity, table.identity, "Table");
    }
    for (const view of database.views ?? []) {
      undeclared(view.identity, view.identity, "View");
    }
    for (const virtualTable of database.virtualTables ?? []) {
      undeclared(virtualTable.identity, virtualTable.identity, "Virtual table");
    }
    for (const trigger of database.triggers ?? []) {
      undeclared(trigger.identity, trigger.identity, "Trigger");
      undeclared(trigger.target, trigger.identity, "Target of trigger");
    }
    for (const sequence of database.sequences ?? []) {
      undeclared(sequence.identity, sequence.identity, "Sequence");
      if (sequence.owner) {
        undeclared(sequence.owner.table, sequence.identity, "Owner table of sequence");
      }
    }
    for (const fn of database.functions ?? []) {
      undeclared(fn.identity, fn.identity, "Function");
    }
    for (const item of database.enums ?? []) {
      undeclared(item.identity, item.identity, "Enum");
    }
  }
  return diagnostics;
};
const clusterKinds = {
  database: "Database",
  role: "Role",
  tablespace: "Tablespace",
} as const;

/** ADR 0074 Decision 2.4: one diagnostic per distinct environment change of the schema files. */
const unmanagedClusterObjects = (model: DatabaseSchema): readonly DiffDiagnostic[] => {
  const seen = new Set<string>();
  return (model.environment?.changes ?? []).flatMap(({ action, kind, name }) => {
    const key = JSON.stringify([kind, name, action]);
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    let message: string;
    if (kind === "parameter") {
      message = `Parameter ${name} is altered by the schema files; cluster settings are not managed: alter it in a migration`;
    } else if (action === "create") {
      message = `${clusterKinds[kind]} ${name} is created by the schema files; roles, databases and tablespaces are not managed: declare it with DECLARE EXTERNAL ${kind.toUpperCase()}, or create it in a migration`;
    } else {
      const verb = action === "alter" ? "altered" : "dropped";
      message = `${clusterKinds[kind]} ${name} is ${verb} by the schema files; roles, databases and tablespaces are not managed: ${action} it in a migration`;
    }
    return [{ code: "UnmanagedClusterObject", message, side: "after" as const, table: { name } }];
  });
};

/**
 * Checks the model built from schema files against the managed scope. With an explicit list of
 * managed schemas, compares it with the namespaces: names are compared as catalog names,
 * case-sensitively. The structure of the list (a list of nonempty, unique names) is the caller's
 * to validate; the dialect-required shape is validated after the dialect loads: nonempty when the
 * dialect predefines names, and including every predefined name. `rules` defaults to
 * `{ predefined: ["public"], noun: "Schema" }`, the PostgreSQL scope of ADR 0024 Decision 1, via
 * `normalizeManagedSchemaRules`. The cluster check (ADR 0074 Decision 2.4) always runs.
 */
export const checkManagedScope = (
  model: DatabaseSchema,
  managedSchemas?: readonly string[],
  rules?: ManagedSchemaRules,
): readonly DiffDiagnostic[] => {
  if (managedSchemas === undefined) {
    return unmanagedClusterObjects(model);
  }
  const { noun, predefined } = normalizeManagedSchemaRules(rules);
  const managed = new Set(managedSchemas);
  const created = new Set((model.namespaces ?? []).map((namespace) => namespace.identity.name));
  const diagnostic = (code: string, name: string, message: string): DiffDiagnostic => ({
    code,
    message,
    side: "after",
    table: { name },
  });
  return [
    ...[...created]
      .filter((name) => !managed.has(name))
      .map((name) =>
        diagnostic(
          "UnmanagedSchema",
          name,
          `${noun} ${name} is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external`,
        ),
      ),
    ...[...managed]
      .filter((name) => !predefined.includes(name) && !created.has(name))
      .map((name) =>
        diagnostic(
          "ManagedSchemaNotCreated",
          name,
          `${noun} ${name} is in managedSchemas but no schema file creates it`,
        ),
      ),
    ...unmanagedClusterObjects(model),
  ];
};

/** Same kinds and properties in the same order; comments are compared by `diffComments`. */
export const constraintsEqual = (
  before: readonly Constraint[],
  after: readonly Constraint[],
): boolean =>
  before.length === after.length &&
  before.every(
    (item, index) =>
      item.kind === after[index]!.kind &&
      schemaValueEqual(item.properties, after[index]!.properties),
  );

export const compareTable = (
  before: DatabaseTable,
  after: DatabaseTable,
): readonly TableAlteration[] => {
  const changes: TableAlteration[] = [];
  const previous = new Map(before.columns.map((column) => [column.key, column]));
  const next = new Map(after.columns.map((column) => [column.key, column]));
  for (const [position, column] of before.columns.entries()) {
    if (!next.has(column.key)) {
      changes.push({ _tag: "ColumnRemoved", column, position });
    }
  }
  for (const [position, column] of after.columns.entries()) {
    const old = previous.get(column.key);
    if (!old) {
      changes.push({ _tag: "ColumnAdded", column, position });
      continue;
    }
    const fields: ("dataType" | "constraints")[] = [];
    if (!schemaValueEqual(old.dataType, column.dataType)) {
      fields.push("dataType");
    }
    if (!constraintsEqual(old.constraints, column.constraints)) {
      fields.push("constraints");
    }
    if (fields.length) {
      changes.push({ _tag: "ColumnChanged", after: column, before: old, fields });
    }
  }
  const oldOrder = before.columns
    .filter((column) => next.has(column.key))
    .map((column) => column.key);
  const newOrder = after.columns
    .filter((column) => previous.has(column.key))
    .map((column) => column.key);
  if (!schemaValueEqual(oldOrder, newOrder)) {
    changes.push({ _tag: "ColumnOrderChanged", after: newOrder, before: oldOrder });
  }
  if (!constraintsEqual(before.constraints, after.constraints)) {
    changes.push({
      _tag: "TableConstraintsChanged",
      after: after.constraints,
      before: before.constraints,
    });
  }
  if (!schemaValueEqual(before.options, after.options)) {
    changes.push({ _tag: "TableOptionsChanged", after: after.options, before: before.options });
  }
  const oldIndexes = new Map((before.indexes ?? []).map((index) => [index.key, index]));
  const newIndexes = new Map((after.indexes ?? []).map((index) => [index.key, index]));
  for (const [key, index] of oldIndexes) {
    if (!newIndexes.has(key)) {
      changes.push({ _tag: "IndexRemoved", index });
    }
  }
  for (const [key, index] of newIndexes) {
    const old = oldIndexes.get(key);
    if (!old) {
      changes.push({ _tag: "IndexAdded", index });
    } else if (
      old.unique !== index.unique ||
      !schemaValueEqual(old.terms, index.terms) ||
      !schemaValueEqual(old.where, index.where) ||
      !schemaValueEqual(old.options ?? {}, index.options ?? {})
    ) {
      changes.push({ _tag: "IndexChanged", after: index, before: old });
    }
  }
  return changes;
};

/** Table and column renames of a migration, keyed by the table's key before the rename. */
export interface SequenceRenames {
  readonly columns: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly tables: ReadonlyMap<string, TableIdentity>;
}

/** Collect the table and column renames that a list of changes carries. */
export const sequenceRenames = (changes: DatabaseDiff["changes"]): SequenceRenames => {
  const tables = new Map<string, TableIdentity>();
  const columns = new Map<string, Map<string, string>>();
  for (const change of changes) {
    if (change._tag !== "TableChanged" && change._tag !== "TableRenamed") {
      continue;
    }
    const key = tableKey(change.before.identity);
    if (change._tag === "TableRenamed") {
      tables.set(key, change.after.identity);
    }
    for (const item of change.changes) {
      if (item._tag === "ColumnRenamed") {
        const renamed = columns.get(key) ?? new Map<string, string>();
        renamed.set(item.before.key, item.after.key);
        columns.set(key, renamed);
      }
    }
  }
  return { columns, tables };
};

/** The owner of a `before` sequence expressed in the `after` model, or its key when unowned. */
const ownerAfterRenames = (sequence: DatabaseSequence, renames: SequenceRenames) => {
  const owner = sequence.owner;
  if (!owner) {
    return undefined;
  }
  const source = tableKey(owner.table);
  return {
    column: renames.columns.get(source)?.get(owner.column) ?? owner.column,
    table: renames.tables.get(source) ?? owner.table,
  };
};
const ownerKey = (owner: { column: string; table: TableIdentity } | undefined) =>
  owner ? JSON.stringify([tableKey(owner.table), owner.column]) : null;

/**
 * The identity whose namespace a `before` sequence pairs in. An owned sequence of a table that
 * moves schema follows the table (`ALTER TABLE … SET SCHEMA` moves its owned sequences); any other
 * sequence keeps its own namespace.
 */
const sequenceNamespaceAfterRenames = (
  sequence: DatabaseSequence,
  renames: SequenceRenames,
): TableIdentity => {
  const owner = sequence.owner;
  if (!owner) {
    return sequence.identity;
  }
  const next = renames.tables.get(tableKey(owner.table));
  const moved =
    next !== undefined &&
    JSON.stringify(namespaceOf(next) ?? null) !== JSON.stringify(namespaceOf(owner.table) ?? null);
  return moved ? next : sequence.identity;
};

/** Function changes. A changed signature is another key: a removal and an addition. */
const diffFunctions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly FunctionChange[] => {
  const changes: FunctionChange[] = [];
  const oldFunctions = new Map((before.functions ?? []).map((item) => [functionKey(item), item]));
  const newFunctions = new Map((after.functions ?? []).map((item) => [functionKey(item), item]));
  for (const [key, fn] of oldFunctions) {
    if (!newFunctions.has(key)) {
      changes.push({ _tag: "FunctionRemoved", function: fn });
    }
  }
  for (const [key, fn] of newFunctions) {
    const old = oldFunctions.get(key);
    if (!old) {
      changes.push({ _tag: "FunctionAdded", function: fn });
    } else if (!schemaValueEqual(old.definition, fn.definition)) {
      changes.push({ _tag: "FunctionChanged", after: fn, before: old });
    }
  }
  return changes;
};

/** Sequence changes. `renames` are the table and column renames the migration applies. */
export const diffSequences = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: SequenceRenames = { columns: new Map(), tables: new Map() },
): readonly SequenceChange[] => {
  const changes: SequenceChange[] = [];
  const oldSequences = new Map(
    (before.sequences ?? []).map((item) => [tableKey(item.identity), item]),
  );
  const newSequences = new Map(
    (after.sequences ?? []).map((item) => [tableKey(item.identity), item]),
  );
  const removed: DatabaseSequence[] = [];
  const added: DatabaseSequence[] = [];
  for (const [key, sequence] of oldSequences) {
    if (!newSequences.has(key)) {
      removed.push(sequence);
    }
  }
  for (const [key, sequence] of newSequences) {
    const old = oldSequences.get(key);
    if (!old) {
      added.push(sequence);
    } else if (
      !schemaValueEqual(old.definition, sequence.definition) ||
      ownerKey(ownerAfterRenames(old, renames)) !== ownerKey(sequence.owner)
    ) {
      changes.push({ _tag: "SequenceChanged", after: sequence, before: old });
    }
  }
  const groupKey = (namespaceSource: TableIdentity, owner: string) =>
    JSON.stringify([namespaceOf(namespaceSource) ?? null, owner]);
  const groups = new Map<string, { added: DatabaseSequence[]; removed: DatabaseSequence[] }>();
  const group = (key: string) => {
    const found = groups.get(key) ?? { added: [], removed: [] };
    groups.set(key, found);
    return found;
  };
  for (const sequence of removed) {
    const owner = ownerKey(ownerAfterRenames(sequence, renames));
    if (owner !== null) {
      group(groupKey(sequenceNamespaceAfterRenames(sequence, renames), owner)).removed.push(
        sequence,
      );
    }
  }
  for (const sequence of added) {
    const owner = ownerKey(sequence.owner);
    if (owner !== null) {
      group(groupKey(sequence.identity, owner)).added.push(sequence);
    }
  }
  const paired = new Set<DatabaseSequence>();
  for (const found of groups.values()) {
    if (found.removed.length === 1 && found.added.length === 1) {
      const [old] = found.removed;
      const [next] = found.added;
      paired.add(old!);
      paired.add(next!);
      changes.push({ _tag: "SequenceRenamed", after: next!, before: old! });
    }
  }
  for (const sequence of removed) {
    if (!paired.has(sequence)) {
      changes.push({ _tag: "SequenceRemoved", sequence });
    }
  }
  for (const sequence of added) {
    if (!paired.has(sequence)) {
      changes.push({ _tag: "SequenceAdded", sequence });
    }
  }
  return changes;
};

/** The `before` triggers keyed as in the after model, and those that lose their key to another. */
const triggersAfterRenames = (before: DatabaseSchema, renames: SequenceRenames) => {
  const keyed = new Map<string, { target: TableIdentity; trigger: DatabaseTrigger }>();
  const displaced: DatabaseTrigger[] = [];
  const moved = (trigger: DatabaseTrigger) => renames.tables.has(tableKey(trigger.target));
  // Triggers that follow a renamed table come last: they win a key over a trigger of a dropped view
  // that had the table's new name.
  const ordered = [...(before.triggers ?? [])].sort((a, b) => Number(moved(a)) - Number(moved(b)));
  for (const trigger of ordered) {
    const target = renames.tables.get(tableKey(trigger.target)) ?? trigger.target;
    const key = triggerKey({ ...trigger, target });
    const previous = keyed.get(key);
    if (previous) {
      displaced.push(previous.trigger);
    }
    keyed.set(key, { target, trigger });
  }
  return { displaced, keyed };
};

/**
 * Trigger changes, paired by `triggerKey`. `renames` are the table renames the migration applies: a
 * trigger follows its renamed target. There are no trigger renames.
 */
export const diffTriggers = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: SequenceRenames = { columns: new Map(), tables: new Map() },
): readonly TriggerChange[] => {
  const { displaced, keyed: oldTriggers } = triggersAfterRenames(before, renames);
  const changes: TriggerChange[] = displaced.map((trigger) => ({
    _tag: "TriggerRemoved",
    trigger,
  }));
  const newTriggers = new Map((after.triggers ?? []).map((item) => [triggerKey(item), item]));
  for (const [key, { trigger }] of oldTriggers) {
    if (!newTriggers.has(key)) {
      changes.push({ _tag: "TriggerRemoved", trigger });
    }
  }
  for (const [key, trigger] of newTriggers) {
    const old = oldTriggers.get(key);
    if (!old) {
      changes.push({ _tag: "TriggerAdded", trigger });
    } else if (
      // With `scope: "target"` the key already holds the target; elsewhere a retarget is a change.
      tableKey(old.target) !== tableKey(trigger.target) ||
      !schemaValueEqual(old.trigger.definition, trigger.definition)
    ) {
      changes.push({ _tag: "TriggerChanged", after: trigger, before: old.trigger });
    }
  }
  return changes;
};

/** An object on a table or view, paired with its key after the renames the migration applies. */
interface OnTarget {
  readonly name: string;
  readonly target: TableIdentity;
}

/**
 * The objects of `before` by their key after `renames`: they follow their renamed target. Those
 * that follow a renamed relation come last, so they win a key over an object of a dropped relation
 * that had the new name; `displaced` are the objects that lost it.
 */
const followTargets = <T extends OnTarget>(
  before: readonly T[] | undefined,
  renames: SequenceRenames,
  key: (item: OnTarget) => string,
) => {
  const moved = (item: T) => renames.tables.has(tableKey(item.target));
  const old = new Map<string, T>();
  const displaced: T[] = [];
  for (const item of [...(before ?? [])].sort((x, y) => Number(moved(x)) - Number(moved(y)))) {
    const target = renames.tables.get(tableKey(item.target)) ?? item.target;
    const id = key({ name: item.name, target });
    const lost = old.get(id);
    if (lost) {
      displaced.push(lost);
    }
    old.set(id, item);
  }
  return { displaced, old };
};

const noSequenceRenames: SequenceRenames = { columns: new Map(), tables: new Map() };

/**
 * Rule changes, paired by `ruleKey`. `renames` are the table and view renames the migration
 * applies: a rule follows its renamed target. There are no rule renames.
 */
export const diffRules = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: SequenceRenames = noSequenceRenames,
): readonly RuleChange[] => {
  const { displaced, old } = followTargets(before.rules, renames, ruleKey);
  const changes: RuleChange[] = displaced.map((rule) => ({ _tag: "RuleRemoved", rule }));
  const next = new Map((after.rules ?? []).map((item) => [ruleKey(item), item]));
  for (const [key, rule] of old) {
    if (!next.has(key)) {
      changes.push({ _tag: "RuleRemoved", rule });
    }
  }
  for (const [key, rule] of next) {
    const was = old.get(key);
    if (!was) {
      changes.push({ _tag: "RuleAdded", rule });
    } else if (!schemaValueEqual(was.definition, rule.definition)) {
      changes.push({ _tag: "RuleChanged", after: rule, before: was });
    }
  }
  return changes;
};

/**
 * Policy changes, paired by `policyKey`, following table renames as `diffRules` does. Policies
 * have no renames of their own.
 */
export const diffPolicies = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: SequenceRenames = noSequenceRenames,
): readonly PolicyChange[] => {
  const { displaced, old } = followTargets(before.policies, renames, policyKey);
  const changes: PolicyChange[] = displaced.map((policy) => ({ _tag: "PolicyRemoved", policy }));
  const next = new Map((after.policies ?? []).map((item) => [policyKey(item), item]));
  for (const [key, policy] of old) {
    if (!next.has(key)) {
      changes.push({ _tag: "PolicyRemoved", policy });
    }
  }
  for (const [key, policy] of next) {
    const was = old.get(key);
    if (!was) {
      changes.push({ _tag: "PolicyAdded", policy });
    } else if (!schemaValueEqual(was.definition, policy.definition)) {
      changes.push({ _tag: "PolicyChanged", after: policy, before: was });
    }
  }
  return changes;
};

/**
 * Statistics changes, paired by `statisticsKey` (the identity: names are unique per schema).
 * `renames` are the table renames the migration applies: statistics follow their renamed table.
 * Statistics cannot change their table, so a different table is a removal and an addition.
 */
export const diffStatistics = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: SequenceRenames = noSequenceRenames,
): readonly StatisticsChange[] => {
  const changes: StatisticsChange[] = [];
  const old = new Map((before.statistics ?? []).map((item) => [statisticsKey(item), item]));
  const next = new Map((after.statistics ?? []).map((item) => [statisticsKey(item), item]));
  const targetBefore = (item: DatabaseStatistics) =>
    tableKey(renames.tables.get(tableKey(item.target)) ?? item.target);
  for (const [key, statistics] of old) {
    const now = next.get(key);
    if (!now || tableKey(now.target) !== targetBefore(statistics)) {
      changes.push({ _tag: "StatisticsRemoved", statistics });
    }
  }
  for (const [key, statistics] of next) {
    const was = old.get(key);
    if (!was || tableKey(statistics.target) !== targetBefore(was)) {
      changes.push({ _tag: "StatisticsAdded", statistics });
    } else if (!schemaValueEqual(was.definition, statistics.definition)) {
      changes.push({ _tag: "StatisticsChanged", after: statistics, before: was });
    }
  }
  return changes;
};

/** The enum and value renames of a migration, keyed by the enum's key before the rename. */
export interface EnumRenames {
  /** Per composite type (key before), each renamed attribute before and after. */
  readonly attributes?: AttributeRenames;
  readonly enums: ReadonlyMap<string, TableIdentity>;
  /** Types of the `types` list renamed (key before → identity after). */
  readonly types?: ReadonlyMap<string, TableIdentity>;
  /** Per enum, each renamed label before and after. */
  readonly values: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** The enum and label renames that undo those of `changes`; undefined when there are none. */
export const invertedEnumRenames = (
  changes: readonly Pick<Extract<EnumChange, { values: unknown }>, "after" | "before" | "values">[],
): EnumRenames | undefined => {
  const enums = new Map<string, TableIdentity>();
  const values = new Map<string, ReadonlyMap<string, string>>();
  for (const { after, before, values: labels } of changes) {
    const key = tableKey(after.identity);
    if (key !== tableKey(before.identity)) {
      enums.set(key, before.identity);
    }
    if (labels.length) {
      values.set(key, new Map(labels.map((label) => [label.after, label.before])));
    }
  }
  return enums.size || values.size ? { enums, values } : undefined;
};

/**
 * Enum changes, paired by `tableKey`. A renamed enum has one `EnumRenamed`, whether or not its
 * labels differ too. Removals and order are not judged here; external enums are ignored.
 */
export const diffEnums = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  renames: EnumRenames = { enums: new Map(), values: new Map() },
): readonly EnumChange[] => {
  const changes: EnumChange[] = [];
  const oldEnums = new Map((before.enums ?? []).map((item) => [tableKey(item.identity), item]));
  const newEnums = new Map((after.enums ?? []).map((item) => [tableKey(item.identity), item]));
  const valueRenames = (item: DatabaseEnum): readonly EnumValueRename[] => {
    const renamed = renames.values.get(tableKey(item.identity));
    return item.values.flatMap((label) => {
      const target = renamed?.get(label);
      return target === undefined ? [] : [{ after: target, before: label }];
    });
  };
  const renamed = new Map<string, DatabaseEnum>();
  for (const [key, item] of oldEnums) {
    const target = renames.enums.get(key);
    if (target && tableKey(target) !== key && newEnums.has(tableKey(target))) {
      renamed.set(tableKey(target), item);
    }
  }
  const sources = new Set(renamed.values());
  for (const [key, item] of oldEnums) {
    if (!sources.has(item) && (!newEnums.has(key) || renamed.has(key))) {
      changes.push({ _tag: "EnumRemoved", enum: item });
    }
  }
  for (const [key, item] of newEnums) {
    const source = renamed.get(key);
    if (source) {
      changes.push({
        _tag: "EnumRenamed",
        after: item,
        before: source,
        values: valueRenames(source),
      });
      continue;
    }
    const old = oldEnums.get(key);
    if (!old || sources.has(old)) {
      changes.push({ _tag: "EnumAdded", enum: item });
    } else if (
      !schemaValueEqual(old.values, item.values) ||
      !schemaValueEqual(old.options ?? {}, item.options ?? {})
    ) {
      changes.push({ _tag: "EnumChanged", after: item, before: old, values: valueRenames(old) });
    }
  }
  return changes;
};

/** Extensions are compared by name. Unpinning a version is no change. */
const diffExtensions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly ExtensionChange[] => {
  const changes: ExtensionChange[] = [];
  const oldExtensions = new Map((before.extensions ?? []).map((item) => [item.name, item]));
  const newExtensions = new Map((after.extensions ?? []).map((item) => [item.name, item]));
  for (const [name, extension] of oldExtensions) {
    if (!newExtensions.has(name)) {
      changes.push({ _tag: "ExtensionRemoved", extension });
    }
  }
  for (const [name, extension] of newExtensions) {
    const old = oldExtensions.get(name);
    if (!old) {
      changes.push({ _tag: "ExtensionAdded", extension });
      continue;
    }
    if (old.schema !== extension.schema) {
      changes.push({ _tag: "ExtensionSchemaChanged", after: extension, before: old });
    }
    if (extension.version !== undefined && extension.version !== old.version) {
      changes.push({ _tag: "ExtensionVersionChanged", after: extension, before: old });
    }
  }
  return changes;
};

/** Items are paired by key; a pair is changed when its definitions differ. */
const diffDefinitions = <T extends { readonly definition: SchemaValue }>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
  key: (item: T) => string,
) =>
  diffKeyed(
    new Map((before ?? []).map((item) => [key(item), item])),
    new Map((after ?? []).map((item) => [key(item), item])),
    (was, item) => schemaValueEqual(was.definition, item.definition),
  );

/** Splits two keyed lists into what was removed, added and, when not `same`, changed. */
const diffKeyed = <T>(
  old: ReadonlyMap<string, T>,
  next: ReadonlyMap<string, T>,
  same: (was: T, item: T) => boolean,
) => {
  const removed: T[] = [];
  const added: T[] = [];
  const changed: (readonly [T, T])[] = [];
  for (const [id, item] of old) {
    if (!next.has(id)) {
      removed.push(item);
    }
  }
  for (const [id, item] of next) {
    const was = old.get(id);
    if (!was) {
      added.push(item);
    } else if (!same(was, item)) {
      changed.push([was, item]);
    }
  }
  return { added, changed, removed };
};

/** Languages are compared by name, then by definition. */
const diffLanguages = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly LanguageChange[] => {
  const { added, changed, removed } = diffDefinitions(
    before.languages,
    after.languages,
    languageKey,
  );
  return [
    ...removed.map((language): LanguageChange => ({ _tag: "LanguageRemoved", language })),
    ...added.map((language): LanguageChange => ({ _tag: "LanguageAdded", language })),
    ...changed.map(([old, item]): LanguageChange => ({
      _tag: "LanguageChanged",
      after: item,
      before: old,
    })),
  ];
};

/** Transforms are compared by type and language, then by definition. */
const diffTransforms = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly TransformChange[] => {
  const { added, changed, removed } = diffDefinitions(
    before.transforms,
    after.transforms,
    transformKey,
  );
  return [
    ...removed.map((transform): TransformChange => ({ _tag: "TransformRemoved", transform })),
    ...added.map((transform): TransformChange => ({ _tag: "TransformAdded", transform })),
    ...changed.map(([old, item]): TransformChange => ({
      _tag: "TransformChanged",
      after: item,
      before: old,
    })),
  ];
};

/** Access methods are compared by name; a changed kind is a removal and an addition. */
const diffAccessMethods = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly AccessMethodChange[] => {
  const changes: AccessMethodChange[] = [];
  const old = new Map((before.accessMethods ?? []).map((item) => [item.name, item]));
  const next = new Map((after.accessMethods ?? []).map((item) => [item.name, item]));
  for (const [name, accessMethod] of old) {
    if (!next.has(name)) {
      changes.push({ _tag: "AccessMethodRemoved", accessMethod });
    }
  }
  for (const [name, accessMethod] of next) {
    const was = old.get(name);
    if (!was) {
      changes.push({ _tag: "AccessMethodAdded", accessMethod });
    } else if (was.kind !== accessMethod.kind) {
      changes.push({ _tag: "AccessMethodRemoved", accessMethod: was });
      changes.push({ _tag: "AccessMethodAdded", accessMethod });
    } else if (!schemaValueEqual(was.definition, accessMethod.definition)) {
      changes.push({ _tag: "AccessMethodChanged", after: accessMethod, before: was });
    }
  }
  return changes;
};

/** Conversions are compared by schema and name, then by definition. */
const diffConversions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly ConversionChange[] => {
  const { added, changed, removed } = diffDefinitions(
    before.conversions,
    after.conversions,
    conversionKey,
  );
  return [
    ...removed.map((conversion): ConversionChange => ({ _tag: "ConversionRemoved", conversion })),
    ...added.map((conversion): ConversionChange => ({ _tag: "ConversionAdded", conversion })),
    ...changed.map(([old, item]): ConversionChange => ({
      _tag: "ConversionChanged",
      after: item,
      before: old,
    })),
  ];
};

/** Publications are compared by name, then by definition. */
const diffPublications = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly PublicationChange[] => {
  const { added, changed, removed } = diffDefinitions(
    before.publications,
    after.publications,
    (item) => item.name,
  );
  return [
    ...removed.map((publication): PublicationChange => ({
      _tag: "PublicationRemoved",
      publication,
    })),
    ...added.map((publication): PublicationChange => ({ _tag: "PublicationAdded", publication })),
    ...changed.map(([old, item]): PublicationChange => ({
      _tag: "PublicationChanged",
      after: item,
      before: old,
    })),
  ];
};

/** Subscriptions are compared by name, then by definition. */
const diffSubscriptions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly SubscriptionChange[] => {
  const { added, changed, removed } = diffDefinitions(
    before.subscriptions,
    after.subscriptions,
    (item) => item.name,
  );
  return [
    ...removed.map((subscription): SubscriptionChange => ({
      _tag: "SubscriptionRemoved",
      subscription,
    })),
    ...added.map((subscription): SubscriptionChange => ({
      _tag: "SubscriptionAdded",
      subscription,
    })),
    ...changed.map(([old, item]): SubscriptionChange => ({
      _tag: "SubscriptionChanged",
      after: item,
      before: old,
    })),
  ];
};

/**
 * Members of external publications are paired by publication and table, and compared by
 * definition. A member follows the rename of its table, as a security label does, so a renamed
 * table keeps its member. Removals come first, then additions, then changes.
 */
export const diffPublicationMembers = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  changes: DatabaseDiff["changes"] = [],
): readonly PublicationMemberChange[] => {
  const renamed = new Map<string, TableIdentity>();
  for (const change of changes) {
    if (change._tag === "TableRenamed") {
      renamed.set(tableKey(change.before.identity), change.after.identity);
    }
  }
  const { added, changed, removed } = diffDefinitions(
    (before.publicationMembers ?? []).map((item) => ({
      ...item,
      table: renamed.get(tableKey(item.table)) ?? item.table,
    })),
    after.publicationMembers,
    publicationMemberKey,
  );
  return [
    ...removed.map((member): PublicationMemberChange => ({
      _tag: "PublicationMemberRemoved",
      member,
    })),
    ...added.map((member): PublicationMemberChange => ({ _tag: "PublicationMemberAdded", member })),
    ...changed.map(([old, item]): PublicationMemberChange => ({
      _tag: "PublicationMemberChanged",
      after: item,
      before: old,
    })),
  ];
};

/**
 * Names a comment target of the before model as the after model names it, across the renames of
 * `changes`: tables (and their row types), columns, sequences, enums, types and domains.
 */
const retargetAcrossRenames = (changes: DatabaseDiff["changes"]) => {
  const renamed = new Map<string, Map<string, TableIdentity>>();
  const columns = new Map<string, Map<string, string>>();
  const rename = (kind: string, from: TableIdentity, to: TableIdentity) => {
    const kindMap = renamed.get(kind) ?? new Map<string, TableIdentity>();
    kindMap.set(tableKey(from), to);
    renamed.set(kind, kindMap);
  };
  for (const change of changes) {
    if (change._tag === "TableChanged" || change._tag === "TableRenamed") {
      if (change._tag === "TableRenamed") {
        rename("table", change.before.identity, change.after.identity);
      }
      for (const item of change.changes) {
        if (item._tag === "ColumnRenamed") {
          const key = tableKey(change.before.identity);
          const map = columns.get(key) ?? new Map<string, string>();
          map.set(item.before.key, item.after.key);
          columns.set(key, map);
        }
      }
    } else if (change._tag === "SequenceRenamed") {
      rename("sequence", change.before.identity, change.after.identity);
    } else if (change._tag === "EnumRenamed") {
      rename("enum", change.before.identity, change.after.identity);
    } else if (change._tag === "TypeRenamed") {
      rename("type", change.before.identity, change.after.identity);
    } else if (change._tag === "DomainRenamed") {
      rename("domain", change.before.identity, change.after.identity);
    }
  }
  const moved = (kind: string, identity: TableIdentity) =>
    renamed.get(kind)?.get(tableKey(identity));
  return (target: CommentTarget): CommentTarget => {
    switch (target.kind) {
      case "table":
      case "sequence":
      case "enum":
      case "domain":
        return { ...target, identity: moved(target.kind, target.identity) ?? target.identity };
      // A type target may name the row type of a table.
      case "type":
        return {
          ...target,
          identity:
            moved("type", target.identity) ?? moved("table", target.identity) ?? target.identity,
        };
      case "column":
        return {
          ...target,
          column: columns.get(tableKey(target.table))?.get(target.column) ?? target.column,
          table: moved("table", target.table) ?? target.table,
        };
      default:
        return target;
    }
  };
};

/**
 * Security labels are paired by `securityLabelKey` (target and provider) and compared by text.
 * Removals come first, then additions, then changes, as for publications.
 */
export const diffSecurityLabels = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  changes: DatabaseDiff["changes"] = [],
): readonly SecurityLabelChange[] => {
  const retarget = retargetAcrossRenames(changes);
  const old = new Map(
    (before.securityLabels ?? []).map((item) => {
      const target = { ...item, target: retarget(item.target) };
      return [securityLabelKey(target), target] as const;
    }),
  );
  const next = new Map((after.securityLabels ?? []).map((item) => [securityLabelKey(item), item]));
  const { added, changed, removed } = diffKeyed(old, next, (was, item) => was.label === item.label);
  return [
    ...removed.map((securityLabel): SecurityLabelChange => ({
      _tag: "SecurityLabelRemoved",
      securityLabel,
    })),
    ...added.map((securityLabel): SecurityLabelChange => ({
      _tag: "SecurityLabelAdded",
      securityLabel,
    })),
    ...changed.map(([before, after]): SecurityLabelChange => ({
      _tag: "SecurityLabelChanged",
      after,
      before,
    })),
  ];
};

/** The items of an access list as a set: order and repetition do not matter. */
const itemSet = ({ items }: { readonly items: readonly DatabasePrivilegeItem[] }) =>
  new Set(
    items.map(({ grantable, grantee, grantor, privilege }) =>
      JSON.stringify([grantee, grantor, privilege, grantable]),
    ),
  );

const sameItems = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((item) => right.has(item));

/**
 * Access lists are paired by `privilegesKey` and their items compared as sets. Removals come
 * first, then additions, then changes, as for security labels.
 */
export const diffPrivileges = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  changes: DatabaseDiff["changes"] = [],
): readonly PrivilegesChange[] => {
  const retarget = retargetAcrossRenames(changes);
  const old = new Map(
    (before.privileges ?? []).map((item) => {
      const target = retarget(item.target);
      return [privilegesKey(target), { ...item, target }] as const;
    }),
  );
  const next = new Map((after.privileges ?? []).map((item) => [privilegesKey(item.target), item]));
  const { added, changed, removed } = diffKeyed(old, next, (was, item) =>
    sameItems(itemSet(was), itemSet(item)),
  );
  return [
    ...removed.map((privileges): PrivilegesChange => ({ _tag: "PrivilegesRemoved", privileges })),
    ...added.map((privileges): PrivilegesChange => ({ _tag: "PrivilegesAdded", privileges })),
    ...changed.map(([before, after]): PrivilegesChange => ({
      _tag: "PrivilegesChanged",
      after,
      before,
    })),
  ];
};

/**
 * Default privileges are paired by `defaultPrivilegesKey` and their items compared as sets.
 * Removals come first, then additions, then changes. Core renames neither a role nor a schema.
 */
const diffDefaultPrivileges = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly DefaultPrivilegesChange[] => {
  const keyed = ({ defaultPrivileges = [] }: DatabaseSchema) =>
    new Map(defaultPrivileges.map((item) => [defaultPrivilegesKey(item), item]));
  const { added, changed, removed } = diffKeyed(keyed(before), keyed(after), (was, item) =>
    sameItems(itemSet(was), itemSet(item)),
  );
  return [
    ...removed.map((defaultPrivileges): DefaultPrivilegesChange => ({
      _tag: "DefaultPrivilegesRemoved",
      defaultPrivileges,
    })),
    ...added.map((defaultPrivileges): DefaultPrivilegesChange => ({
      _tag: "DefaultPrivilegesAdded",
      defaultPrivileges,
    })),
    ...changed.map(([before, after]): DefaultPrivilegesChange => ({
      _tag: "DefaultPrivilegesChanged",
      after,
      before,
    })),
  ];
};

/** Operators are compared by identity and operand types, then by definition. */
const diffOperators = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly OperatorChange[] => {
  const { added, changed, removed } = diffDefinitions(
    before.operators,
    after.operators,
    operatorKey,
  );
  return [
    ...removed.map((operator): OperatorChange => ({ _tag: "OperatorRemoved", operator })),
    ...added.map((operator): OperatorChange => ({ _tag: "OperatorAdded", operator })),
    ...changed.map(([old, item]): OperatorChange => ({
      _tag: "OperatorChanged",
      after: item,
      before: old,
    })),
  ];
};

/** `validateDatabase` code of a duplicate text search object, by kind. */
const duplicateTextSearchCode = {
  configuration: "DuplicateTextSearchConfiguration",
  dictionary: "DuplicateTextSearchDictionary",
  parser: "DuplicateTextSearchParser",
  template: "DuplicateTextSearchTemplate",
} as const;

/** Text search objects are compared by kind and identity, then by definition. */
const diffTextSearch = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly TextSearchObjectChange[] => {
  const { added, changed, removed } = diffDefinitions(
    before.textSearch,
    after.textSearch,
    textSearchKey,
  );
  return [
    ...removed.map((textSearch): TextSearchObjectChange => ({
      _tag: "TextSearchObjectRemoved",
      textSearch,
    })),
    ...added.map((textSearch): TextSearchObjectChange => ({
      _tag: "TextSearchObjectAdded",
      textSearch,
    })),
    ...changed.map(([old, item]): TextSearchObjectChange => ({
      _tag: "TextSearchObjectChanged",
      after: item,
      before: old,
    })),
  ];
};

/** Options are compared by name and value; their written order is not semantic. */
const foreignDataOptionsEqual = (
  before: readonly { readonly name: string; readonly value: string }[] = [],
  after: readonly { readonly name: string; readonly value: string }[] = [],
): boolean => {
  const sorted = (options: typeof before) =>
    [...options].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
  const left = sorted(before);
  const right = sorted(after);
  return (
    left.length === right.length &&
    left.every((option, index) => {
      const other = right[index]!;
      return option.name === other.name && option.value === other.value;
    })
  );
};

/** Foreign data is compared by its key, then by definition and options. */
const diffForeignData = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly ForeignDataChange[] => {
  const old = new Map((before.foreignData ?? []).map((item) => [foreignDataKey(item), item]));
  const next = new Map((after.foreignData ?? []).map((item) => [foreignDataKey(item), item]));
  const changes: ForeignDataChange[] = [];
  for (const [id, item] of old) {
    if (!next.has(id)) {
      changes.push({ _tag: "ForeignDataRemoved", foreignData: item });
    }
  }
  for (const [id, item] of next) {
    const was = old.get(id);
    if (was === undefined) {
      changes.push({ _tag: "ForeignDataAdded", foreignData: item });
    } else if (
      !schemaValueEqual(was.definition, item.definition) ||
      !foreignDataOptionsEqual(was.options, item.options)
    ) {
      changes.push({ _tag: "ForeignDataChanged", after: item, before: was });
    }
  }
  return changes;
};

/** Casts are compared by source and target types, then by definition. */
const diffCasts = (before: DatabaseSchema, after: DatabaseSchema): readonly CastChange[] => {
  const { added, changed, removed } = diffDefinitions(before.casts, after.casts, castKey);
  return [
    ...removed.map((cast): CastChange => ({ _tag: "CastRemoved", cast })),
    ...added.map((cast): CastChange => ({ _tag: "CastAdded", cast })),
    ...changed.map(([old, item]): CastChange => ({
      _tag: "CastChanged",
      after: item,
      before: old,
    })),
  ];
};

/**
 * Families are compared by identity and access method, then by definition. Classes are compared
 * inside each family that both models hold, by access method and identity: a class that moves to
 * another family is removed from the old one and added to the new one. Removals come first, so a
 * class leaves before its family is dropped.
 */
const diffOperatorFamilies = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly (OperatorFamilyChange | OperatorClassChange)[] => {
  const { added, changed, removed } = diffDefinitions(
    before.operatorFamilies,
    after.operatorFamilies,
    operatorFamilyKey,
  );
  const previous = new Map(
    (before.operatorFamilies ?? []).map((family) => [operatorFamilyKey(family), family]),
  );
  const classes = (after.operatorFamilies ?? []).flatMap(
    (family): readonly OperatorClassChange[] => {
      const was = previous.get(operatorFamilyKey(family));
      return was === undefined ? [] : diffOperatorClasses(was, family);
    },
  );
  return [
    ...classes.filter((change) => change._tag === "OperatorClassRemoved"),
    ...removed.map((family): OperatorFamilyChange => ({ _tag: "OperatorFamilyRemoved", family })),
    ...added.map((family): OperatorFamilyChange => ({ _tag: "OperatorFamilyAdded", family })),
    ...changed.map(([old, item]): OperatorFamilyChange => ({
      _tag: "OperatorFamilyChanged",
      after: item,
      before: old,
    })),
    ...classes.filter((change) => change._tag !== "OperatorClassRemoved"),
  ];
};

/** The classes of one family that both models hold, by access method and identity. */
const diffOperatorClasses = (
  before: DatabaseOperatorFamily,
  after: DatabaseOperatorFamily,
): readonly OperatorClassChange[] => {
  const family = { identity: after.identity, method: after.method };
  const { added, changed, removed } = diffDefinitions(before.classes, after.classes, (item) =>
    operatorClassKey(after.method, item),
  );
  return [
    ...removed.map((operatorClass): OperatorClassChange => ({
      _tag: "OperatorClassRemoved",
      family,
      operatorClass,
    })),
    ...added.map((operatorClass): OperatorClassChange => ({
      _tag: "OperatorClassAdded",
      family,
      operatorClass,
    })),
    ...changed.map(([old, item]): OperatorClassChange => ({
      _tag: "OperatorClassChanged",
      after: item,
      before: old,
      family,
    })),
  ];
};

/** Event triggers are compared by name, then by definition. */
const diffEventTriggers = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly EventTriggerChange[] => {
  const changes: EventTriggerChange[] = [];
  const old = new Map((before.eventTriggers ?? []).map((item) => [item.name, item]));
  const next = new Map((after.eventTriggers ?? []).map((item) => [item.name, item]));
  for (const [name, eventTrigger] of old) {
    if (!next.has(name)) {
      changes.push({ _tag: "EventTriggerRemoved", eventTrigger });
    }
  }
  for (const [name, eventTrigger] of next) {
    const was = old.get(name);
    if (!was) {
      changes.push({ _tag: "EventTriggerAdded", eventTrigger });
    } else if (!schemaValueEqual(was.definition, eventTrigger.definition)) {
      changes.push({ _tag: "EventTriggerChanged", after: eventTrigger, before: was });
    }
  }
  return changes;
};

/** Virtual tables are compared by identity, then by module and definition; `columns` are derived. */
const diffVirtualTables = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly VirtualTableChange[] => {
  const changes: VirtualTableChange[] = [];
  const old = new Map(
    (before.virtualTables ?? []).map((item) => [tableKey(item.identity), item] as const),
  );
  const next = new Map(
    (after.virtualTables ?? []).map((item) => [tableKey(item.identity), item] as const),
  );
  for (const [key, virtualTable] of old) {
    if (!next.has(key)) {
      changes.push({ _tag: "VirtualTableRemoved", virtualTable });
    }
  }
  for (const [key, virtualTable] of next) {
    const was = old.get(key);
    if (!was) {
      changes.push({ _tag: "VirtualTableAdded", virtualTable });
    } else if (
      was.module !== virtualTable.module ||
      !schemaValueEqual(was.definition, virtualTable.definition)
    ) {
      changes.push({ _tag: "VirtualTableChanged", after: virtualTable, before: was });
    }
  }
  return changes;
};

/** The answers a virtual table offers; without the dialect's member, those of any table. */
export const virtualTableAnswers = (
  support: VirtualTableSupport | undefined,
  before: DatabaseVirtualTable,
  after?: DatabaseVirtualTable,
): readonly VirtualTableAnswer[] =>
  support?.answers(before, after) ?? ["drop", "drop_if_empty", "migrate"];

/** How down keeps the rows of a table that only down has to recreate. */
export const downOnlyRows = (offered: readonly VirtualTableAnswer[]) =>
  (["rebuild", "copy"] as const).find((rows) => offered.includes(rows));

/**
 * The kept tables that `recreated` lists and that nothing in `changed` (changes or procedures)
 * names already (ADR 0077, Decisions recorded at SQV-07 C).
 */
export const recreatedVirtualTables = (
  support: VirtualTableSupport | undefined,
  before: DatabaseSchema,
  after: DatabaseSchema,
  changed: readonly object[],
): readonly { readonly after: DatabaseVirtualTable; readonly before: DatabaseVirtualTable }[] => {
  if (!support) {
    return [];
  }
  const named = new Set(
    changed.flatMap((item) => {
      const { _tag, ...sides } = item as { readonly _tag: string };
      return _tag.includes("VirtualTable")
        ? Object.values(sides).flatMap((side) =>
            typeof side === "object" ? [tableKey((side as DatabaseVirtualTable).identity)] : [],
          )
        : [];
    }),
  );
  const listed = new Set(support.recreated(before, after).map(tableKey));
  const next = new Map(
    (after.virtualTables ?? []).map((item) => [tableKey(item.identity), item] as const),
  );
  return (before.virtualTables ?? []).flatMap((table) => {
    const key = tableKey(table.identity);
    const kept = next.get(key);
    return kept && listed.has(key) && !named.has(key) ? [{ after: kept, before: table }] : [];
  });
};

/**
 * The objects that both lists hold, as `[before, after]` in after order. `renamed` maps the key of a
 * renamed after object to its key before; the source of a rename pairs with nothing else.
 */
const pairs = <T>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
  key: (item: T) => string,
  renamed: ReadonlyMap<string, string> = new Map(),
): readonly (readonly [T, T])[] => {
  const old = new Map((before ?? []).map((item) => [key(item), item]));
  const sources = new Set(renamed.values());
  return (after ?? []).flatMap((item) => {
    const own = key(item);
    const source = renamed.get(own) ?? (sources.has(own) ? undefined : own);
    const previous = source === undefined ? undefined : old.get(source);
    return previous === undefined ? [] : [[previous, item] as const];
  });
};

/** Constraints that are equal apart from their comment, preferring those with the same comment. */
const constraintPairs = (
  before: readonly Constraint[],
  after: readonly Constraint[],
): readonly (readonly [Constraint, Constraint])[] => {
  const unused = new Set(before.keys());
  const found = new Map<number, Constraint>();
  for (const sameComment of [true, false]) {
    for (const [position, item] of after.entries()) {
      if (found.has(position)) {
        continue;
      }
      const match = [...unused].find(
        (index) =>
          constraintsEqual([before[index]!], [item]) &&
          (!sameComment || before[index]!.comment === item.comment),
      );
      if (match !== undefined) {
        unused.delete(match);
        found.set(position, before[match]!);
      }
    }
  }
  return after.flatMap((item, position) => {
    const previous = found.get(position);
    return previous ? [[previous, item] as const] : [];
  });
};

/**
 * Comment changes of the managed objects that both models hold. `changes` are the changes of the
 * migration: their table, column, sequence and enum renames pair objects across a rename. Added and
 * removed objects have no change here.
 */
export const diffComments = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  changes: DatabaseDiff["changes"] = [],
): readonly CommentChange[] => {
  const found: CommentChange[] = [];
  const compare = (
    previous: string | undefined,
    next: string | undefined,
    target: CommentTarget,
  ) => {
    if (previous !== next) {
      found.push({
        _tag: "CommentChanged",
        ...(next === undefined ? {} : { after: next }),
        ...(previous === undefined ? {} : { before: previous }),
        target,
      });
    }
  };
  const tables = new Map<string, string>();
  const columns = new Map<string, Map<string, string>>();
  const sequences = new Map<string, string>();
  const enums = new Map<string, string>();
  for (const change of changes) {
    if (change._tag === "TableChanged" || change._tag === "TableRenamed") {
      const key = tableKey(change.after.identity);
      if (change._tag === "TableRenamed") {
        tables.set(key, tableKey(change.before.identity));
      }
      for (const item of change.changes) {
        if (item._tag === "ColumnRenamed") {
          const renamed = columns.get(key) ?? new Map<string, string>();
          renamed.set(item.after.key, item.before.key);
          columns.set(key, renamed);
        }
      }
    } else if (change._tag === "SequenceRenamed") {
      sequences.set(tableKey(change.after.identity), tableKey(change.before.identity));
    } else if (change._tag === "EnumRenamed") {
      enums.set(tableKey(change.after.identity), tableKey(change.before.identity));
    }
  }
  for (const [old, item] of pairs(before.namespaces, after.namespaces, (item) =>
    namespaceKey(item.identity),
  )) {
    compare(old.comment, item.comment, { identity: item.identity, kind: "namespace" });
  }
  for (const [old, item] of pairs(before.extensions, after.extensions, (item) => item.name)) {
    compare(old.comment, item.comment, { kind: "extension", name: item.name });
  }
  const identityKey = (item: { readonly identity: TableIdentity }) => tableKey(item.identity);
  for (const [old, item] of pairs(before.enums, after.enums, identityKey, enums)) {
    compare(old.comment, item.comment, { identity: item.identity, kind: "enum" });
  }
  for (const [old, table] of pairs(before.tables, after.tables, identityKey, tables)) {
    const identity = table.identity;
    const constraints = (previous: readonly Constraint[], next: readonly Constraint[]) => {
      for (const [source, { comment, kind, properties }] of constraintPairs(previous, next)) {
        compare(source.comment, comment, {
          constraint: { kind, properties },
          kind: "constraint",
          table: identity,
        });
      }
    };
    compare(old.comment, table.comment, { identity, kind: "table" });
    for (const [source, column] of pairs(
      old.columns,
      table.columns,
      (item) => item.key,
      columns.get(tableKey(identity)),
    )) {
      compare(source.comment, column.comment, {
        column: column.key,
        kind: "column",
        table: identity,
      });
      constraints(source.constraints, column.constraints);
    }
    constraints(old.constraints, table.constraints);
    for (const [source, index] of pairs(old.indexes, table.indexes, (item) => item.key)) {
      compare(source.comment, index.comment, { index: index.key, kind: "index", table: identity });
    }
  }
  for (const [old, view] of pairs(before.views, after.views, identityKey)) {
    compare(old.comment, view.comment, { identity: view.identity, kind: "view" });
    const previous = new Map(Object.entries(old.columnComments ?? {}));
    const next = new Map(Object.entries(view.columnComments ?? {}));
    for (const column of new Set([...next.keys(), ...previous.keys()])) {
      compare(previous.get(column), next.get(column), {
        column,
        kind: "viewColumn",
        view: view.identity,
      });
    }
  }
  const renames = sequenceRenames(changes);
  const oldTriggers = triggersAfterRenames(before, renames).keyed;
  for (const trigger of after.triggers ?? []) {
    const old = oldTriggers.get(triggerKey(trigger));
    if (old) {
      compare(old.trigger.comment, trigger.comment, {
        kind: "trigger",
        name: trigger.identity.name,
        target: trigger.target,
      });
    }
  }
  for (const [old, item] of pairs(before.sequences, after.sequences, identityKey, sequences)) {
    compare(old.comment, item.comment, { identity: item.identity, kind: "sequence" });
  }
  for (const [old, item] of pairs(before.eventTriggers, after.eventTriggers, (item) => item.name)) {
    compare(old.comment, item.comment, { kind: "eventTrigger", name: item.name });
  }
  for (const [old, item] of pairs(before.languages, after.languages, languageKey)) {
    compare(old.comment, item.comment, { kind: "language", name: item.name });
  }
  for (const [old, item] of pairs(before.transforms, after.transforms, transformKey)) {
    compare(old.comment, item.comment, {
      kind: "transform",
      language: item.language,
      type: item.type,
    });
  }
  for (const [old, item] of pairs(before.accessMethods, after.accessMethods, (item) => item.name)) {
    // A changed kind is a removal and an addition: its comment is not compared.
    if (old.kind === item.kind) {
      compare(old.comment, item.comment, { kind: "accessMethod", name: item.name });
    }
  }
  for (const [old, item] of pairs(before.conversions, after.conversions, conversionKey)) {
    compare(old.comment, item.comment, { identity: item.identity, kind: "conversion" });
  }
  for (const [old, item] of pairs(before.publications, after.publications, (item) => item.name)) {
    compare(old.comment, item.comment, { kind: "publication", name: item.name });
  }
  for (const [old, item] of pairs(before.subscriptions, after.subscriptions, (item) => item.name)) {
    compare(old.comment, item.comment, { kind: "subscription", name: item.name });
  }
  for (const [old, item] of pairs(before.operators, after.operators, operatorKey)) {
    compare(old.comment, item.comment, {
      identity: item.identity,
      kind: "operator",
      ...(item.left === undefined ? {} : { left: item.left }),
      right: item.right,
    });
  }
  for (const [old, item] of pairs(before.casts, after.casts, castKey)) {
    compare(old.comment, item.comment, { kind: "cast", source: item.source, target: item.target });
  }
  for (const [old, item] of pairs(before.foreignData, after.foreignData, foreignDataKey)) {
    // A user mapping has no comment.
    if (old.kind !== "userMapping" && item.kind !== "userMapping") {
      compare(old.comment, item.comment, { kind: item.kind, name: item.name });
    }
  }
  for (const [old, item] of pairs(before.textSearch, after.textSearch, textSearchKey)) {
    compare(old.comment, item.comment, {
      identity: item.identity,
      kind: textSearchTargetKind[item.kind],
    });
  }
  for (const [old, item] of pairs(
    before.operatorFamilies,
    after.operatorFamilies,
    operatorFamilyKey,
  )) {
    compare(old.comment, item.comment, {
      identity: item.identity,
      kind: "operatorFamily",
      method: item.method,
    });
  }
  const classesOf = (database: DatabaseSchema) =>
    (database.operatorFamilies ?? []).flatMap((family) =>
      (family.classes ?? []).map((operatorClass) => ({ method: family.method, operatorClass })),
    );
  for (const [old, item] of pairs(
    classesOf(before),
    classesOf(after),
    ({ method, operatorClass }) => operatorClassKey(method, operatorClass),
  )) {
    compare(old.operatorClass.comment, item.operatorClass.comment, {
      identity: item.operatorClass.identity,
      kind: "operatorClass",
      method: item.method,
    });
  }
  for (const kind of ["rule", "policy"] as const) {
    const key = kind === "rule" ? ruleKey : policyKey;
    const { old } = followTargets(kind === "rule" ? before.rules : before.policies, renames, key);
    for (const item of (kind === "rule" ? after.rules : after.policies) ?? []) {
      const was = old.get(key(item));
      if (was) {
        compare(was.comment, item.comment, { kind, name: item.name, target: item.target });
      }
    }
  }
  const statistics = new Map((before.statistics ?? []).map((item) => [statisticsKey(item), item]));
  for (const item of after.statistics ?? []) {
    const was = statistics.get(statisticsKey(item));
    if (
      was &&
      tableKey(renames.tables.get(tableKey(was.target)) ?? was.target) === tableKey(item.target)
    ) {
      compare(was.comment, item.comment, { identity: item.identity, kind: "statistics" });
    }
  }
  for (const [old, item] of pairs(before.functions, after.functions, functionKey)) {
    compare(old.comment, item.comment, {
      identity: item.identity,
      kind: "function",
      signature: item.signature,
    });
  }
  return found;
};

/** Compare normalized relational models without parsing SQL or consulting a dialect. */
export const diffDatabases = (
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<DatabaseDiff, SchemaDiffError> =>
  Effect.gen(function* () {
    const diagnostics = [
      ...validateDatabase(before, "before"),
      ...validateDatabase(after, "after"),
    ];
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const changes: DatabaseDiff["changes"][number][] = [];
    const oldNamespaces = new Map(
      (before.namespaces ?? []).map((namespace) => [namespaceKey(namespace.identity), namespace]),
    );
    const newNamespaces = new Map(
      (after.namespaces ?? []).map((namespace) => [namespaceKey(namespace.identity), namespace]),
    );
    for (const [key, namespace] of oldNamespaces) {
      if (!newNamespaces.has(key)) {
        changes.push({ _tag: "NamespaceRemoved", namespace });
      }
    }
    for (const [key, namespace] of newNamespaces) {
      const old = oldNamespaces.get(key);
      if (!old) {
        changes.push({ _tag: "NamespaceAdded", namespace });
      } else if (old.name !== namespace.name || !schemaValueEqual(old.options, namespace.options)) {
        changes.push({ _tag: "NamespaceChanged", after: namespace, before: old });
      }
    }
    changes.push(...diffExtensions(before, after));
    changes.push(...diffEventTriggers(before, after));
    changes.push(...diffLanguages(before, after));
    changes.push(...diffTransforms(before, after));
    changes.push(...diffAccessMethods(before, after));
    changes.push(...diffConversions(before, after));
    changes.push(...diffPublications(before, after));
    changes.push(...diffSubscriptions(before, after));
    changes.push(...diffOperators(before, after));
    changes.push(...diffCasts(before, after));
    changes.push(...diffOperatorFamilies(before, after));
    changes.push(...diffTextSearch(before, after));
    changes.push(...diffForeignData(before, after));
    changes.push(...diffEnums(before, after));
    changes.push(...diffCollations(before, after));
    changes.push(...diffTypeObjects(before, after));
    changes.push(...diffDomains(before, after));
    const previous = new Map(before.tables.map((table) => [tableKey(table.identity), table]));
    const next = new Map(after.tables.map((table) => [tableKey(table.identity), table]));
    for (const [key, table] of previous) {
      if (!next.has(key)) {
        changes.push({ _tag: "TableRemoved", definition: table, table: table.identity });
      }
    }
    for (const [key, table] of next) {
      const old = previous.get(key);
      if (!old) {
        changes.push({ _tag: "TableAdded", definition: table, table: table.identity });
      } else {
        const alterations = compareTable(old, table);
        if (alterations.length) {
          changes.push({
            _tag: "TableChanged",
            after: table,
            before: old,
            changes: alterations,
            table: table.identity,
          });
        }
      }
    }
    const oldViews = new Map((before.views ?? []).map((view) => [tableKey(view.identity), view]));
    const newViews = new Map((after.views ?? []).map((view) => [tableKey(view.identity), view]));
    for (const [key, view] of oldViews) {
      if (!newViews.has(key)) {
        changes.push({ _tag: "ViewRemoved", view });
      }
    }
    for (const [key, view] of newViews) {
      const old = oldViews.get(key);
      if (!old) {
        changes.push({ _tag: "ViewAdded", view });
      } else if (
        !schemaValueEqual(old.columns ?? null, view.columns ?? null) ||
        !schemaValueEqual(old.query, view.query) ||
        !schemaValueEqual(old.options ?? {}, view.options ?? {})
      ) {
        changes.push({ _tag: "ViewChanged", after: view, before: old });
      }
    }
    changes.push(...diffVirtualTables(before, after));
    changes.push(...diffRules(before, after));
    changes.push(...diffPolicies(before, after));
    changes.push(...diffStatistics(before, after));
    changes.push(...diffTriggers(before, after));
    changes.push(...diffSequences(before, after));
    changes.push(...diffFunctions(before, after));
    changes.push(...diffComments(before, after, changes));
    changes.push(...diffSecurityLabels(before, after, changes));
    changes.push(...diffPrivileges(before, after, changes));
    changes.push(...diffDefaultPrivileges(before, after));
    changes.push(...diffPublicationMembers(before, after, changes));
    return { changes };
  });
