import { Effect, Option } from "effect";

import { attempt, EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, Read, SourceNode } from "@uncutsql/codec";

import { word } from "../lexer/identifier.ts";
import { trivia } from "../lexer/trivia.ts";
import type { CreateAccessMethod, DropAccessMethod } from "./access-method.ts";
import type { AlterFunctionStatement } from "./alter-function.ts";
import type { AlterIndexStatement } from "./alter-index.ts";
import type { AlterMaterializedViewStatement } from "./alter-materialized-view.ts";
import type { AlterSchema } from "./alter-schema.ts";
import type { AlterSequence } from "./alter-sequence.ts";
import type { AlterSystem } from "./alter-system.ts";
import { startsMoveAll } from "./alter-table.ts";
import type { AlterTable, AlterTableMoveAll } from "./alter-table.ts";
import type { AlterTrigger } from "./alter-trigger.ts";
import type { AlterView } from "./alter-view.ts";
import type { CreateCast, DropCast } from "./cast.ts";
import type { CommentOn } from "./comment.ts";
import type { AlterConversion, CreateConversion, DropConversion } from "./conversion.ts";
import type { CopyStatement } from "./copy.ts";
import type { CreateAggregate } from "./create-aggregate.ts";
import type {
  AlterCollation,
  CreateCollationStatement,
  DropCollation,
} from "./create-collation.ts";
import type { AlterDomain, CreateDomain, DropDomain } from "./create-domain.ts";
import type { AlterExtension, CreateExtension } from "./create-extension.ts";
import type { CreateForeignTable, DropForeignTable } from "./create-foreign-table.ts";
import type { CreateFunction } from "./create-function.ts";
import type { CreateIndex } from "./create-index.ts";
import type { CreateSchema } from "./create-schema.ts";
import type { CreateSequence } from "./create-sequence.ts";
import type { CreateTable, CreateTableAs, CreateTemporaryTable } from "./create-table/types.ts";
import type { CreateTrigger } from "./create-trigger.ts";
import type { AlterType, CreateType } from "./create-type.ts";
import { createViewModifiers } from "./create-view.ts";
import type { CreateView } from "./create-view.ts";
import type { CloseStatement, DeclareCursor, Fetch } from "./cursor.ts";
import type { Delete, Truncate, Update } from "./data-statements.ts";
import type { AlterDatabaseStatement, CreateDatabase, DropDatabase } from "./database.ts";
import type {
  DeclareExternalDatabase,
  DeclareExternalExtension,
  DeclareExternalForeignDataWrapper,
  DeclareExternalFunction,
  DeclareExternalPublication,
  DeclareExternalRole,
  DeclareExternalServer,
  DeclareExternalTable,
  DeclareExternalTablespace,
  DeclareExternalType,
} from "./declare-external.ts";
import type { AlterDefaultPrivileges } from "./default-privileges.ts";
import type {
  DropExtension,
  DropFunction,
  DropIndex,
  DropSchema,
  DropSequence,
  DropTrigger,
  DropType,
  DropView,
} from "./drop-objects.ts";
import type { DropTable } from "./drop-table.ts";
import type { AlterEventTrigger, CreateEventTrigger, DropEventTrigger } from "./event-trigger.ts";
import type { Explain } from "./explain.ts";
import type {
  AlterForeignDataWrapperStatement,
  AlterServerStatement,
  AlterUserMapping,
  CreateForeignDataWrapper,
  CreateServer,
  CreateUserMapping,
  DropForeignDataWrapper,
  DropServer,
  DropUserMapping,
} from "./foreign-data.ts";
import type { GrantPrivileges, GrantRole, RevokePrivileges, RevokeRole } from "./grant.ts";
import type { ImportForeignSchema } from "./import-foreign-schema.ts";
import type { AlterLanguage, CreateLanguage, DropLanguage } from "./language.ts";
import type { AlterLargeObject } from "./large-object.ts";
import type { Analyze, Checkpoint, Cluster, Reindex, Vacuum } from "./maintenance.ts";
import type { Merge } from "./merge.ts";
import type {
  AlterOperatorClass,
  CreateOperatorClass,
  CreateOperatorFamily,
  DropOperatorClass,
} from "./operator-class.ts";
import type { AlterOperator, CreateOperator, DropOperator } from "./operator.ts";
import type { DropOwned, ReassignOwned } from "./owned.ts";
import type { AlterPolicy, CreatePolicy, DropPolicy } from "./policy.ts";
import type { DeallocateStatement, Execute } from "./prepared.ts";
import type { AlterPublication, CreatePublication, DropPublication } from "./publication.ts";
import type { WithClause } from "./query/types.ts";
import type { RefreshMaterializedView } from "./refresh-materialized-view.ts";
import type { AlterRoleStatement, CreateRole, DropRole } from "./role.ts";
import type { Call, Do } from "./routine-calls.ts";
import type { AlterRuleRename, CreateRule, DropRule } from "./rule.ts";
import type { SecurityLabel } from "./security-label.ts";
import type { Discard, Listen, Load, Notify, Unlisten } from "./session-commands.ts";
import type {
  Insert,
  LockTable,
  Preparable,
  Prepare,
  QueryStatement,
  SequencePositionCopy,
} from "./session-data.ts";
import type {
  ResetSettingStatement,
  SetSettingStatement,
  ShowSettingStatement,
} from "./session-setting.ts";
import type { AlterStatistics, CreateStatistics, DropStatistics } from "./statistics.ts";
import type { AlterSubscription, CreateSubscription, DropSubscription } from "./subscription.ts";
import type { AlterTablespaceStatement, CreateTablespace, DropTablespace } from "./tablespace.ts";
import type { AlterTextSearch, CreateTextSearch, DropTextSearch } from "./text-search.ts";
import type {
  Begin,
  CommitStatement,
  PrepareTransaction,
  Release,
  RollbackStatement,
  Savepoint,
  SetTransactionStatement,
} from "./transaction.ts";
import type { CreateTransform, DropTransform } from "./transform.ts";
import { UnsupportedStatementError } from "./unsupported-statement.ts";

/** A schema statement. */
export type Statement =
  | CreateAccessMethod
  | DropAccessMethod
  | AlterConversion
  | CreateConversion
  | DropConversion
  | AlterOperator
  | AlterOperatorClass
  | CreateOperator
  | CreateOperatorClass
  | CreateOperatorFamily
  | DropOperator
  | DropOperatorClass
  | CreateCast
  | DropCast
  | AlterCollation
  | AlterDomain
  | AlterExtension
  | AlterFunctionStatement
  | AlterIndexStatement
  | AlterForeignDataWrapperStatement
  | AlterLanguage
  | AlterServerStatement
  | AlterUserMapping
  | AlterRoleStatement
  | AlterLargeObject
  | ReassignOwned
  | DropOwned
  | SetSettingStatement
  | ResetSettingStatement
  | ShowSettingStatement
  | Execute
  | DeallocateStatement
  | DeclareCursor
  | Fetch
  | Call
  | CloseStatement
  | Do
  | Explain
  | Vacuum
  | Analyze
  | Cluster
  | Reindex
  | Checkpoint
  | Discard
  | Load
  | Listen
  | Unlisten
  | Notify
  | CopyStatement
  | GrantRole
  | GrantPrivileges
  | RevokePrivileges
  | CreateDatabase
  | AlterDatabaseStatement
  | DropDatabase
  | CreateTablespace
  | AlterTablespaceStatement
  | DropTablespace
  | AlterSystem
  | RevokeRole
  | AlterDefaultPrivileges
  | AlterMaterializedViewStatement
  | AlterSchema
  | AlterSequence
  | AlterTable
  | AlterTableMoveAll
  | AlterEventTrigger
  | AlterPolicy
  | AlterPublication
  | AlterSubscription
  | AlterStatistics
  | AlterRuleRename
  | AlterTextSearch
  | AlterTrigger
  | AlterType
  | AlterView
  | Begin
  | CommentOn
  | CommitStatement
  | CreateTextSearch
  | CreateTransform
  | CreateType
  | CreateCollationStatement
  | CreateDomain
  | DropCollation
  | DropDomain
  | CreateExtension
  | CreateAggregate
  | CreateFunction
  | CreateIndex
  | CreateForeignDataWrapper
  | CreateForeignTable
  | CreateLanguage
  | CreateServer
  | CreateUserMapping
  | CreateRole
  | CreateSchema
  | CreateSequence
  | CreateTable
  | CreateTableAs
  | CreateTemporaryTable
  | CreateEventTrigger
  | CreatePolicy
  | CreatePublication
  | CreateSubscription
  | CreateStatistics
  | CreateRule
  | CreateTrigger
  | CreateView
  | DeclareExternalExtension
  | DeclareExternalForeignDataWrapper
  | DeclareExternalFunction
  | DeclareExternalDatabase
  | DeclareExternalPublication
  | DeclareExternalRole
  | DeclareExternalTablespace
  | DeclareExternalServer
  | DeclareExternalTable
  | DeclareExternalType
  | DropEventTrigger
  | DropExtension
  | DropFunction
  | DropIndex
  | DropForeignDataWrapper
  | DropForeignTable
  | ImportForeignSchema
  | DropLanguage
  | DropServer
  | DropUserMapping
  | DropPolicy
  | DropPublication
  | DropSubscription
  | DropStatistics
  | DropRule
  | DropSchema
  | DropSequence
  | DropRole
  | DropTable
  | DropTextSearch
  | DropTransform
  | DropTrigger
  | DropType
  | DropView
  | Delete
  | Insert
  | LockTable
  | Merge
  | Prepare
  | PrepareTransaction
  | Release
  | RollbackStatement
  | Savepoint
  | SetTransactionStatement
  | QueryStatement
  | RefreshMaterializedView
  | SecurityLabel
  | SequencePositionCopy
  | Truncate
  | Update;

/** A statement kind: the codec of the statements read after its leading words. */
export interface StatementMember<A extends { readonly _tag: string }> {
  /** Reads from the leading word and writes the whole statement, without terminator. */
  readonly codec: Codec<A>;
  /** Words accepted between `CREATE` and the key, for dispatch only; the codec judges them. */
  readonly modifiers: readonly string[];
  /** One entry per tag the codec writes: the encoder's dispatch table. */
  readonly tags: { readonly [Tag in A["_tag"]]: true };
}

/** `USER` is also a role: one codec reads and writes both, told apart by the word after it. */
type CreateRoleOrUserMapping = CreateRole | CreateUserMapping;
type AlterRoleOrUserMapping = AlterRoleStatement | AlterUserMapping;
type DropRoleOrUserMapping = DropRole | DropUserMapping;

