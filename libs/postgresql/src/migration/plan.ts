import { Data } from "effect";

import { tableKey } from "@uncutsql/core";
import type { TableIdentity } from "@uncutsql/core";

import type { CreateAccessMethod } from "../codecs/access-method.ts";
import type { AlterFunctionOption } from "../codecs/alter-function.ts";
import type { AlterIndex, AlterIndexAttach, AlterIndexDependsOn } from "../codecs/alter-index.ts";
import type {
  AlterMaterializedView,
  AlterMaterializedViewDependsOn,
} from "../codecs/alter-materialized-view.ts";
import type {
  AlterTableAlterConstraint,
  AlterTableAttachPartition,
  AlterTableColumnFdwOptions,
  AlterTableColumnOptions,
  AlterTableConstraintInheritance,
  AlterTableDetachPartition,
  AlterTableInherit,
  AlterTableNoInherit,
  AlterTableNotOf,
  AlterTableOf,
  AlterTablePropertyAction,
  AlterTableSetCompression,
  AlterTableSetOptions,
  AlterTableSetRule,
  AlterTableSetStatistics,
  AlterTableSetStorage,
  AlterTableSetTriggerState,
  AlterTableValidateConstraint,
} from "../codecs/alter-table.ts";
import type { AlterTriggerDependsOn } from "../codecs/alter-trigger.ts";
import type { AlterView } from "../codecs/alter-view.ts";
import type { CreateCast } from "../codecs/cast.ts";
import type { CommentTarget } from "../codecs/comment.ts";
import type { AlterConversionOwner, CreateConversion } from "../codecs/conversion.ts";
import type { AggregateSignature, CreateAggregate } from "../codecs/create-aggregate.ts";
import type {
  AlterCollationOwner,
  AlterCollationRename,
  AlterCollationSetSchema,
  CreateCollationStatement,
} from "../codecs/create-collation.ts";
import type { AlterDomain, CreateDomain } from "../codecs/create-domain.ts";
import type { AlterExtensionMember, CreateExtension } from "../codecs/create-extension.ts";
import type { CreateForeignTable } from "../codecs/create-foreign-table.ts";
import type { CreateFunction } from "../codecs/create-function.ts";
import type { NamedCreateIndex } from "../codecs/create-index.ts";
import type { CreateSequence } from "../codecs/create-sequence.ts";
import type {
  ColumnDefinition,
  CreateTable,
  IdentityColumnConstraint,
  IdentityOption,
  SequenceOption,
  TableConstraint,
} from "../codecs/create-table/types.ts";
import type { CreateTrigger } from "../codecs/create-trigger.ts";
import type {
  AlterTypeAddValue,
  AlterTypeAttributes,
  AlterTypeOwner,
  AlterTypeRenameAttribute,
  AlterTypeSet,
  AlterTypeSetSchema,
  CreateType,
} from "../codecs/create-type.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { AlterDefaultPrivileges } from "../codecs/default-privileges.ts";
import type {
  AlterEventTriggerOwner,
  AlterEventTriggerState,
  CreateEventTrigger,
} from "../codecs/event-trigger.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type {
  AlterForeignDataWrapper,
  AlterForeignDataWrapperOwner,
  AlterServer,
  AlterServerOwner,
  AlterUserMapping,
  CreateForeignDataWrapper,
  CreateServer,
  CreateUserMapping,
} from "../codecs/foreign-data.ts";
import type { GrantPrivileges, RevokePrivileges } from "../codecs/grant.ts";
import type { AlterLanguageOwner, CreateLanguage } from "../codecs/language.ts";
import type {
  AlterOperatorClass,
  CreateOperatorClass,
  CreateOperatorFamily,
  DropOperatorClass,
} from "../codecs/operator-class.ts";
import type {
  AlterOperatorOwner,
  AlterOperatorSet,
  CreateOperator,
  OperatorSignature,
} from "../codecs/operator.ts";
import type { AlterPolicyChange, CreatePolicy } from "../codecs/policy.ts";
import type {
  AlterPublicationObjects,
  AlterPublicationOwner,
  AlterPublicationParameters,
  CreatePublication,
} from "../codecs/publication.ts";
import type { CreateRule } from "../codecs/rule.ts";
import type {
  AlterStatisticsOwner,
  AlterStatisticsSetTarget,
  CreateStatistics,
} from "../codecs/statistics.ts";
import type { AlterSubscription, CreateSubscription } from "../codecs/subscription.ts";
import type {
  AlterTextSearchDictionary,
  AlterTextSearchMapping,
  AlterTextSearchOwner,
  CreateTextSearch,
  TextSearchKind,
} from "../codecs/text-search.ts";
import type { CreateTransform, DropTransform } from "../codecs/transform.ts";
import type { TypeName } from "../codecs/type-name.ts";
import type { TypeChangeAction } from "./type-change.ts";