/** The PostgreSQL statement kinds, under the key word that follows `CREATE`. */
export interface PostgresqlStatementMembers {
  /** Under `ACCESS`, the key of the statements read after `CREATE ACCESS METHOD`. */
  readonly ACCESS: StatementMember<CreateAccessMethod>;
  readonly AGGREGATE: StatementMember<CreateAggregate>;
  /** Under `ALTER_AGGREGATE`, the key of the statements read after `ALTER AGGREGATE`. */
  readonly ALTER_AGGREGATE: StatementMember<AlterFunctionStatement>;
  /** Under `ALTER_COLLATION`, the key of the statements read after `ALTER COLLATION`. */
  readonly ALTER_COLLATION: StatementMember<AlterCollation>;
  /** Under `ALTER_CONVERSION`, the key of the statements read after `ALTER CONVERSION`. */
  readonly ALTER_CONVERSION: StatementMember<AlterConversion>;
  /** Under `DROP_EXTENSION`, the key of the statements read after `DROP EXTENSION`. */
  readonly ALTER_DATABASE: StatementMember<AlterDatabaseStatement>;
  /** Under `ALTER_DOMAIN`, the key of the statements read after `ALTER DOMAIN`. */
  /** Under `ALTER_DEFAULT`, the key of the statements read after `ALTER DEFAULT`. */
  readonly ALTER_DEFAULT: StatementMember<AlterDefaultPrivileges>;
  readonly ALTER_DOMAIN: StatementMember<AlterDomain>;
  /** Under `ALTER_EVENT`, the key of the statements read after `ALTER EVENT`. */
  readonly ALTER_EVENT: StatementMember<AlterEventTrigger>;
  /** Under `ALTER_EXTENSION`, the key of the statements read after `ALTER EXTENSION`. */
  readonly ALTER_EXTENSION: StatementMember<AlterExtension>;
  /** Under `ALTER_FOREIGN`, the key of the statements read after `ALTER FOREIGN`. */
  readonly ALTER_FOREIGN: StatementMember<AlterForeignDataWrapperStatement>;
  /** Under `ALTER_FUNCTION`, the key of the statements read after `ALTER FUNCTION`. */
  readonly ALTER_FUNCTION: StatementMember<AlterFunctionStatement>;
  /** Under `ALTER_GROUP`, the key of the statements read after `ALTER GROUP`. */
  readonly ALTER_GROUP: StatementMember<AlterRoleOrUserMapping>;
  /** Under `ALTER_INDEX`, the key of the statements read after `ALTER INDEX`. */
  readonly ALTER_INDEX: StatementMember<AlterIndexStatement>;
  /** Under `ALTER_LANGUAGE`, the key of the statements read after `ALTER LANGUAGE`. */
  readonly ALTER_LANGUAGE: StatementMember<AlterLanguage>;
  /** Under `ALTER_LARGE`, the key of the statements read after `ALTER LARGE OBJECT`. */
  readonly ALTER_LARGE: StatementMember<AlterLargeObject>;
  /** Under `ALTER_MATERIALIZED`, the key of the statements read after `ALTER MATERIALIZED VIEW`. */
  readonly ALTER_MATERIALIZED: StatementMember<AlterMaterializedViewStatement>;
  /** Under `ALTER_OPERATOR`, the key of the statements read after `ALTER OPERATOR`. */
  readonly ALTER_OPERATOR: StatementMember<AlterOperator | AlterOperatorClass>;
  /** Under `ALTER_POLICY`, the key of the statements read after `ALTER POLICY`. */
  readonly ALTER_POLICY: StatementMember<AlterPolicy>;
  /** Under `ALTER_PROCEDURAL`, the key of the statements read after `ALTER PROCEDURAL`. */
  readonly ALTER_PROCEDURAL: StatementMember<AlterLanguage>;
  /** Under `ALTER_PROCEDURE`, the key of the statements read after `ALTER PROCEDURE`. */
  readonly ALTER_PROCEDURE: StatementMember<AlterFunctionStatement>;
  /** Under `ALTER_PUBLICATION`, the key of the statements read after `ALTER PUBLICATION`. */
  readonly ALTER_PUBLICATION: StatementMember<AlterPublication>;
  /** Under `ALTER_ROLE`, the key of the statements read after `ALTER ROLE`. */
  readonly ALTER_ROLE: StatementMember<AlterRoleOrUserMapping>;
  /** Under `ALTER_ROUTINE`, the key of the statements read after `ALTER ROUTINE`. */
  readonly ALTER_ROUTINE: StatementMember<AlterFunctionStatement>;
  /** Under `ALTER_RULE`, the key of the statements read after `ALTER RULE`. */
  readonly ALTER_RULE: StatementMember<AlterRuleRename>;
  /** Under `ALTER_SCHEMA`, the key of the statements read after `ALTER SCHEMA`. */
  readonly ALTER_SCHEMA: StatementMember<AlterSchema>;
  /** Under `ALTER_SEQUENCE`, the key of the statements read after `ALTER SEQUENCE`. */
  readonly ALTER_SEQUENCE: StatementMember<AlterSequence>;
  /** Under `ALTER_SERVER`, the key of the statements read after `ALTER SERVER`. */
  readonly ALTER_SERVER: StatementMember<AlterServerStatement>;
  /** Under `ALTER_STATISTICS`, the key of the statements read after `ALTER STATISTICS`. */
  readonly ALTER_STATISTICS: StatementMember<AlterStatistics>;
  /** Under `ALTER_SUBSCRIPTION`, the key of the statements read after `ALTER SUBSCRIPTION`. */
  readonly ALTER_SUBSCRIPTION: StatementMember<AlterSubscription>;
  readonly ALTER_SYSTEM: StatementMember<AlterSystem>;
  /** Under `ALTER_TABLE`, the key of the statements read after `ALTER TABLE`. */
  readonly ALTER_TABLE: StatementMember<AlterTable | AlterTableMoveAll>;
  readonly ALTER_TABLESPACE: StatementMember<AlterTablespaceStatement>;
  /** Under `ALTER_TEXT`, the key of the statements read after `ALTER TEXT`. */
  readonly ALTER_TEXT: StatementMember<AlterTextSearch>;
  /** Under `ALTER_TRIGGER`, the key of the statements read after `ALTER TRIGGER`. */
  readonly ALTER_TRIGGER: StatementMember<AlterTrigger>;
  /** Under `ALTER_TYPE`, the key of the statements read after `ALTER TYPE`. */
  readonly ALTER_TYPE: StatementMember<AlterType>;
  /** Under `ALTER_USER`, the key of the statements read after `ALTER USER`. */
  /** Also reads `ALTER ROLE | USER` and `ALTER GROUP`, which share its writer. */
  readonly ALTER_USER: StatementMember<AlterRoleOrUserMapping>;
  /** Under `ALTER_VIEW`, the key of the statements read after `ALTER VIEW`. */
  readonly ALTER_VIEW: StatementMember<AlterView>;
  /** Under `CAST`, the key of the statements read after `CREATE CAST`. */
  readonly CAST: StatementMember<CreateCast>;
  /** Under `COLLATION`, the key of the statements read after `CREATE COLLATION`. */
  readonly COLLATION: StatementMember<CreateCollationStatement>;
  /** Under `COMMENT_ON`, the key of the statements that start with `COMMENT`. */
  readonly COMMENT_ON: StatementMember<CommentOn>;
  /** Under `CONVERSION`, the key of the statements read after `CREATE [DEFAULT] CONVERSION`. */
  readonly CONVERSION: StatementMember<CreateConversion>;
  readonly DATABASE: StatementMember<CreateDatabase>;
  /** `DECLARE … CURSOR`: every `DECLARE` but `DECLARE EXTERNAL`; `CURSOR` is no external kind. */
  readonly DECLARE_CURSOR: StatementMember<DeclareCursor>;
  /** Under `DECLARE_DATABASE`, the key of the statements read after `DECLARE EXTERNAL DATABASE`. */
  readonly DECLARE_DATABASE: StatementMember<DeclareExternalDatabase>;
  /** Under `DECLARE_EXTENSION`, the key of the statements read after `DECLARE EXTERNAL EXTENSION`. */
  readonly DECLARE_EXTENSION: StatementMember<DeclareExternalExtension>;
  /** Under `DECLARE_FOREIGN`, the key of the statements read after `DECLARE EXTERNAL FOREIGN DATA WRAPPER`. */
  readonly DECLARE_FOREIGN: StatementMember<DeclareExternalForeignDataWrapper>;
  /** Under `DECLARE_FUNCTION`, the key of the statements read after `DECLARE EXTERNAL FUNCTION`. */
  readonly DECLARE_FUNCTION: StatementMember<DeclareExternalFunction>;
  /** Under `DECLARE_PUBLICATION`, the key of the statements read after `DECLARE EXTERNAL PUBLICATION`. */
  readonly DECLARE_PUBLICATION: StatementMember<DeclareExternalPublication>;
  /** Under `DECLARE_ROLE`, the key of the statements read after `DECLARE EXTERNAL ROLE`. */
  readonly DECLARE_ROLE: StatementMember<DeclareExternalRole>;
  /** Under `DECLARE_SERVER`, the key of the statements read after `DECLARE EXTERNAL SERVER`. */
  readonly DECLARE_SERVER: StatementMember<DeclareExternalServer>;
  /** Under `DECLARE_TABLE`, the key of the statements read after `DECLARE EXTERNAL TABLE`. */
  readonly DECLARE_TABLE: StatementMember<DeclareExternalTable>;
  /** Under `DECLARE_TABLESPACE`, the key of the statements read after `DECLARE EXTERNAL TABLESPACE`. */
  readonly DECLARE_TABLESPACE: StatementMember<DeclareExternalTablespace>;
  /** Under `DECLARE_TYPE`, the key of the statements read after `DECLARE EXTERNAL TYPE`. */
  readonly DECLARE_TYPE: StatementMember<DeclareExternalType>;
  /** Under `DOMAIN`, the key of the statements read after `CREATE DOMAIN`. */
  readonly DOMAIN: StatementMember<CreateDomain>;
  /** Under `DROP_ACCESS`, the key of the statements read after `DROP ACCESS METHOD`. */
  readonly DROP_ACCESS: StatementMember<DropAccessMethod>;
  /** Under `DROP_AGGREGATE`, the key of the statements read after `DROP AGGREGATE`. */
  readonly DROP_AGGREGATE: StatementMember<DropFunction>;
  /** Under `DROP_CAST`, the key of the statements read after `DROP CAST`. */
  readonly DROP_CAST: StatementMember<DropCast>;
  /** Under `DROP_COLLATION`, the key of the statements read after `DROP COLLATION`. */
  readonly DROP_COLLATION: StatementMember<DropCollation>;
  /** Under `DROP_CONVERSION`, the key of the statements read after `DROP CONVERSION`. */
  readonly DROP_CONVERSION: StatementMember<DropConversion>;
  readonly DROP_DATABASE: StatementMember<DropDatabase>;
  /** Under `DROP_DOMAIN`, the key of the statements read after `DROP DOMAIN`. */
  readonly DROP_DOMAIN: StatementMember<DropDomain>;
  /** Under `DROP_EVENT`, the key of the statements read after `DROP EVENT`. */
  readonly DROP_EVENT: StatementMember<DropEventTrigger>;
  /** Under `DROP_EXTENSION`, the key of the statements read after `DROP EXTENSION`. */
  readonly DROP_EXTENSION: StatementMember<DropExtension>;
  /** Under `DROP_FOREIGN`, the key of the statements read after `DROP FOREIGN`. */
  readonly DROP_FOREIGN: StatementMember<DropForeignDataWrapper | DropForeignTable>;
  /** Under `DROP_FUNCTION`, the key of the statements read after `DROP FUNCTION`. */
  readonly DROP_FUNCTION: StatementMember<DropFunction>;
  readonly DROP_GROUP: StatementMember<DropRoleOrUserMapping>;
  /** Under `DROP_INDEX`, the key of the statements read after `DROP INDEX`. */
  readonly DROP_INDEX: StatementMember<DropIndex>;
  /** Under `DROP_LANGUAGE`, the key of the statements read after `DROP [PROCEDURAL] LANGUAGE`. */
  readonly DROP_LANGUAGE: StatementMember<DropLanguage>;
  /** Under `DROP_OPERATOR`, the key of the statements read after `DROP OPERATOR`. */
  readonly DROP_OPERATOR: StatementMember<DropOperator | DropOperatorClass>;
  /** Under `DROP_OWNED`, the key of the statements read after `DROP OWNED`. */
  readonly DROP_OWNED: StatementMember<DropOwned>;
  /** Under `DROP_POLICY`, the key of the statements read after `DROP POLICY`. */
  readonly DROP_POLICY: StatementMember<DropPolicy>;
  /** Under `DROP_PROCEDURE`, the key of the statements read after `DROP PROCEDURE`. */
  readonly DROP_PROCEDURE: StatementMember<DropFunction>;
  /** Under `DROP_PUBLICATION`, the key of the statements read after `DROP PUBLICATION`. */
  readonly DROP_PUBLICATION: StatementMember<DropPublication>;
  readonly DROP_ROLE: StatementMember<DropRoleOrUserMapping>;
  /** Under `DROP_ROUTINE`, the key of the statements read after `DROP ROUTINE`. */
  readonly DROP_ROUTINE: StatementMember<DropFunction>;
  /** Under `DROP_RULE`, the key of the statements read after `DROP RULE`. */
  readonly DROP_RULE: StatementMember<DropRule>;
  /** Under `DROP_SCHEMA`, the key of the statements read after `DROP SCHEMA`. */
  readonly DROP_SCHEMA: StatementMember<DropSchema>;
  /** Under `DROP_SEQUENCE`, the key of the statements read after `DROP SEQUENCE`. */
  readonly DROP_SEQUENCE: StatementMember<DropSequence>;
  /** Under `DROP_SERVER`, the key of the statements read after `DROP SERVER`. */
  readonly DROP_SERVER: StatementMember<DropServer>;
  /** Under `DROP_STATISTICS`, the key of the statements read after `DROP STATISTICS`. */
  readonly DROP_STATISTICS: StatementMember<DropStatistics>;
  /** Under `DROP_SUBSCRIPTION`, the key of the statements read after `DROP SUBSCRIPTION`. */
  readonly DROP_SUBSCRIPTION: StatementMember<DropSubscription>;
  /** Under `DROP_TABLE`, the key of the statements read after `DROP TABLE`. */
  readonly DROP_TABLE: StatementMember<DropTable>;
  readonly DROP_TABLESPACE: StatementMember<DropTablespace>;
  /** Under `DROP_TEXT`, the key of the statements read after `DROP TEXT`. */
  readonly DROP_TEXT: StatementMember<DropTextSearch>;
  /** Under `DROP_TRANSFORM`, the key of the statements read after `DROP TRANSFORM`. */
  readonly DROP_TRANSFORM: StatementMember<DropTransform>;
  /** Under `DROP_TRIGGER`, the key of the statements read after `DROP TRIGGER`. */
  readonly DROP_TRIGGER: StatementMember<DropTrigger>;
  readonly DROP_TYPE: StatementMember<DropType>;
  /** Under `DROP_USER`, the key of the statements read after `DROP USER`. */
  /** Also reads `DROP ROLE | USER | GROUP`, which share its writer. */
  readonly DROP_USER: StatementMember<DropRoleOrUserMapping>;
  /** Under `DROP_VIEW`, the key of the statements read after `DROP [MATERIALIZED] VIEW`. */
  readonly DROP_VIEW: StatementMember<DropView>;
  readonly EVENT: StatementMember<CreateEventTrigger>;
  readonly EXTENSION: StatementMember<CreateExtension>;
  /** Under `FOREIGN`, the key of the statements read after `CREATE FOREIGN`. */
  readonly FOREIGN: StatementMember<CreateForeignDataWrapper | CreateForeignTable>;
  readonly FUNCTION: StatementMember<CreateFunction>;
  readonly GROUP: StatementMember<CreateRoleOrUserMapping>;
  readonly INDEX: StatementMember<CreateIndex>;
  readonly LANGUAGE: StatementMember<CreateLanguage>;
  /** Under `OPERATOR`, the key of the statements read after `CREATE OPERATOR`. */
  readonly OPERATOR: StatementMember<CreateOperator | CreateOperatorClass | CreateOperatorFamily>;
  readonly POLICY: StatementMember<CreatePolicy>;
  /** `CREATE PROCEDURE`, read by the codec of `CREATE FUNCTION`. */
  readonly PROCEDURE: StatementMember<CreateFunction>;
  readonly PUBLICATION: StatementMember<CreatePublication>;
  readonly ROLE: StatementMember<CreateRoleOrUserMapping>;
  readonly RULE: StatementMember<CreateRule>;
  readonly SCHEMA: StatementMember<CreateSchema>;
  readonly SEQUENCE: StatementMember<CreateSequence>;
  readonly SERVER: StatementMember<CreateServer>;
  /** Under `STATEMENT_<WORD>`, the key of the statements that start with that word. */
  /** `ROLLBACK`, `ABORT`, `ROLLBACK TO` and `ROLLBACK PREPARED`. */
  readonly STATEMENT_ABORT: StatementMember<RollbackStatement>;
  readonly STATEMENT_ANALYSE: StatementMember<Analyze>;
  readonly STATEMENT_ANALYZE: StatementMember<Analyze>;
  readonly STATEMENT_BEGIN: StatementMember<Begin>;
  readonly STATEMENT_CALL: StatementMember<Call>;
  readonly STATEMENT_CHECKPOINT: StatementMember<Checkpoint>;
  readonly STATEMENT_CLOSE: StatementMember<CloseStatement>;
  readonly STATEMENT_CLUSTER: StatementMember<Cluster>;
  /** `COMMIT`, `END` and `COMMIT PREPARED`. */
  readonly STATEMENT_COMMIT: StatementMember<CommitStatement>;
  readonly STATEMENT_COPY: StatementMember<CopyStatement>;
  readonly STATEMENT_DEALLOCATE: StatementMember<DeallocateStatement>;
  readonly STATEMENT_DELETE: StatementMember<Delete>;
  readonly STATEMENT_DISCARD: StatementMember<Discard>;
  readonly STATEMENT_DO: StatementMember<Do>;
  readonly STATEMENT_END: StatementMember<CommitStatement>;
  readonly STATEMENT_EXECUTE: StatementMember<Execute>;
  readonly STATEMENT_EXPLAIN: StatementMember<Explain>;
  readonly STATEMENT_FETCH: StatementMember<Fetch>;
  /** `GRANT`: role membership, or privileges `ON` a database, tablespace or parameter. */
  readonly STATEMENT_GRANT: StatementMember<GrantPrivileges | GrantRole>;
  readonly STATEMENT_IMPORT: StatementMember<ImportForeignSchema>;
  readonly STATEMENT_INSERT: StatementMember<Insert>;
  readonly STATEMENT_LISTEN: StatementMember<Listen>;
  readonly STATEMENT_LOAD: StatementMember<Load>;
  readonly STATEMENT_LOCK: StatementMember<LockTable>;
  readonly STATEMENT_MERGE: StatementMember<Merge>;
  readonly STATEMENT_MOVE: StatementMember<Fetch>;
  readonly STATEMENT_NOTIFY: StatementMember<Notify>;
  /** `PREPARE` and `PREPARE TRANSACTION`. */
  readonly STATEMENT_PREPARE: StatementMember<Prepare | PrepareTransaction>;
  readonly STATEMENT_REASSIGN: StatementMember<ReassignOwned>;
  readonly STATEMENT_REFRESH: StatementMember<RefreshMaterializedView>;
  readonly STATEMENT_REINDEX: StatementMember<Reindex>;
  readonly STATEMENT_RELEASE: StatementMember<Release>;
  /** `RESET ROLE` and `RESET SESSION AUTHORIZATION`. */
  readonly STATEMENT_RESET: StatementMember<ResetSettingStatement>;
  /** `REVOKE`, as `GRANT`. */
  readonly STATEMENT_REVOKE: StatementMember<RevokePrivileges | RevokeRole>;
  readonly STATEMENT_ROLLBACK: StatementMember<RollbackStatement>;
  readonly STATEMENT_SAVEPOINT: StatementMember<Savepoint>;
  /** `SECURITY LABEL`, read under the leading word `SECURITY`. */
  readonly STATEMENT_SECURITY: StatementMember<SecurityLabel>;
  /**
   * Queries, also read under the leading words `VALUES`, `TABLE`, `WITH` and `(`, and the identity
   * position copy.
   */
  readonly STATEMENT_SELECT: StatementMember<QueryStatement | SequencePositionCopy>;
  /** `SET ROLE`, `SET SESSION AUTHORIZATION` and the transaction forms of `SET`. */
  readonly STATEMENT_SET: StatementMember<SetSettingStatement | SetTransactionStatement>;
  readonly STATEMENT_SHOW: StatementMember<ShowSettingStatement>;
  readonly STATEMENT_START: StatementMember<Begin>;
  readonly STATEMENT_TRUNCATE: StatementMember<Truncate>;
  readonly STATEMENT_UNLISTEN: StatementMember<Unlisten>;
  readonly STATEMENT_UPDATE: StatementMember<Update>;
  readonly STATEMENT_VACUUM: StatementMember<Vacuum>;
  readonly STATISTICS: StatementMember<CreateStatistics>;
  readonly SUBSCRIPTION: StatementMember<CreateSubscription>;
  /** `CREATE TABLE`, `CREATE TEMPORARY TABLE` and `CREATE TABLE … AS`. */
  readonly TABLE: StatementMember<CreateTable | CreateTableAs | CreateTemporaryTable>;
  readonly TABLESPACE: StatementMember<CreateTablespace>;
  /** Under `TEXT`, the key of the statements read after `CREATE TEXT SEARCH`. */
  readonly TEXT: StatementMember<CreateTextSearch>;
  readonly TRANSFORM: StatementMember<CreateTransform>;
  readonly TRIGGER: StatementMember<CreateTrigger>;
  readonly TYPE: StatementMember<CreateType>;
  /** Under `USER`, the key of the statements read after `CREATE USER`. */
  /** Also reads `CREATE ROLE | USER | GROUP`, which share its writer. */
  readonly USER: StatementMember<CreateRoleOrUserMapping>;
  readonly VIEW: StatementMember<CreateView>;
}