/*
 * The physical migration plan of ADR 0004 Decision 1. It is not serialized and never leaves the
 * dialect, except through `encodeMigration`. Payloads are ASTs of the dialect's own codecs, so
 * names, types and expressions are written by the same encoders as `format`.
 */

/** `ALWAYS` or `BY DEFAULT`, the generation of an identity column. */
export type Generation = IdentityColumnConstraint["generation"];

export interface MigrationPlan {
  /** The statements of the transaction, already in execution order (Decision 2). */
  readonly operations: readonly MigrationOperation[];
  /** A kept index only gains or loses `CONCURRENTLY`: the plan is not empty without statements. */
  readonly optInChanged?: true;
  /**
   * The expand, fill and contract layout of a removal answered `migrate` (ADR 0047 Decision 2) or
   * of `DatabaseMigration.carry` (ADR 0050 Decision 1): the first operation of contract, and where
   * the old values are during the fill.
   */
  readonly phases?: {
    readonly contract: number;
    /** The tables and columns a down re-creates without values. */
    readonly recreated?: readonly string[];
    readonly subjects: readonly string[];
  };
  /**
   * When tables are created: the first operation after the table creations and before any of
   * their foreign keys, where a compacted baseline loads their rows (ADR 0033 Decision 2).
   */
  readonly rowsAt?: number;
  /** The statements after `COMMIT`, in execution order (ADR 0030 Decision 3). Absent when empty. */
  readonly steps?: readonly MigrationStep[];
  readonly warnings: readonly MigrationWarning[];
}

/**
 * A statement that runs after `COMMIT`, outside the transaction: a drop or a build with
 * `concurrently` (a `CreateIndex` has it in its definition), or the comment of a built index.
 */
export type MigrationStep = Extract<
  MigrationOperation,
  { readonly _tag: "CommentOn" | "CreateIndex" | "DropIndex" }
>;