/**
 * `ALTER TABLE`: `ALL IN TABLESPACE` moves tables, any other head names the table. The encoder also
 * writes `ALTER FOREIGN TABLE`, whose columns may carry `OPTIONS`.
 */
const anyAlterTableRule = (
  alterTable: Codec<AlterTable>,
  alterForeignTable: Codec<AlterTable>,
  moveAll: Codec<AlterTableMoveAll>,
): Codec<AlterTable | AlterTableMoveAll> =>
  make<AlterTable | AlterTableMoveAll>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const moves = yield* startsMoveAll(cursor);
        return (yield* (moves ? moveAll : alterTable).decode(cursor)) as Read<
          AlterTable | AlterTableMoveAll
        >;
      }),
    encode: (value) =>
      value._tag === "AlterTableMoveAll"
        ? moveAll.encode(value)
        : (value.foreign === true ? alterForeignTable : alterTable).encode(value),
  });

/** Two statements that share a key: `first` when it reads, else `second`. */
const eitherRule = <A extends { readonly _tag: string }, B extends { readonly _tag: string }>(
  first: Codec<A>,
  second: Codec<B>,
  isFirst: (value: A | B) => value is A,
): Codec<A | B> =>
  make<A | B>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* attempt(first, cursor);
        return found !== undefined ? (found as Read<A | B>) : yield* second.decode(cursor);
      }),
    encode: (value) => (isFirst(value) ? first.encode(value) : second.encode(value as B)),
  });

/** `CREATE TABLE`: `AS` when the head reads as one, else each form to its codec. */
const anyTableRule = (
  createTable: Codec<CreateTable>,
  createTableAs: Codec<CreateTableAs>,
  temporary: Codec<CreateTemporaryTable>,
): Codec<CreateTable | CreateTableAs | CreateTemporaryTable> => {
  type Created = CreateTable | CreateTableAs | CreateTemporaryTable;
  return make<Created>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const as = yield* attempt(createTableAs, cursor);
        if (as !== undefined) {
          return as as Read<Created>;
        }
        const create = word(cursor);
        const { next } = yield* trivia.decode(create?.next ?? cursor);
        const found = word(next)?.word;
        return (yield* (
          found === "temp" || found === "temporary" || found === "global" || found === "local"
            ? temporary
            : createTable
        ).decode(cursor)) as Read<Created>;
      }),
    encode: (value) =>
      value._tag === "CreateTemporaryTable"
        ? temporary.encode(value)
        : value._tag === "CreateTableAs"
          ? createTableAs.encode(value)
          : createTable.encode(value),
  });
};

/**
 * The identity position copy when the text is exactly it, else a query; after a `WITH`, the data
 * statement of `writes` whose first word follows the clause.
 */
const selectRule = (
  copy: Codec<SequencePositionCopy>,
  query: Codec<QueryStatement>,
  withClause: Codec<WithClause>,
  writes: Readonly<Record<string, Codec<Delete> | Codec<Insert> | Codec<Merge> | Codec<Update>>>,
): Codec<QueryStatement | SequencePositionCopy> => {
  const select = (cursor: Cursor) =>
    Effect.flatMap(Effect.option(copy.decode(cursor)), (found) =>
      Option.isSome(found)
        ? Effect.succeed(found.value as Read<QueryStatement | SequencePositionCopy>)
        : query.decode(cursor),
    );
  return make<QueryStatement | SequencePositionCopy>({
    decode: (cursor) =>
      Effect.gen(function* () {
        if (word(cursor)?.word !== "with") {
          return yield* select(cursor);
        }
        const clause = yield* withClause.decode(cursor);
        const next = word((yield* trivia.decode(clause.next)).next)?.word;
        const write = next !== undefined && Object.hasOwn(writes, next) ? writes[next] : undefined;
        return write === undefined
          ? yield* select(cursor)
          : // The statement member of the write's own tag encodes it.
            ((yield* write.decode(cursor)) as unknown as Read<QueryStatement>);
      }),
    encode: (value) =>
      value._tag === "SequencePositionCopy" ? copy.encode(value) : query.encode(value),
  });
};

/**
 * The statement of PostgreSQL's `PreparableStmt`: a query or a data statement, read from the word
 * that starts it (after a `WITH` clause, from the word that follows it).
 */
export const preparableRule = (codecs: {
  readonly delete: Codec<Delete>;
  readonly insert: Codec<Insert>;
  readonly merge: Codec<Merge>;
  readonly queryStatement: Codec<QueryStatement>;
  readonly update: Codec<Update>;
  readonly withClause: Codec<WithClause>;
}): Codec<Preparable> => {
  // Each write codec reads and writes its own statement kind: the tag of a value picks it.
  const writes = {
    delete: codecs.delete,
    insert: codecs.insert,
    merge: codecs.merge,
    update: codecs.update,
  } as unknown as Readonly<Record<string, Codec<Preparable>>>;
  return make<Preparable>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = (yield* trivia.decode(cursor)).next;
        const first = word(start)?.word;
        const after =
          first === "with"
            ? word((yield* trivia.decode((yield* codecs.withClause.decode(start)).next)).next)?.word
            : first;
        const write =
          after !== undefined && Object.hasOwn(writes, after) ? writes[after] : undefined;
        return yield* (write ?? codecs.queryStatement).decode(start);
      }),
    encode: (value) =>
      value._tag === "QueryStatement"
        ? codecs.queryStatement.encode(value)
        : writes[value._tag.toLowerCase()]!.encode(value),
  });
};

/** `ALTER FUNCTION`, `ALTER PROCEDURE`, `ALTER ROUTINE` and `ALTER AGGREGATE` are one codec under four keys. */
const alterFunctionMember = (
  codec: Codec<AlterFunctionStatement>,
): StatementMember<AlterFunctionStatement> => ({
  codec,
  modifiers: [],
  tags: {
    AlterFunction: true,
    AlterFunctionDependsOn: true,
    AlterFunctionOwner: true,
    AlterFunctionRename: true,
    AlterFunctionSetSchema: true,
  },
});

/** Builds the statement kinds of the subset. Keys are tried in record order. */
/**
 * `ROLE`, `USER` and `GROUP` of `CREATE`, `ALTER` and `DROP`. `USER` also starts `USER MAPPING`,
 * so each key reads both through one codec: the user mapping when it reads, else the role.
 */
const roleMembers = (codecs: {
  readonly alterRole: Codec<AlterRoleStatement>;
  readonly alterUserMapping: Codec<AlterUserMapping>;
  readonly createRole: Codec<CreateRole>;
  readonly createUserMapping: Codec<CreateUserMapping>;
  readonly dropRole: Codec<DropRole>;
  readonly dropUserMapping: Codec<DropUserMapping>;
}) => {
  const createRoleOrMapping = eitherRule(
    codecs.createUserMapping,
    codecs.createRole,
    (value): value is CreateUserMapping => value._tag === "CreateUserMapping",
  );
  const alterRoleOrMapping = eitherRule(
    codecs.alterUserMapping,
    codecs.alterRole,
    (value): value is AlterUserMapping => value._tag === "AlterUserMapping",
  );
  const dropRoleOrMapping = eitherRule(
    codecs.dropUserMapping,
    codecs.dropRole,
    (value): value is DropUserMapping => value._tag === "DropUserMapping",
  );
  const create: StatementMember<CreateRoleOrUserMapping> = {
    codec: createRoleOrMapping,
    modifiers: [],
    tags: { CreateRole: true, CreateUserMapping: true },
  };
  const alter: StatementMember<AlterRoleOrUserMapping> = {
    codec: alterRoleOrMapping,
    modifiers: [],
    tags: {
      AlterGroupMembers: true,
      AlterRole: true,
      AlterRoleRename: true,
      AlterRoleSetting: true,
      AlterUserMapping: true,
    },
  };
  const drop: StatementMember<DropRoleOrUserMapping> = {
    codec: dropRoleOrMapping,
    modifiers: [],
    tags: { DropRole: true, DropUserMapping: true },
  };
  return { alter, create, drop };
};