/** Operations are ordered, with guard statements emitted before the operation they protect. */
export type MigrationOperation =
  | { readonly _tag: "LockTable"; readonly table: TableIdentity } // drop guards only
  | { readonly _tag: "CheckEmpty"; readonly column?: string; readonly table: TableIdentity }
  | { readonly _tag: "CreateSchema" | "DropSchema"; readonly name: string }
  /** `ALTER SCHEMA name OWNER TO role`; `role` may be `CURRENT_USER` (Decision 2.3). */
  | { readonly _tag: "OwnSchema"; readonly name: string; readonly role: string }
  /** `ALTER SCHEMA name RENAME TO target`: every object of the schema follows (Decision 6.2). */
  | { readonly _tag: "RenameSchema"; readonly name: string; readonly target: string }
  /** With an explicit `SCHEMA`, never `IF NOT EXISTS` or `CASCADE` (ADR 0026 Decision 5). */
  | { readonly _tag: "CreateExtension"; readonly definition: CreateExtension }
  | { readonly _tag: "UpdateExtension"; readonly name: string; readonly version: string }
  | { readonly _tag: "DropExtension"; readonly name: string } // never CASCADE
  /** `ALTER EXTENSION … SET SCHEMA`: its members and what its catalog provides follow (Decision 13.4). */
  | { readonly _tag: "SetExtensionSchema"; readonly name: string; readonly schema: string }
  /** `ALTER EXTENSION … ADD | DROP member`: membership alone never rebuilds the object (Decision 13.3). */
  | { readonly _tag: "AlterExtensionMember"; readonly statement: AlterExtensionMember }
  /**
   * Collations (ADR 0057 Decision 8.5): created first, dropped last; owner, name and schema changes
   * are `ALTER COLLATION`. Never `IF EXISTS`, `IF NOT EXISTS` or `CASCADE`.
   */
  | { readonly _tag: "CreateCollation"; readonly definition: CreateCollationStatement }
  | { readonly _tag: "DropCollation"; readonly collation: TableIdentity }
  | {
      readonly _tag: "AlterCollation";
      readonly statement: AlterCollationOwner | AlterCollationRename | AlterCollationSetSchema;
    }
  /**
   * Enum, composite, range, base and shell types (ADR 0028 Decision 4, ADR 0057 Decisions 5 and 6):
   * never `IF EXISTS` or `IF NOT EXISTS`, and `CASCADE` only on the attribute actions of a type that
   * typed tables use.
   */
  | { readonly _tag: "CreateType"; readonly definition: CreateType }
  | { readonly _tag: "DropType"; readonly type: TableIdentity }
  | { readonly _tag: "RenameType"; readonly target: string; readonly type: TableIdentity }
  | {
      readonly _tag: "RenameValue";
      readonly label: string;
      readonly target: string;
      readonly type: TableIdentity;
    }
  /** `ALTER TYPE … ADD VALUE`, with a `BEFORE` position or none. */
  | { readonly _tag: "AddValue"; readonly definition: AlterTypeAddValue }
  /** `ALTER TYPE … OWNER TO`, of a type whose owner is recorded. */
  | { readonly _tag: "OwnType"; readonly definition: AlterTypeOwner }
  /** The other `ALTER TYPE` forms: attributes, `RENAME ATTRIBUTE`, `SET SCHEMA` and `SET (…)`. */
  | {
      readonly _tag: "AlterType";
      readonly statement:
        | AlterTypeAttributes
        | AlterTypeRenameAttribute
        | AlterTypeSet
        | AlterTypeSetSchema;
    }
  /**
   * Domains (ADR 0057 Decision 7.4): created after the types they use and before the tables,
   * dropped after the tables. Never `IF EXISTS`, `IF NOT EXISTS` or `CASCADE`.
   */
  | { readonly _tag: "CreateDomain"; readonly definition: CreateDomain }
  | { readonly _tag: "DropDomain"; readonly domain: TableIdentity }
  | { readonly _tag: "AlterDomain"; readonly statement: AlterDomain }
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable } // no foreign keys, all constraints named
  /** `CREATE FOREIGN TABLE` (ADR 0073 Decision 9.1), after its server. */
  | { readonly _tag: "CreateForeignTable"; readonly definition: CreateForeignTable }
  /** `foreign`: `DROP FOREIGN TABLE`, which PostgreSQL requires for a foreign table. */
  | {
      readonly _tag: "DropTables";
      readonly foreign?: true;
      readonly tables: readonly TableIdentity[];
    }
  | { readonly _tag: "RenameTable"; readonly table: TableIdentity; readonly target: string }
  /** `ALTER TABLE … SET SCHEMA`, which moves the owned sequences along. */
  | { readonly _tag: "SetTableSchema"; readonly schema: string; readonly table: TableIdentity }
  | {
      readonly _tag: "AlterTable";
      readonly action: AlterTableAction;
      /** `ALTER FOREIGN TABLE` (ADR 0073 Decision 9.2). */
      readonly foreign?: true;
      readonly table: TableIdentity;
    }
  | { readonly _tag: "CreateIndex"; readonly definition: NamedCreateIndex }
  | { readonly _tag: "DropIndex"; readonly concurrently?: true; readonly index: TableIdentity }
  /** A change of index properties (ADR 0056 Decision 2.4), written by the codec of `ALTER INDEX`. */
  | {
      readonly _tag: "AlterIndex";
      readonly statement: AlterIndex | AlterIndexAttach | AlterIndexDependsOn;
    }
  /** `ALTER TRIGGER … DEPENDS ON EXTENSION`, after the `CREATE TRIGGER` it names. */
  | { readonly _tag: "AlterTrigger"; readonly statement: AlterTriggerDependsOn }
  /** `CREATE [CONSTRAINT] TRIGGER`, never `OR REPLACE` (ADR 0027 Decision 4). */
  | { readonly _tag: "CreateTrigger"; readonly definition: CreateTrigger }
  /** Never `IF EXISTS` or `CASCADE`. */
  | { readonly _tag: "DropTrigger"; readonly name: string; readonly table: TableIdentity }
  /** `CREATE [OR REPLACE] RULE`, after the triggers (ADR 0061 Decision 2.5). */
  | { readonly _tag: "CreateRule"; readonly definition: CreateRule }
  /** Never `IF EXISTS` or `CASCADE`; dropped with the triggers, before what the rule reads. */
  | { readonly _tag: "DropRule"; readonly name: string; readonly table: TableIdentity }
  /** `CREATE POLICY`, after the rules (ADR 0061 Decision 2.5). */
  | { readonly _tag: "CreatePolicy"; readonly definition: CreatePolicy }
  /** `ALTER POLICY` for what it changes in place, after the rules. */
  | { readonly _tag: "AlterPolicy"; readonly statement: AlterPolicyChange }
  /** Never `IF EXISTS` or `CASCADE`; dropped with the rules, before what the policy reads. */
  | { readonly _tag: "DropPolicy"; readonly name: string; readonly table: TableIdentity }
  /** `CREATE STATISTICS`, after the policies (ADR 0061 Decision 14.2). */
  | { readonly _tag: "CreateStatistics"; readonly definition: CreateStatistics }
  /** `ALTER STATISTICS` for its statistics target or its owner. */
  | {
      readonly _tag: "AlterStatistics";
      readonly statement: AlterStatisticsOwner | AlterStatisticsSetTarget;
    }
  /** Never `IF EXISTS` or `CASCADE`; dropped with the rules, before what the statistics read. */
  | { readonly _tag: "DropStatistics"; readonly name: string; readonly schema: string }
  /** `CREATE EVENT TRIGGER`, after the structure work (ADR 0061 Decision 10.3). */
  | { readonly _tag: "CreateEventTrigger"; readonly definition: CreateEventTrigger }
  /** `ALTER EVENT TRIGGER` for its state or its owner. */
  | {
      readonly _tag: "AlterEventTrigger";
      readonly statement: AlterEventTriggerOwner | AlterEventTriggerState;
    }
  /** Never `IF EXISTS` or `CASCADE`; the first statement of the migration. */
  | { readonly _tag: "DropEventTrigger"; readonly name: string }
  /** `CREATE ACCESS METHOD`, after its handler function and before the relations that use it (ADR 0073 Decision 2.5). */
  | { readonly _tag: "CreateAccessMethod"; readonly definition: CreateAccessMethod }
  /** Never `IF EXISTS` or `CASCADE`; once no relation uses the method. */
  | { readonly _tag: "DropAccessMethod"; readonly name: string }
  /** `CREATE [DEFAULT] CONVERSION`, after its function and schema (ADR 0073 Decision 2.5). */
  | { readonly _tag: "CreateConversion"; readonly definition: CreateConversion }
  /** `ALTER CONVERSION … OWNER TO`. */
  | { readonly _tag: "AlterConversion"; readonly statement: AlterConversionOwner }
  /** Never `IF EXISTS` or `CASCADE`; before its function and schema are dropped. */
  | { readonly _tag: "DropConversion"; readonly name: string; readonly schema: string }
  /** `CREATE TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION`, after what it names (ADR 0073 Decision 2.5). */
  | { readonly _tag: "CreateTextSearch"; readonly definition: CreateTextSearch }
  /** `ALTER TEXT SEARCH DICTIONARY (…)`, `… CONFIGURATION … MAPPING` or `… OWNER TO`, in place. */
  | {
      readonly _tag: "AlterTextSearch";
      readonly statement: AlterTextSearchDictionary | AlterTextSearchMapping | AlterTextSearchOwner;
    }
  /** Never `IF EXISTS` or `CASCADE`; after the stored expressions and objects that name it. */
  | {
      readonly _tag: "DropTextSearch";
      readonly kind: TextSearchKind;
      readonly name: string;
      readonly schema: string;
    }
  /** `CREATE FOREIGN DATA WRAPPER`, `CREATE SERVER` or `CREATE USER MAPPING`, after what it names (ADR 0073 Decision 2.5). */
  | {
      readonly _tag: "CreateForeignData";
      readonly definition: CreateForeignDataWrapper | CreateServer | CreateUserMapping;
    }
  /** `ALTER FOREIGN DATA WRAPPER`, `ALTER SERVER` or `ALTER USER MAPPING`, in place. */
  | {
      readonly _tag: "AlterForeignData";
      readonly statement:
        | AlterForeignDataWrapper
        | AlterForeignDataWrapperOwner
        | AlterServer
        | AlterServerOwner
        | AlterUserMapping;
    }
  /** Never `IF EXISTS` or `CASCADE`; a mapping before its server, a server before its wrapper. */
  | {
      readonly _tag: "DropForeignData";
      readonly kind: "foreignDataWrapper" | "server";
      readonly name: string;
    }
  | {
      readonly _tag: "DropForeignData";
      readonly kind: "userMapping";
      readonly role: string;
      readonly server: string;
    }
  /** `CREATE PUBLICATION`, after its tables and the columns it lists (ADR 0073 Decision 2.5). */
  | { readonly _tag: "CreatePublication"; readonly definition: CreatePublication }
  /** `ALTER PUBLICATION … ADD | DROP | SET`, `SET (…)` or `OWNER TO`, in place. */
  | {
      readonly _tag: "AlterPublication";
      readonly statement:
        | AlterPublicationObjects
        | AlterPublicationOwner
        | AlterPublicationParameters;
    }
  /** Never `IF EXISTS` or `CASCADE`; before the tables it names. */
  | { readonly _tag: "DropPublication"; readonly name: string }
  /** `CREATE SUBSCRIPTION … WITH (connect = false, …)`, last of the structure (ADR 0073 Decision 12.4). */
  | { readonly _tag: "CreateSubscription"; readonly definition: CreateSubscription }
  /** An `ALTER SUBSCRIPTION` form that runs in a transaction block. */
  | { readonly _tag: "AlterSubscription"; readonly statement: AlterSubscription }
  /** Never `IF EXISTS` or `CASCADE`; the driver refuses it (ADR 0073 Decision 12.5). */
  | { readonly _tag: "DropSubscription"; readonly name: string }
  /** `CREATE OPERATOR`, after the functions and types it names (ADR 0073 Decision 2.5). */
  | { readonly _tag: "CreateOperator"; readonly definition: CreateOperator }
  /** `ALTER OPERATOR … SET (…)` or `… OWNER TO`, as PostgreSQL changes an operator in place. */
  | { readonly _tag: "AlterOperator"; readonly statement: AlterOperatorOwner | AlterOperatorSet }
  /** Never `IF EXISTS` or `CASCADE`; after its dependents, before its functions and types. */
  | { readonly _tag: "DropOperator"; readonly operator: OperatorSignature }
  /** `CREATE OPERATOR FAMILY`, after the operators and access methods it names (ADR 0073 Decision 2.5). */
  | { readonly _tag: "CreateOperatorFamily"; readonly definition: CreateOperatorFamily }
  /** `CREATE OPERATOR CLASS`, after its operators, functions, types and access method. */
  | { readonly _tag: "CreateOperatorClass"; readonly definition: CreateOperatorClass }
  /** `ALTER OPERATOR FAMILY … ADD | DROP | OWNER TO` and `ALTER OPERATOR CLASS … OWNER TO`. */
  | { readonly _tag: "AlterOperatorClass"; readonly statement: AlterOperatorClass }
  /** Never `IF EXISTS` or `CASCADE`; after the objects that use it, before its operators and functions. */
  | { readonly _tag: "DropOperatorClass"; readonly statement: DropOperatorClass }
  /** `CREATE CAST`, after the function and types it names (ADR 0073 Decision 2.5). */
  | { readonly _tag: "CreateCast"; readonly definition: CreateCast }
  /** Never `IF EXISTS` or `CASCADE`; before its function and types. */
  | { readonly _tag: "DropCast"; readonly source: TypeName; readonly target: TypeName }
  /** `CREATE LANGUAGE`, or `CREATE OR REPLACE LANGUAGE` when `definition.orReplace` (ADR 0073 Decision 6.1). */
  | { readonly _tag: "CreateLanguage"; readonly definition: CreateLanguage }
  /** `ALTER LANGUAGE … OWNER TO`. */
  | { readonly _tag: "AlterLanguage"; readonly statement: AlterLanguageOwner }
  /** Never `IF EXISTS` or `CASCADE`; after the routines written in the language, before its functions. */
  | { readonly _tag: "DropLanguage"; readonly name: string }
  /** `CREATE TRANSFORM`, or `CREATE OR REPLACE TRANSFORM` when `definition.orReplace` (ADR 0073 Decision 6.4). */
  | { readonly _tag: "CreateTransform"; readonly definition: CreateTransform }
  /** Never `IF EXISTS` or `CASCADE`; after the routines that name it, before its functions. */
  | { readonly _tag: "DropTransform"; readonly statement: DropTransform }
  /** `CREATE VIEW`, or `CREATE OR REPLACE VIEW` when `definition.orReplace` (ADR 0061 Decision 3.2). */
  | { readonly _tag: "CreateView"; readonly definition: CreateView }
  /** `ALTER VIEW` for what PostgreSQL changes in place: options, column defaults (Decision 3.5). */
  | { readonly _tag: "AlterView"; readonly statement: AlterView }
  /** `ALTER MATERIALIZED VIEW`: properties, column properties and extension dependencies (Decision 5.1). */
  | {
      readonly _tag: "AlterMaterializedView";
      readonly statement: AlterMaterializedView | AlterMaterializedViewDependsOn;
    }
  | { readonly _tag: "DropView"; readonly materialized?: true; readonly view: TableIdentity }
  | { readonly _tag: "CreateSequence"; readonly definition: CreateSequence } // no OWNED BY
  | { readonly _tag: "DropSequences"; readonly sequences: readonly TableIdentity[] } // RESTRICT
  | {
      readonly _tag: "AlterSequence";
      readonly action: AlterSequenceAction;
      readonly sequence: TableIdentity;
    }
  /** The identity position copy of a tail re-creation (ADR 0047 Decision 6 (j)). */
  | {
      readonly _tag: "CopySequencePosition";
      readonly source: TableIdentity;
      readonly target: TableIdentity;
    }
  /** `CREATE FUNCTION`, or `CREATE OR REPLACE FUNCTION` when `orReplace` (ADR 0023 Decision 6). */
  | { readonly _tag: "CreateFunction"; readonly definition: CreateAggregate | CreateFunction }
  /** `ALTER FUNCTION | PROCEDURE name(types) action …`: changes PostgreSQL makes in place. */
  | {
      readonly _tag: "AlterFunction";
      readonly options: readonly AlterFunctionOption[];
      readonly signature: FunctionSignature;
    }
  /** `ALTER FUNCTION | PROCEDURE name(types) OWNER TO role`: a role or `CURRENT_USER`. */
  | {
      readonly _tag: "AlterFunctionOwner";
      readonly role: string;
      readonly signature: FunctionSignature;
    }
  /** One `DROP FUNCTION | PROCEDURE … RESTRICT`, or `DROP ROUTINE` for both kinds, dependents first. */
  | { readonly _tag: "DropFunctions"; readonly functions: readonly FunctionSignature[] }
  /** `COMMENT ON target IS 'text'`, or `IS NULL` without a text (ADR 0029 Decision 3). */
  | { readonly _tag: "CommentOn"; readonly target: CommentTarget; readonly text?: string }
  /** `ALTER DEFAULT PRIVILEGES`, before the creations it affects (ADR 0074 Decision 6.4). */
  | AlterDefaultPrivileges
  /** `GRANT` and `REVOKE` on one object for one grantee (ADR 0074 Decision 5.6). */
  | GrantPrivileges
  | RevokePrivileges
  /** `SECURITY LABEL [FOR 'provider'] ON target IS 'label'`, or `IS NULL` without a label (Decision 13). */
  | {
      readonly _tag: "SecurityLabelOn";
      readonly label?: string;
      readonly provider?: string;
      readonly target: CommentTarget;
    };