export const postgresqlStatementMembers = (codecs: {
  readonly alterCollation: Codec<AlterCollation>;
  readonly alterConversion: Codec<AlterConversion>;
  readonly alterDatabase: Codec<AlterDatabaseStatement>;
  readonly alterDefaultPrivileges: Codec<AlterDefaultPrivileges>;
  readonly alterDomain: Codec<AlterDomain>;
  readonly alterEventTrigger: Codec<AlterEventTrigger>;
  readonly alterExtension: Codec<AlterExtension>;
  readonly alterForeignDataWrapper: Codec<AlterForeignDataWrapperStatement>;
  readonly alterForeignTable: Codec<AlterTable>;
  readonly alterFunction: Codec<AlterFunctionStatement>;
  readonly alterIndex: Codec<AlterIndexStatement>;
  readonly alterLanguage: Codec<AlterLanguage>;
  readonly alterLargeObject: Codec<AlterLargeObject>;
  readonly alterMaterializedView: Codec<AlterMaterializedViewStatement>;
  readonly alterOperator: Codec<AlterOperator | AlterOperatorClass>;
  readonly alterPolicy: Codec<AlterPolicy>;
  readonly alterPublication: Codec<AlterPublication>;
  readonly alterRole: Codec<AlterRoleStatement>;
  readonly alterRule: Codec<AlterRuleRename>;
  readonly alterSchema: Codec<AlterSchema>;
  readonly alterSequence: Codec<AlterSequence>;
  readonly alterServer: Codec<AlterServerStatement>;
  readonly alterStatistics: Codec<AlterStatistics>;
  readonly alterSubscription: Codec<AlterSubscription>;
  readonly alterSystem: Codec<AlterSystem>;
  readonly alterTable: Codec<AlterTable>;
  readonly alterTableMoveAll: Codec<AlterTableMoveAll>;
  readonly alterTablespace: Codec<AlterTablespaceStatement>;
  readonly alterTextSearch: Codec<AlterTextSearch>;
  readonly alterTrigger: Codec<AlterTrigger>;
  readonly alterType: Codec<AlterType>;
  readonly alterUserMapping: Codec<AlterUserMapping>;
  readonly alterView: Codec<AlterView>;
  readonly analyze: Codec<Analyze>;
  readonly begin: Codec<Begin>;
  readonly call: Codec<Call>;
  readonly checkpoint: Codec<Checkpoint>;
  readonly closeCursor: Codec<CloseStatement>;
  readonly cluster: Codec<Cluster>;
  readonly commentOn: Codec<CommentOn>;
  readonly commit: Codec<CommitStatement>;
  readonly copy: Codec<CopyStatement>;
  readonly createAccessMethod: Codec<CreateAccessMethod>;
  readonly createAggregate: Codec<CreateAggregate>;
  readonly createCast: Codec<CreateCast>;
  readonly createCollation: Codec<CreateCollationStatement>;
  readonly createConversion: Codec<CreateConversion>;
  readonly createDatabase: Codec<CreateDatabase>;
  readonly createDomain: Codec<CreateDomain>;
  readonly createEventTrigger: Codec<CreateEventTrigger>;
  readonly createExtension: Codec<CreateExtension>;
  readonly createForeignDataWrapper: Codec<CreateForeignDataWrapper>;
  readonly createForeignTable: Codec<CreateForeignTable>;
  readonly createFunction: Codec<CreateFunction>;
  readonly createIndex: Codec<CreateIndex>;
  readonly createLanguage: Codec<CreateLanguage>;
  readonly createOperator: Codec<CreateOperator | CreateOperatorClass | CreateOperatorFamily>;
  readonly createPolicy: Codec<CreatePolicy>;
  readonly createPublication: Codec<CreatePublication>;
  readonly createRole: Codec<CreateRole>;
  readonly createRule: Codec<CreateRule>;
  readonly createSchema: Codec<CreateSchema>;
  readonly createSequence: Codec<CreateSequence>;
  readonly createServer: Codec<CreateServer>;
  readonly createStatistics: Codec<CreateStatistics>;
  readonly createSubscription: Codec<CreateSubscription>;
  readonly createTable: Codec<CreateTable>;
  readonly createTableAs: Codec<CreateTableAs>;
  readonly createTablespace: Codec<CreateTablespace>;
  readonly createTemporaryTable: Codec<CreateTemporaryTable>;
  readonly createTextSearch: Codec<CreateTextSearch>;
  readonly createTransform: Codec<CreateTransform>;
  readonly createTrigger: Codec<CreateTrigger>;
  readonly createType: Codec<CreateType>;
  readonly createUserMapping: Codec<CreateUserMapping>;
  readonly createView: Codec<CreateView>;
  readonly deallocate: Codec<DeallocateStatement>;
  readonly declareCursor: Codec<DeclareCursor>;
  readonly declareExternalDatabase: Codec<DeclareExternalDatabase>;
  readonly declareExternalExtension: Codec<DeclareExternalExtension>;
  readonly declareExternalForeignDataWrapper: Codec<DeclareExternalForeignDataWrapper>;
  readonly declareExternalFunction: Codec<DeclareExternalFunction>;
  readonly declareExternalPublication: Codec<DeclareExternalPublication>;
  readonly declareExternalRole: Codec<DeclareExternalRole>;
  readonly declareExternalServer: Codec<DeclareExternalServer>;
  readonly declareExternalTable: Codec<DeclareExternalTable>;
  readonly declareExternalTablespace: Codec<DeclareExternalTablespace>;
  readonly declareExternalType: Codec<DeclareExternalType>;
  readonly deleteStatement: Codec<Delete>;
  readonly discard: Codec<Discard>;
  readonly doStatement: Codec<Do>;
  readonly dropAccessMethod: Codec<DropAccessMethod>;
  readonly dropCast: Codec<DropCast>;
  readonly dropCollation: Codec<DropCollation>;
  readonly dropConversion: Codec<DropConversion>;
  readonly dropDatabase: Codec<DropDatabase>;
  readonly dropDomain: Codec<DropDomain>;
  readonly dropEventTrigger: Codec<DropEventTrigger>;
  readonly dropExtension: Codec<DropExtension>;
  readonly dropForeignDataWrapper: Codec<DropForeignDataWrapper>;
  readonly dropForeignTable: Codec<DropForeignTable>;
  readonly dropFunction: Codec<DropFunction>;
  readonly dropIndex: Codec<DropIndex>;
  readonly dropLanguage: Codec<DropLanguage>;
  readonly dropOperator: Codec<DropOperator | DropOperatorClass>;
  readonly dropOwned: Codec<DropOwned>;
  readonly dropPolicy: Codec<DropPolicy>;
  readonly dropPublication: Codec<DropPublication>;
  readonly dropRole: Codec<DropRole>;
  readonly dropRule: Codec<DropRule>;
  readonly dropSchema: Codec<DropSchema>;
  readonly dropSequence: Codec<DropSequence>;
  readonly dropServer: Codec<DropServer>;
  readonly dropStatistics: Codec<DropStatistics>;
  readonly dropSubscription: Codec<DropSubscription>;
  readonly dropTable: Codec<DropTable>;
  readonly dropTablespace: Codec<DropTablespace>;
  readonly dropTextSearch: Codec<DropTextSearch>;
  readonly dropTransform: Codec<DropTransform>;
  readonly dropTrigger: Codec<DropTrigger>;
  readonly dropType: Codec<DropType>;
  readonly dropUserMapping: Codec<DropUserMapping>;
  readonly dropView: Codec<DropView>;
  readonly execute: Codec<Execute>;
  readonly explain: Codec<Explain>;
  readonly fetch: Codec<Fetch>;
  readonly grantPrivileges: Codec<GrantPrivileges>;
  readonly grantRole: Codec<GrantRole>;
  readonly importForeignSchema: Codec<ImportForeignSchema>;
  readonly insert: Codec<Insert>;
  readonly listen: Codec<Listen>;
  readonly load: Codec<Load>;
  readonly lockTable: Codec<LockTable>;
  readonly merge: Codec<Merge>;
  readonly notify: Codec<Notify>;
  readonly prepare: Codec<Prepare>;
  readonly prepareTransaction: Codec<PrepareTransaction>;
  readonly queryStatement: Codec<QueryStatement>;
  readonly reassignOwned: Codec<ReassignOwned>;
  readonly refreshMaterializedView: Codec<RefreshMaterializedView>;
  readonly reindex: Codec<Reindex>;
  readonly release: Codec<Release>;
  readonly resetSetting: Codec<ResetSettingStatement>;
  readonly revokePrivileges: Codec<RevokePrivileges>;
  readonly revokeRole: Codec<RevokeRole>;
  readonly rollback: Codec<RollbackStatement>;
  readonly savepoint: Codec<Savepoint>;
  readonly securityLabel: Codec<SecurityLabel>;
  readonly sequencePositionCopy: Codec<SequencePositionCopy>;
  readonly setSetting: Codec<SetSettingStatement>;
  readonly setTransaction: Codec<SetTransactionStatement>;
  readonly showSetting: Codec<ShowSettingStatement>;
  readonly truncate: Codec<Truncate>;
  readonly unlisten: Codec<Unlisten>;
  readonly update: Codec<Update>;
  readonly vacuum: Codec<Vacuum>;
  readonly withClause: Codec<WithClause>;
}): PostgresqlStatementMembers => {
  const roles = roleMembers(codecs);
  const fetch: StatementMember<Fetch> = {
    codec: codecs.fetch,
    modifiers: [],
    tags: { Fetch: true },
  };
  const analyze: StatementMember<Analyze> = {
    codec: codecs.analyze,
    modifiers: [],
    tags: { Analyze: true },
  };
  // Each is the member of both words that start its statements.
  const begin: StatementMember<Begin> = {
    codec: codecs.begin,
    modifiers: [],
    tags: { Begin: true },
  };
  const commit: StatementMember<CommitStatement> = {
    codec: codecs.commit,
    modifiers: [],
    tags: { Commit: true, CommitPrepared: true },
  };
  const rollback: StatementMember<RollbackStatement> = {
    codec: codecs.rollback,
    modifiers: [],
    tags: { Rollback: true, RollbackPrepared: true },
  };
  return {
    ACCESS: { codec: codecs.createAccessMethod, modifiers: [], tags: { CreateAccessMethod: true } },
    AGGREGATE: {
      codec: codecs.createAggregate,
      modifiers: ["or", "replace"],
      tags: { CreateAggregate: true },
    },
    ALTER_AGGREGATE: alterFunctionMember(codecs.alterFunction),
    ALTER_COLLATION: {
      codec: codecs.alterCollation,
      modifiers: [],
      tags: {
        AlterCollationOwner: true,
        AlterCollationRefreshVersion: true,
        AlterCollationRename: true,
        AlterCollationSetSchema: true,
      },
    },
    ALTER_CONVERSION: {
      codec: codecs.alterConversion,
      modifiers: [],
      tags: {
        AlterConversionOwner: true,
        AlterConversionRename: true,
        AlterConversionSetSchema: true,
      },
    },
    ALTER_DATABASE: {
      codec: codecs.alterDatabase,
      modifiers: [],
      tags: {
        AlterDatabase: true,
        AlterDatabaseOwner: true,
        AlterDatabaseRefreshCollationVersion: true,
        AlterDatabaseRename: true,
        AlterDatabaseSetting: true,
        AlterDatabaseTablespace: true,
      },
    },
    ALTER_DEFAULT: {
      codec: codecs.alterDefaultPrivileges,
      modifiers: [],
      tags: { AlterDefaultPrivileges: true },
    },
    ALTER_DOMAIN: {
      codec: codecs.alterDomain,
      modifiers: [],
      tags: {
        AlterDomainAddConstraint: true,
        AlterDomainDropConstraint: true,
        AlterDomainDropDefault: true,
        AlterDomainDropNotNull: true,
        AlterDomainOwner: true,
        AlterDomainRename: true,
        AlterDomainRenameConstraint: true,
        AlterDomainSetDefault: true,
        AlterDomainSetNotNull: true,
        AlterDomainSetSchema: true,
        AlterDomainValidateConstraint: true,
      },
    },
    ALTER_EVENT: {
      codec: codecs.alterEventTrigger,
      modifiers: [],
      tags: {
        AlterEventTriggerOwner: true,
        AlterEventTriggerRename: true,
        AlterEventTriggerState: true,
      },
    },
    ALTER_EXTENSION: {
      codec: codecs.alterExtension,
      modifiers: [],
      tags: {
        AlterExtensionMember: true,
        AlterExtensionSetSchema: true,
        AlterExtensionUpdate: true,
      },
    },
    ALTER_FOREIGN: {
      // `ALTER FOREIGN TABLE` reads as an `AlterTable`, which `ALTER_TABLE` writes: its tag is not
      // listed here, so the encoder's table keeps one writer per tag.
      codec: eitherRule(
        codecs.alterForeignTable,
        codecs.alterForeignDataWrapper,
        (value): value is AlterTable => value._tag === "AlterTable",
      ) as Codec<AlterForeignDataWrapperStatement>,
      modifiers: [],
      tags: {
        AlterForeignDataWrapper: true,
        AlterForeignDataWrapperOwner: true,
        AlterForeignDataWrapperRename: true,
      },
    },
    ALTER_FUNCTION: alterFunctionMember(codecs.alterFunction),
    ALTER_GROUP: roles.alter,
    ALTER_INDEX: {
      codec: codecs.alterIndex,
      modifiers: [],
      tags: {
        AlterIndex: true,
        AlterIndexAttach: true,
        AlterIndexDependsOn: true,
        AlterIndexMoveAll: true,
        AlterIndexRename: true,
      },
    },
    ALTER_LANGUAGE: {
      codec: codecs.alterLanguage,
      modifiers: [],
      tags: { AlterLanguageOwner: true, AlterLanguageRename: true },
    },
    ALTER_LARGE: {
      codec: codecs.alterLargeObject,
      modifiers: [],
      tags: { AlterLargeObject: true },
    },
    ALTER_MATERIALIZED: {
      codec: codecs.alterMaterializedView,
      modifiers: [],
      tags: {
        AlterMaterializedView: true,
        AlterMaterializedViewDependsOn: true,
        AlterMaterializedViewMoveAll: true,
      },
    },
    ALTER_OPERATOR: {
      codec: codecs.alterOperator,
      modifiers: [],
      tags: {
        AlterOperatorClassOwner: true,
        AlterOperatorClassRename: true,
        AlterOperatorClassSetSchema: true,
        AlterOperatorFamilyAdd: true,
        AlterOperatorFamilyDrop: true,
        AlterOperatorFamilyOwner: true,
        AlterOperatorFamilyRename: true,
        AlterOperatorFamilySetSchema: true,
        AlterOperatorOwner: true,
        AlterOperatorSet: true,
        AlterOperatorSetSchema: true,
      },
    },
    ALTER_POLICY: {
      codec: codecs.alterPolicy,
      modifiers: [],
      tags: { AlterPolicyChange: true, AlterPolicyRename: true },
    },
    ALTER_PROCEDURAL: {
      codec: codecs.alterLanguage,
      modifiers: [],
      tags: { AlterLanguageOwner: true, AlterLanguageRename: true },
    },
    ALTER_PROCEDURE: alterFunctionMember(codecs.alterFunction),
    ALTER_PUBLICATION: {
      codec: codecs.alterPublication,
      modifiers: [],
      tags: {
        AlterPublicationObjects: true,
        AlterPublicationOwner: true,
        AlterPublicationParameters: true,
        AlterPublicationRename: true,
      },
    },
    ALTER_ROLE: roles.alter,
    ALTER_ROUTINE: alterFunctionMember(codecs.alterFunction),
    ALTER_RULE: { codec: codecs.alterRule, modifiers: [], tags: { AlterRuleRename: true } },
    ALTER_SCHEMA: {
      codec: codecs.alterSchema,
      modifiers: [],
      tags: { AlterSchemaOwner: true, AlterSchemaRename: true },
    },
    ALTER_SEQUENCE: {
      codec: codecs.alterSequence,
      modifiers: [],
      tags: {
        AlterSequenceOptions: true,
        AlterSequenceOwner: true,
        AlterSequenceRename: true,
        AlterSequenceSetPersistence: true,
        AlterSequenceSetSchema: true,
      },
    },
    ALTER_SERVER: {
      codec: codecs.alterServer,
      modifiers: [],
      tags: { AlterServer: true, AlterServerOwner: true, AlterServerRename: true },
    },
    ALTER_STATISTICS: {
      codec: codecs.alterStatistics,
      modifiers: [],
      tags: {
        AlterStatisticsOwner: true,
        AlterStatisticsRename: true,
        AlterStatisticsSetSchema: true,
        AlterStatisticsSetTarget: true,
      },
    },
    ALTER_SUBSCRIPTION: {
      codec: codecs.alterSubscription,
      modifiers: [],
      tags: {
        AlterSubscriptionConnection: true,
        AlterSubscriptionOwner: true,
        AlterSubscriptionParameters: true,
        AlterSubscriptionPublications: true,
        AlterSubscriptionRefresh: true,
        AlterSubscriptionRename: true,
        AlterSubscriptionSkip: true,
        AlterSubscriptionState: true,
      },
    },
    ALTER_SYSTEM: { codec: codecs.alterSystem, modifiers: [], tags: { AlterSystem: true } },
    ALTER_TABLE: {
      codec: anyAlterTableRule(
        codecs.alterTable,
        codecs.alterForeignTable,
        codecs.alterTableMoveAll,
      ),
      modifiers: [],
      tags: { AlterTable: true, AlterTableMoveAll: true },
    },
    ALTER_TABLESPACE: {
      codec: codecs.alterTablespace,
      modifiers: [],
      tags: {
        AlterTablespaceOptions: true,
        AlterTablespaceOwner: true,
        AlterTablespaceRename: true,
      },
    },
    ALTER_TEXT: {
      codec: codecs.alterTextSearch,
      modifiers: [],
      tags: {
        AlterTextSearchDictionary: true,
        AlterTextSearchMapping: true,
        AlterTextSearchOwner: true,
        AlterTextSearchRename: true,
        AlterTextSearchSetSchema: true,
      },
    },
    ALTER_TRIGGER: {
      codec: codecs.alterTrigger,
      modifiers: [],
      tags: { AlterTriggerDependsOn: true, AlterTriggerRename: true },
    },
    ALTER_TYPE: {
      codec: codecs.alterType,
      modifiers: [],
      tags: {
        AlterTypeAddValue: true,
        AlterTypeAttributes: true,
        AlterTypeOwner: true,
        AlterTypeRename: true,
        AlterTypeRenameAttribute: true,
        AlterTypeRenameValue: true,
        AlterTypeSet: true,
        AlterTypeSetSchema: true,
      },
    },
    ALTER_USER: roles.alter,
    ALTER_VIEW: { codec: codecs.alterView, modifiers: [], tags: { AlterView: true } },
    CAST: { codec: codecs.createCast, modifiers: [], tags: { CreateCast: true } },
    COLLATION: {
      codec: codecs.createCollation,
      modifiers: [],
      tags: { CreateCollation: true, CreateCollationFrom: true },
    },
    COMMENT_ON: { codec: codecs.commentOn, modifiers: [], tags: { CommentOn: true } },
    CONVERSION: {
      codec: codecs.createConversion,
      modifiers: ["default"],
      tags: { CreateConversion: true },
    },
    DATABASE: {
      codec: codecs.createDatabase,
      modifiers: [],
      tags: { CreateDatabase: true },
    },
    DECLARE_CURSOR: { codec: codecs.declareCursor, modifiers: [], tags: { DeclareCursor: true } },
    DECLARE_DATABASE: {
      codec: codecs.declareExternalDatabase,
      modifiers: [],
      tags: { DeclareExternalDatabase: true },
    },
    DECLARE_EXTENSION: {
      codec: codecs.declareExternalExtension,
      modifiers: [],
      tags: { DeclareExternalExtension: true },
    },
    DECLARE_FOREIGN: {
      codec: codecs.declareExternalForeignDataWrapper,
      modifiers: [],
      tags: { DeclareExternalForeignDataWrapper: true },
    },
    DECLARE_FUNCTION: {
      codec: codecs.declareExternalFunction,
      modifiers: [],
      tags: { DeclareExternalFunction: true },
    },
    DECLARE_PUBLICATION: {
      codec: codecs.declareExternalPublication,
      modifiers: [],
      tags: { DeclareExternalPublication: true },
    },
    DECLARE_ROLE: {
      codec: codecs.declareExternalRole,
      modifiers: [],
      tags: { DeclareExternalRole: true },
    },
    DECLARE_SERVER: {
      codec: codecs.declareExternalServer,
      modifiers: [],
      tags: { DeclareExternalServer: true },
    },
    DECLARE_TABLE: {
      codec: codecs.declareExternalTable,
      modifiers: [],
      tags: { DeclareExternalTable: true },
    },
    DECLARE_TABLESPACE: {
      codec: codecs.declareExternalTablespace,
      modifiers: [],
      tags: { DeclareExternalTablespace: true },
    },
    DECLARE_TYPE: {
      codec: codecs.declareExternalType,
      modifiers: [],
      tags: { DeclareExternalType: true },
    },
    DOMAIN: { codec: codecs.createDomain, modifiers: [], tags: { CreateDomain: true } },
    DROP_ACCESS: {
      codec: codecs.dropAccessMethod,
      modifiers: [],
      tags: { DropAccessMethod: true },
    },
    DROP_AGGREGATE: { codec: codecs.dropFunction, modifiers: [], tags: { DropFunction: true } },
    DROP_CAST: { codec: codecs.dropCast, modifiers: [], tags: { DropCast: true } },
    DROP_COLLATION: { codec: codecs.dropCollation, modifiers: [], tags: { DropCollation: true } },
    DROP_CONVERSION: {
      codec: codecs.dropConversion,
      modifiers: [],
      tags: { DropConversion: true },
    },
    DROP_DATABASE: { codec: codecs.dropDatabase, modifiers: [], tags: { DropDatabase: true } },
    DROP_DOMAIN: { codec: codecs.dropDomain, modifiers: [], tags: { DropDomain: true } },
    DROP_EVENT: { codec: codecs.dropEventTrigger, modifiers: [], tags: { DropEventTrigger: true } },
    DROP_EXTENSION: { codec: codecs.dropExtension, modifiers: [], tags: { DropExtension: true } },
    DROP_FOREIGN: {
      codec: eitherRule(
        codecs.dropForeignTable,
        codecs.dropForeignDataWrapper,
        (value): value is DropForeignTable => value._tag === "DropForeignTable",
      ),
      modifiers: [],
      tags: { DropForeignDataWrapper: true, DropForeignTable: true },
    },
    DROP_FUNCTION: { codec: codecs.dropFunction, modifiers: [], tags: { DropFunction: true } },
    DROP_GROUP: roles.drop,
    DROP_INDEX: { codec: codecs.dropIndex, modifiers: [], tags: { DropIndex: true } },
    DROP_LANGUAGE: {
      codec: codecs.dropLanguage,
      modifiers: ["procedural"],
      tags: { DropLanguage: true },
    },
    DROP_OPERATOR: {
      codec: codecs.dropOperator,
      modifiers: [],
      tags: { DropOperator: true, DropOperatorClass: true, DropOperatorFamily: true },
    },
    DROP_OWNED: { codec: codecs.dropOwned, modifiers: [], tags: { DropOwned: true } },
    DROP_POLICY: { codec: codecs.dropPolicy, modifiers: [], tags: { DropPolicy: true } },
    DROP_PROCEDURE: { codec: codecs.dropFunction, modifiers: [], tags: { DropFunction: true } },
    DROP_PUBLICATION: {
      codec: codecs.dropPublication,
      modifiers: [],
      tags: { DropPublication: true },
    },
    DROP_ROLE: roles.drop,
    DROP_ROUTINE: { codec: codecs.dropFunction, modifiers: [], tags: { DropFunction: true } },
    DROP_RULE: { codec: codecs.dropRule, modifiers: [], tags: { DropRule: true } },
    DROP_SCHEMA: { codec: codecs.dropSchema, modifiers: [], tags: { DropSchema: true } },
    DROP_SEQUENCE: { codec: codecs.dropSequence, modifiers: [], tags: { DropSequence: true } },
    DROP_SERVER: { codec: codecs.dropServer, modifiers: [], tags: { DropServer: true } },
    DROP_STATISTICS: {
      codec: codecs.dropStatistics,
      modifiers: [],
      tags: { DropStatistics: true },
    },
    DROP_SUBSCRIPTION: {
      codec: codecs.dropSubscription,
      modifiers: [],
      tags: { DropSubscription: true },
    },
    DROP_TABLE: { codec: codecs.dropTable, modifiers: [], tags: { DropTable: true } },
    DROP_TABLESPACE: {
      codec: codecs.dropTablespace,
      modifiers: [],
      tags: { DropTablespace: true },
    },
    DROP_TEXT: { codec: codecs.dropTextSearch, modifiers: [], tags: { DropTextSearch: true } },
    DROP_TRANSFORM: { codec: codecs.dropTransform, modifiers: [], tags: { DropTransform: true } },
    DROP_TRIGGER: { codec: codecs.dropTrigger, modifiers: [], tags: { DropTrigger: true } },
    DROP_TYPE: { codec: codecs.dropType, modifiers: [], tags: { DropType: true } },
    DROP_USER: roles.drop,
    DROP_VIEW: { codec: codecs.dropView, modifiers: ["materialized"], tags: { DropView: true } },
    EVENT: { codec: codecs.createEventTrigger, modifiers: [], tags: { CreateEventTrigger: true } },
    EXTENSION: { codec: codecs.createExtension, modifiers: [], tags: { CreateExtension: true } },
    FOREIGN: {
      codec: eitherRule(
        codecs.createForeignTable,
        codecs.createForeignDataWrapper,
        (value): value is CreateForeignTable => value._tag === "CreateForeignTable",
      ),
      modifiers: [],
      tags: { CreateForeignDataWrapper: true, CreateForeignTable: true },
    },
    FUNCTION: {
      codec: codecs.createFunction,
      modifiers: ["or", "replace"],
      tags: { CreateFunction: true },
    },
    GROUP: roles.create,
    INDEX: { codec: codecs.createIndex, modifiers: ["unique"], tags: { CreateIndex: true } },
    LANGUAGE: {
      codec: codecs.createLanguage,
      modifiers: ["or", "replace", "trusted", "procedural"],
      tags: { CreateLanguage: true },
    },
    OPERATOR: {
      codec: codecs.createOperator,
      modifiers: [],
      tags: { CreateOperator: true, CreateOperatorClass: true, CreateOperatorFamily: true },
    },
    POLICY: { codec: codecs.createPolicy, modifiers: [], tags: { CreatePolicy: true } },
    PROCEDURE: {
      codec: codecs.createFunction,
      modifiers: ["or", "replace"],
      tags: { CreateFunction: true },
    },
    PUBLICATION: {
      codec: codecs.createPublication,
      modifiers: [],
      tags: { CreatePublication: true },
    },
    ROLE: roles.create,
    RULE: { codec: codecs.createRule, modifiers: ["or", "replace"], tags: { CreateRule: true } },
    SCHEMA: { codec: codecs.createSchema, modifiers: [], tags: { CreateSchema: true } },
    SEQUENCE: {
      codec: codecs.createSequence,
      // Rejected by the CREATE SEQUENCE codec with a message naming them.
      modifiers: ["temp", "temporary", "unlogged"],
      tags: { CreateSequence: true },
    },
    SERVER: { codec: codecs.createServer, modifiers: [], tags: { CreateServer: true } },
    STATEMENT_ABORT: rollback,
    STATEMENT_ANALYSE: analyze,
    STATEMENT_ANALYZE: analyze,
    STATEMENT_BEGIN: begin,
    STATEMENT_CALL: { codec: codecs.call, modifiers: [], tags: { Call: true } },
    STATEMENT_CHECKPOINT: { codec: codecs.checkpoint, modifiers: [], tags: { Checkpoint: true } },
    STATEMENT_CLOSE: {
      codec: codecs.closeCursor,
      modifiers: [],
      tags: { CloseAllCursors: true, CloseCursor: true },
    },
    STATEMENT_CLUSTER: { codec: codecs.cluster, modifiers: [], tags: { Cluster: true } },
    STATEMENT_COMMIT: commit,
    STATEMENT_COPY: { codec: codecs.copy, modifiers: [], tags: { CopyFrom: true, CopyTo: true } },
    STATEMENT_DEALLOCATE: {
      codec: codecs.deallocate,
      modifiers: [],
      tags: { Deallocate: true, DeallocateAll: true },
    },
    STATEMENT_DELETE: { codec: codecs.deleteStatement, modifiers: [], tags: { Delete: true } },
    STATEMENT_DISCARD: { codec: codecs.discard, modifiers: [], tags: { Discard: true } },
    STATEMENT_DO: { codec: codecs.doStatement, modifiers: [], tags: { Do: true } },
    STATEMENT_END: commit,
    STATEMENT_EXECUTE: { codec: codecs.execute, modifiers: [], tags: { Execute: true } },
    STATEMENT_EXPLAIN: { codec: codecs.explain, modifiers: [], tags: { Explain: true } },
    STATEMENT_FETCH: fetch,
    STATEMENT_GRANT: {
      codec: eitherRule(
        codecs.grantPrivileges,
        codecs.grantRole,
        (value): value is GrantPrivileges => value._tag === "GrantPrivileges",
      ),
      modifiers: [],
      tags: { GrantPrivileges: true, GrantRole: true },
    },
    STATEMENT_IMPORT: {
      codec: codecs.importForeignSchema,
      modifiers: [],
      tags: { ImportForeignSchema: true },
    },
    STATEMENT_INSERT: { codec: codecs.insert, modifiers: [], tags: { Insert: true } },
    STATEMENT_LISTEN: { codec: codecs.listen, modifiers: [], tags: { Listen: true } },
    STATEMENT_LOAD: { codec: codecs.load, modifiers: [], tags: { Load: true } },
    STATEMENT_LOCK: { codec: codecs.lockTable, modifiers: [], tags: { LockTable: true } },
    STATEMENT_MERGE: { codec: codecs.merge, modifiers: [], tags: { Merge: true } },
    STATEMENT_MOVE: fetch,
    STATEMENT_NOTIFY: { codec: codecs.notify, modifiers: [], tags: { Notify: true } },
    STATEMENT_PREPARE: {
      codec: eitherRule(
        codecs.prepareTransaction,
        codecs.prepare,
        (value): value is PrepareTransaction => value._tag === "PrepareTransaction",
      ),
      modifiers: [],
      tags: { Prepare: true, PrepareTransaction: true },
    },
    STATEMENT_REASSIGN: {
      codec: codecs.reassignOwned,
      modifiers: [],
      tags: { ReassignOwned: true },
    },
    STATEMENT_REFRESH: {
      codec: codecs.refreshMaterializedView,
      modifiers: [],
      tags: { RefreshMaterializedView: true },
    },
    STATEMENT_REINDEX: { codec: codecs.reindex, modifiers: [], tags: { Reindex: true } },
    STATEMENT_RELEASE: { codec: codecs.release, modifiers: [], tags: { Release: true } },
    STATEMENT_RESET: {
      codec: codecs.resetSetting,
      modifiers: [],
      tags: {
        ResetAllSettings: true,
        ResetRole: true,
        ResetSessionAuthorization: true,
        ResetSetting: true,
      },
    },
    STATEMENT_REVOKE: {
      codec: eitherRule(
        codecs.revokePrivileges,
        codecs.revokeRole,
        (value): value is RevokePrivileges => value._tag === "RevokePrivileges",
      ),
      modifiers: [],
      tags: { RevokePrivileges: true, RevokeRole: true },
    },
    STATEMENT_ROLLBACK: rollback,
    STATEMENT_SAVEPOINT: { codec: codecs.savepoint, modifiers: [], tags: { Savepoint: true } },
    STATEMENT_SECURITY: {
      codec: codecs.securityLabel,
      modifiers: [],
      tags: { SecurityLabel: true },
    },
    STATEMENT_SELECT: {
      codec: selectRule(codecs.sequencePositionCopy, codecs.queryStatement, codecs.withClause, {
        delete: codecs.deleteStatement,
        insert: codecs.insert,
        merge: codecs.merge,
        update: codecs.update,
      }),
      modifiers: [],
      tags: { QueryStatement: true, SequencePositionCopy: true },
    },
    STATEMENT_SET: {
      codec: eitherRule(
        codecs.setTransaction,
        codecs.setSetting,
        (value): value is SetTransactionStatement =>
          value._tag === "SetTransaction" ||
          value._tag === "SetSessionCharacteristics" ||
          value._tag === "SetConstraints",
      ),
      modifiers: [],
      tags: {
        SetConstraints: true,
        SetRole: true,
        SetSessionAuthorization: true,
        SetSessionCharacteristics: true,
        SetSetting: true,
        SetTransaction: true,
      },
    },
    STATEMENT_SHOW: {
      codec: codecs.showSetting,
      modifiers: [],
      tags: { ShowAllSettings: true, ShowSetting: true },
    },
    STATEMENT_START: begin,
    STATEMENT_TRUNCATE: { codec: codecs.truncate, modifiers: [], tags: { Truncate: true } },
    STATEMENT_UNLISTEN: { codec: codecs.unlisten, modifiers: [], tags: { Unlisten: true } },
    STATEMENT_UPDATE: { codec: codecs.update, modifiers: [], tags: { Update: true } },
    STATEMENT_VACUUM: { codec: codecs.vacuum, modifiers: [], tags: { Vacuum: true } },
    STATISTICS: {
      codec: codecs.createStatistics,
      modifiers: [],
      tags: { CreateStatistics: true },
    },
    SUBSCRIPTION: {
      codec: codecs.createSubscription,
      modifiers: [],
      tags: { CreateSubscription: true },
    },
    TABLE: {
      codec: anyTableRule(codecs.createTable, codecs.createTableAs, codecs.createTemporaryTable),
      modifiers: ["global", "local", "temp", "temporary", "unlogged"],
      tags: { CreateTable: true, CreateTableAs: true, CreateTemporaryTable: true },
    },
    TABLESPACE: {
      codec: codecs.createTablespace,
      modifiers: [],
      tags: { CreateTablespace: true },
    },
    TEXT: {
      codec: codecs.createTextSearch,
      modifiers: [],
      tags: {
        CreateTextSearchConfiguration: true,
        CreateTextSearchDictionary: true,
        CreateTextSearchParser: true,
        CreateTextSearchTemplate: true,
      },
    },
    TRANSFORM: {
      codec: codecs.createTransform,
      modifiers: ["or", "replace"],
      tags: { CreateTransform: true },
    },
    TRIGGER: {
      codec: codecs.createTrigger,
      modifiers: ["constraint", "or", "replace"],
      tags: { CreateTrigger: true },
    },
    TYPE: {
      codec: codecs.createType,
      modifiers: [],
      tags: {
        CreateBaseType: true,
        CreateCompositeType: true,
        CreateEnumType: true,
        CreateRangeType: true,
        CreateShellType: true,
      },
    },
    USER: roles.create,
    VIEW: {
      codec: codecs.createView,
      // Rejected by the CREATE VIEW codec with a message naming them.
      modifiers: createViewModifiers,
      tags: { CreateView: true },
    },
  };
};

/**
 * A member of any statement type. Its codec's `encode` is a method, compared bivariantly, so
 * that the member of any tagged statement is one.
 */
interface AnyStatementMember {
  readonly codec: {
    decode(cursor: Cursor): Effect.Effect<Read<{ readonly _tag: string }>, unknown, unknown>;
    encode(value: { readonly _tag: string }): Effect.Effect<string, unknown, unknown>;
  };
  readonly modifiers: readonly string[];
  readonly tags: Readonly<Record<string, true>>;
}

/**
 * Builds one statement, without terminator, from a member record: it reads `CREATE`, the
 * modifiers of any member and a key, then runs that key's member from `CREATE`, so errors keep
 * their positions. There is no fallback: an unknown key is a committed error, and a value whose
 * `_tag` no member claims fails to encode. A tag claimed twice, or a key that is not one upper
 * case word, throws a `TypeError`.
 */
export const statementRule = (members: PostgresqlStatementMembers): Codec<Statement> => {
  const record = members as unknown as Readonly<Record<string, AnyStatementMember>>;
  // `COMMENT_ON` dispatches on `COMMENT`, `ALTER_<WORD>` keys on `ALTER <word>`,
  // `DECLARE_<WORD>` keys on `DECLARE EXTERNAL <word>` except `DECLARE_CURSOR` (every other
  // `DECLARE`), `DROP_<WORD>` keys on `DROP <word>` and
  // plain keys on `CREATE <word>`.
  const commentKey = "COMMENT_ON";
  const alterPrefix = "ALTER_";
  const declarePrefix = "DECLARE_";
  const dropPrefix = "DROP_";
  const leadingPrefix = "STATEMENT_";
  const prefixed = (key: string) =>
    key === commentKey ||
    key.startsWith(leadingPrefix) ||
    key.startsWith(alterPrefix) ||
    key.startsWith(declarePrefix) ||
    key.startsWith(dropPrefix);
  const keys = Object.keys(record).filter((key) => !prefixed(key));
  const wordsAfter = (prefix: string) =>
    Object.keys(record)
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  const alterKeys = wordsAfter(alterPrefix);
  const cursorKey = "DECLARE_CURSOR";
  const declareKeys = wordsAfter(declarePrefix).filter(
    (key) => `${declarePrefix}${key}` !== cursorKey,
  );
  // What may follow the name of a cursor; none is an external kind.
  const cursorWords = ["asensitive", "binary", "cursor", "insensitive", "no", "scroll"];
  const writers = new Map<string, AnyStatementMember["codec"]>();
  const modifiers = new Set<string>();
  for (const key of Object.keys(record)) {
    if (key !== commentKey && !/^(?:ALTER_|DECLARE_|DROP_|STATEMENT_)?[A-Z]+$/.test(key)) {
      // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a bad key is a bug in our grammar
      throw new TypeError(`statementRule requires one upper-case word as key, not "${key}"`);
    }
    const member = record[key]!;
    if (!prefixed(key)) {
      for (const modifier of member.modifiers) {
        modifiers.add(modifier);
      }
    }
    for (const tag of Object.keys(member.tags)) {
      // One codec may be the member of several keys, as `CREATE FUNCTION` and `CREATE PROCEDURE`.
      if (writers.has(tag) && writers.get(tag) !== member.codec) {
        // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a shared tag is a bug in our grammar
        throw new TypeError(`statementRule found ${tag} in two statement members`);
      }
      writers.set(tag, member.codec);
    }
  }
  const list = (items: readonly string[]) =>
    `${items.slice(0, -1).join(", ")}${items.length > 1 ? " or " : ""}${items.at(-1)} (other statements are not supported)`;
  const expected = list(keys);
  const expectedAlter = list(alterKeys);
  const expectedDeclare = list(declareKeys);
  /**
   * `DECLARE EXTERNAL <kind>`, another kind being rejected by name; any other `DECLARE` is a
   * cursor, one named `external` included.
   */
  const declaration = (start: Cursor, afterDeclare: Cursor) =>
    Effect.gen(function* () {
      const at = (yield* trivia.decode(afterDeclare)).next;
      const external = word(at);
      const kindAt =
        external?.word === "external" ? (yield* trivia.decode(external.next)).next : undefined;
      const kind = kindAt === undefined ? undefined : word(kindAt);
      if (kindAt === undefined || (kind !== undefined && cursorWords.includes(kind.word))) {
        return (yield* record[cursorKey]!.codec.decode(start)) as Read<Statement>;
      }
      if (kind === undefined) {
        return yield* Effect.fail(parseError(kindAt, expectedDeclare, true));
      }
      const key = `${declarePrefix}${kind.word.toUpperCase()}`;
      // `MATERIALIZED VIEW`, `FOREIGN TABLE` and `EVENT TRIGGER` are named in full.
      const second = ["event", "foreign", "materialized"].includes(kind.word)
        ? word((yield* trivia.decode(kind.next)).next)
        : undefined;
      // `FOREIGN` is a kind only as `FOREIGN DATA WRAPPER`; `FOREIGN TABLE` is named below.
      if (Object.hasOwn(record, key) && (kind.word !== "foreign" || second?.word === "data")) {
        return (yield* record[key]!.codec.decode(start)) as Read<Statement>;
      }
      const name = [kind.word, ...(second === undefined ? [] : [second.word])]
        .join(" ")
        .toUpperCase();
      return yield* Effect.fail(
        parseError(
          kindAt,
          `supported syntax (DECLARE EXTERNAL ${name} is not supported yet)`,
          true,
        ),
      );
    });
  return make<Statement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = (yield* trivia.decode(cursor)).next;
        const create = word(start);
        if (create?.word === "alter" && alterKeys.length > 0) {
          const after = (yield* trivia.decode(create.next)).next;
          const found = word(after);
          const key = found?.word.toUpperCase();
          const member =
            key === undefined || !Object.hasOwn(record, `${alterPrefix}${key}`)
              ? undefined
              : record[`${alterPrefix}${key}`];
          if (member === undefined) {
            return yield* Effect.fail(parseError(after, expectedAlter, true));
          }
          return (yield* member.codec.decode(start)) as Read<Statement>;
        }
        if (create?.word === "declare" && declareKeys.length > 0) {
          return yield* declaration(start, create.next);
        }
        // A query also starts with `VALUES`, `TABLE`, `WITH` or `(`.
        const query =
          create === undefined
            ? start.source[start.offset] === "("
            : ["table", "values", "with"].includes(create.word);
        const leading = `${leadingPrefix}${query ? "SELECT" : create?.word.toUpperCase()}`;
        if (Object.hasOwn(record, leading)) {
          return (yield* record[leading]!.codec.decode(start)) as Read<Statement>;
        }
        if (create?.word === "comment" && Object.hasOwn(record, commentKey)) {
          return (yield* record[commentKey]!.codec.decode(start)) as Read<Statement>;
        }
        if (create?.word === "drop") {
          const first = word((yield* trivia.decode(create.next)).next);
          const dropped = first?.word.toUpperCase();
          // `DROP MATERIALIZED VIEW`: the member keyed by `VIEW` lists the modifier.
          const second =
            first === undefined ? undefined : word((yield* trivia.decode(first.next)).next);
          const modified = `${dropPrefix}${second?.word.toUpperCase()}`;
          const key =
            first !== undefined &&
            Object.hasOwn(record, modified) &&
            record[modified]!.modifiers.includes(first.word)
              ? modified
              : `${dropPrefix}${dropped}`;
          if (Object.hasOwn(record, key)) {
            return (yield* record[key]!.codec.decode(start)) as Read<Statement>;
          }
        }
        if (create?.word !== "create") {
          const expected = alterKeys.length > 0 ? "CREATE or ALTER" : "CREATE";
          if (create === undefined) {
            return yield* Effect.fail(parseError(start, expected));
          }
          const object =
            create.word === "drop" ? word((yield* trivia.decode(create.next)).next) : undefined;
          const subject = [create.word, ...(object === undefined ? [] : [object.word])]
            .join(" ")
            .toUpperCase();
          return yield* Effect.fail(
            new UnsupportedStatementError(
              {
                committed: true,
                expected: [expected],
                offset: start.offset,
                source: start.source,
              },
              `The ${subject} statement`,
            ),
          );
        }
        let next = (yield* trivia.decode(create.next)).next;
        let found = word(next);
        while (found !== undefined && modifiers.has(found.word)) {
          next = (yield* trivia.decode(found.next)).next;
          found = word(next);
        }
        const key = found?.word.toUpperCase();
        const member = key === undefined || !Object.hasOwn(record, key) ? undefined : record[key];
        if (member === undefined) {
          return yield* Effect.fail(parseError(next, expected, true));
        }
        return (yield* member.codec.decode(start)) as Read<Statement>;
      }) as Effect.Effect<Read<Statement>, never>,
    encode: (value) => {
      const tag: unknown = (value as { readonly _tag?: unknown } | null)?._tag;
      const writer = typeof tag === "string" ? writers.get(tag) : undefined;
      return writer === undefined
        ? Effect.fail(new EncodeError({ message: `No statement member writes ${String(tag)}` }))
        : (writer.encode(value) as Effect.Effect<string, EncodeError>);
    },
  });
};