/** A routine by its qualified name and argument types, as `DROP FUNCTION` names it. */
export interface FunctionSignature {
  /** The signature of an aggregate, which `DROP` and `ALTER AGGREGATE` name it by; `types` is empty. */
  readonly aggregate?: AggregateSignature;
  readonly identity: TableIdentity;
  /** `true` for a procedure. */
  readonly procedure?: true;
  readonly types: readonly TypeName[];
}

/** One `ALTER SEQUENCE` action (ADR 0022 Decision 5). It never restarts the sequence. */
export type AlterSequenceAction =
  | {
      /** The changed parameters, in `AS`, `INCREMENT`, bounds, `START`, `CACHE`, `CYCLE` order. */
      readonly _tag: "SetOptions";
      readonly options: readonly SequenceOption[];
      readonly type?: string;
    }
  | {
      readonly _tag: "OwnedBy";
      /** `undefined` for `OWNED BY NONE`. */
      readonly owner?: { readonly column: string; readonly table: TableIdentity };
    }
  | { readonly _tag: "Rename"; readonly target: string }
  /** `SET LOGGED | UNLOGGED` (ADR 0056 Decision 2.9): not an option of `SetOptions`. */
  | { readonly _tag: "SetPersistence"; readonly unlogged: boolean }
  /** `OWNER TO role`; `role` may be `CURRENT_USER` (Decision 2.5). */
  | { readonly _tag: "OwnerTo"; readonly role: string };