/**
 * Builds a schema document: statements separated by `;`, with an optional final `;` and empty
 * statements. Each statement is written followed by `;`, one per line.
 */
export const schemaRule = (statement: Codec<Statement>): Codec<readonly Statement[]> =>
  make<readonly Statement[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let next = (yield* trivia.decode(cursor)).next;
        const statements: Statement[] = [];
        const nodes: SourceNode[] = [];
        while (next.offset < next.source.length) {
          if (next.source[next.offset] === ";") {
            next = (yield* trivia.decode({ ...next, offset: next.offset + 1 })).next;
            continue;
          }
          const start = next.offset;
          const result = yield* statement.decode(next);
          next = (yield* trivia.decode(result.next)).next;
          statements.push(result.value);
          if (next.offset < next.source.length) {
            if (next.source[next.offset] !== ";") {
              return yield* Effect.fail(parseError(next, '";" between statements', true));
            }
            next = { ...next, offset: next.offset + 1 };
          }
          nodes.push({ children: result.nodes, end: next.offset, kind: result.value._tag, start });
          next = (yield* trivia.decode(next)).next;
        }
        return read(statements, next, nodes);
      }),
    encode: (statements) =>
      Effect.gen(function* () {
        if (!Array.isArray(statements)) {
          return yield* Effect.fail(new EncodeError({ message: "A schema is a statement list" }));
        }
        const parts: string[] = [];
        for (const value of statements as readonly Statement[]) {
          parts.push(`${yield* statement.encode(value)};`);
        }
        return parts.join("\n");
      }),
  });