/** One `ALTER TABLE` action: one statement per action keeps errors attributable. */
export type AlterTableAction =
  | { readonly _tag: "AddColumn"; readonly column: ColumnDefinition } // no REFERENCES
  | {
      readonly _tag: "DropColumn" | "DropDefault" | "SetNotNull" | "DropNotNull";
      readonly column: string;
    }
  | { readonly _tag: "DropIdentity" | "DropExpression"; readonly column: string }
  | { readonly _tag: "RenameColumn"; readonly column: string; readonly target: string }
  | {
      readonly _tag: "AlterColumnType";
      readonly collation?: string;
      readonly collationSchema?: string;
      readonly column: string;
      readonly type: TypeName;
      readonly typeChange?: TypeChangeAction;
      /** The conversion of the old values, when PostgreSQL has no cast without `USING`. */
      readonly using?: Expression;
    }
  | {
      readonly _tag: "SetDefault" | "SetExpression";
      readonly column: string;
      readonly expression: Expression;
    }
  | {
      readonly _tag: "AddIdentity";
      readonly column: string;
      readonly generation: Generation;
      readonly options: readonly IdentityOption[];
    }
  | {
      readonly _tag: "SetIdentity";
      readonly column: string;
      readonly generation?: Generation;
      readonly options: readonly SequenceOption[];
    }
  | { readonly _tag: "AddConstraint"; readonly constraint: TableConstraint } // always named
  | { readonly _tag: "DropConstraint"; readonly name: string }
  | { readonly _tag: "RenameConstraint"; readonly name: string; readonly target: string }
  /** A table or column property (ADR 0056 Decision 2.4), written by the codec of `ALTER TABLE`. */
  | AlterTableColumnPropertyAction
  | AlterTablePropertyAction
  /** Table and column `OPTIONS` of a foreign table (ADR 0073 Decision 9.2). */
  | AlterTableSetOptions
  | AlterTableColumnFdwOptions
  | AlterTableConstraintPropertyAction
  /** `INHERIT` and `NO INHERIT` of a table (ADR 0056 Decision 6.7), written by the codec of `ALTER TABLE`. */
  | AlterTableInherit
  | AlterTableNoInherit
  /** `OF type` and `NOT OF` of a typed table (ADR 0057 Decision 5.8), written by the codec of `ALTER TABLE`. */
  | AlterTableOf
  | AlterTableNotOf
  /** `ATTACH PARTITION` and `DETACH PARTITION` (ADR 0056 Decision 6.2), written by the codec of `ALTER TABLE`. */
  | AlterTableAttachPartition
  | AlterTableDetachPartition
  /** `ENABLE | DISABLE TRIGGER` (ADR 0056 Decision 8.4), written by the codec of `ALTER TABLE`. */
  | AlterTableSetTriggerState
  /** `ENABLE | DISABLE RULE` (ADR 0061 Decision 2.5), written by the codec of `ALTER TABLE`. */
  | AlterTableSetRule;

/** The in-place changes of a constraint (ADR 0056 Decision 2.4), written by the codec of `ALTER TABLE`. */
export type AlterTableConstraintPropertyAction =
  | AlterTableAlterConstraint
  | AlterTableConstraintInheritance
  | AlterTableValidateConstraint;

/** The `ALTER COLUMN` actions of the column properties: storage, compression, statistics, options. */
export type AlterTableColumnPropertyAction =
  | AlterTableColumnOptions
  | AlterTableSetCompression
  | AlterTableSetStatistics
  | AlterTableSetStorage;

/** The diagnostic codes of ADR 0004 Decision 1. */
export type MigrationDiagnosticCode =
  | "DerivedNameCollision"
  | "GeneratedDependency"
  | "ImplicitSequenceNameCollision"
  | "NewEnumValueUsed"
  | "PredefinedNamespace"
  | "ReservedName"
  | "RetainedForeignKey"
  | "SequenceOwnerNotTable"
  | "SequenceOwnerSchema"
  | "TemporaryNameCollision"
  | "TemporaryNameTooLong"
  | "UnreproducibleTriggerState"
  | "UnresolvedReference"
  | "UnresolvedTypeChange"
  | "UnsatisfiableOrder"
  | "UnsupportedCollationChange"
  | "UnsupportedColumnOrder"
  | "UnsupportedColumnPosition"
  | "UnsupportedEnumValueOrder"
  | "UnsupportedEnumValueRemoval"
  | "UnsupportedExtensionChange"
  | "UnsupportedFunction"
  | "UnsupportedGeneratedChange"
  | "UnsupportedNamespace"
  | "UnsupportedNamespaceChange"
  | "UnsupportedTableOption"
  | "UnsupportedTrigger"
  | "UnsupportedTypeChange"
  | "ViewCycle"
  | "ViewReferencesMissingRelation";

/** A reason lowering or canonicalization refuses a model, naming the object and the remedy. */
export interface MigrationDiagnostic {
  readonly code: MigrationDiagnosticCode;
  readonly column?: string;
  readonly message: string;
  readonly table: TableIdentity;
}

export class MigrationPlanError extends Data.TaggedError("MigrationPlanError")<{
  readonly diagnostics: readonly MigrationDiagnostic[];
}> {
  override get message(): string {
    return this.diagnostics.map((item) => `${tableKey(item.table)}: ${item.message}`).join("\n");
  }
}

/** A risk of a valid plan, rendered as a `-- WARNING:` line before the script. */
export interface MigrationWarning {
  readonly code:
    | "ColumnDataLoss"
    | "ColumnNumberLimit"
    | "ConcurrentIndexFallback"
    | "FunctionDependentsRebuilt"
    | "FunctionRecreated"
    | "MaterializedViewComputed"
    | "RowsMayFail"
    | "SequenceDataLoss"
    | "SequenceRestarted"
    | "SequenceStartChanged"
    | "SubscriptionNotConnected"
    | "TableDataLoss"
    | "TypeConversion"
    | "UniquenessNotEnforced";
  readonly column?: string;
  readonly message: string;
  readonly table: TableIdentity;
}
