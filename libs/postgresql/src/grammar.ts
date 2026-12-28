import { lazy, taggedUnion } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { createAccessMethodRule, dropAccessMethodRule } from "./codecs/access-method.ts";
import type { CreateAccessMethod, DropAccessMethod } from "./codecs/access-method.ts";
import { alterForeignTableRule } from "./codecs/alter-foreign-table.ts";
import { alterFunctionRule } from "./codecs/alter-function.ts";
import { alterIndexRule } from "./codecs/alter-index.ts";
import { alterMaterializedViewRule } from "./codecs/alter-materialized-view.ts";
import type { AlterMaterializedViewStatement } from "./codecs/alter-materialized-view.ts";
import { alterSchemaRule } from "./codecs/alter-schema.ts";
import type { AlterSchema } from "./codecs/alter-schema.ts";
import { alterSequenceRule } from "./codecs/alter-sequence.ts";
import type { AlterSequence } from "./codecs/alter-sequence.ts";
import { alterSystemRule } from "./codecs/alter-system.ts";
import type { AlterSystem } from "./codecs/alter-system.ts";
import { alterTableMoveAllRule, alterTableRule } from "./codecs/alter-table.ts";
import type { AlterTable } from "./codecs/alter-table.ts";
import { alterTriggerRule } from "./codecs/alter-trigger.ts";
import type { AlterTrigger } from "./codecs/alter-trigger.ts";
import { alterViewRule } from "./codecs/alter-view.ts";
import type { AlterView } from "./codecs/alter-view.ts";
import { createCastRule, dropCastRule } from "./codecs/cast.ts";
import type { CreateCast, DropCast } from "./codecs/cast.ts";
import { commentOnRule } from "./codecs/comment.ts";
import type { CommentOn } from "./codecs/comment.ts";
import {
  alterConversionRule,
  createConversionRule,
  dropConversionRule,
} from "./codecs/conversion.ts";
import type { AlterConversion, CreateConversion, DropConversion } from "./codecs/conversion.ts";
import { copyRule } from "./codecs/copy.ts";
import type { CopyStatement } from "./codecs/copy.ts";
import { createAggregateRule } from "./codecs/create-aggregate.ts";
import type { CreateAggregate } from "./codecs/create-aggregate.ts";
import {
  alterCollationRule,
  createCollationRule,
  dropCollationRule,
} from "./codecs/create-collation.ts";
import type {
  AlterCollation,
  CreateCollationStatement,
  DropCollation,
} from "./codecs/create-collation.ts";
import { alterDomainRule, createDomainRule, dropDomainRule } from "./codecs/create-domain.ts";
import type { AlterDomain, CreateDomain, DropDomain } from "./codecs/create-domain.ts";
import { alterExtensionRule, createExtensionRule } from "./codecs/create-extension.ts";
import type { AlterExtension, CreateExtension } from "./codecs/create-extension.ts";
import type { CreateForeignTable, DropForeignTable } from "./codecs/create-foreign-table.ts";
import { createForeignTableRule, dropForeignTableRule } from "./codecs/create-foreign-table.ts";
import { createFunctionRule } from "./codecs/create-function.ts";
import type { CreateFunction } from "./codecs/create-function.ts";
import { createIndexRule, indexTermRule } from "./codecs/create-index.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import { createSchemaRule } from "./codecs/create-schema.ts";
import type { CreateSchema } from "./codecs/create-schema.ts";
import { createSequenceRule } from "./codecs/create-sequence.ts";
import type { CreateSequence } from "./codecs/create-sequence.ts";
import {
  columnConstraintRule,
  postgresqlColumnConstraintMembers,
} from "./codecs/create-table/column-constraints.ts";
import type { PostgresqlColumnConstraintMembers } from "./codecs/create-table/column-constraints.ts";
import { createTableAsRule } from "./codecs/create-table/create-table-as.ts";
import {
  columnDefinitionRule,
  createTableRule,
  temporaryTableRule,
} from "./codecs/create-table/create-table.ts";
import { partitionBoundRule } from "./codecs/create-table/partition-bound.ts";
import {
  postgresqlTableConstraintMembers,
  tableConstraintRule,
} from "./codecs/create-table/table-constraints.ts";
import type { PostgresqlTableConstraintMembers } from "./codecs/create-table/table-constraints.ts";
import type {
  ColumnConstraint,
  ColumnDefinition,
  CreateTable,
  CreateTableAs,
  CreateTemporaryTable,
  TableConstraint,
} from "./codecs/create-table/types.ts";
import { createTriggerRule } from "./codecs/create-trigger.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import { alterTypeRule, createTypeRule } from "./codecs/create-type.ts";
import type { AlterType, CreateType } from "./codecs/create-type.ts";
import { createViewRule } from "./codecs/create-view.ts";
import type { CreateView } from "./codecs/create-view.ts";
import { closeCursorRule, declareCursorRule, fetchRule } from "./codecs/cursor.ts";
import type { CloseStatement, DeclareCursor, Fetch } from "./codecs/cursor.ts";
import { deleteRule, returningRule, truncateRule, updateRule } from "./codecs/data-statements.ts";
import type { Delete, Truncate, Update } from "./codecs/data-statements.ts";
import { alterDatabaseRule, createDatabaseRule, dropDatabaseRule } from "./codecs/database.ts";
import type { AlterDatabaseStatement, CreateDatabase, DropDatabase } from "./codecs/database.ts";
import {
  declareExternalDatabaseRule,
  declareExternalExtensionRule,
  declareExternalForeignDataWrapperRule,
  declareExternalFunctionRule,
  declareExternalPublicationRule,
  declareExternalRoleRule,
  declareExternalServerRule,
  declareExternalTableRule,
  declareExternalTablespaceRule,
  declareExternalTypeRule,
} from "./codecs/declare-external.ts";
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
} from "./codecs/declare-external.ts";
import { alterDefaultPrivilegesRule } from "./codecs/default-privileges.ts";
import type { AlterDefaultPrivileges } from "./codecs/default-privileges.ts";
import {
  dropExtensionRule,
  dropFunctionRule,
  dropIndexRule,
  dropSchemaRule,
  dropSequenceRule,
  dropTriggerRule,
  dropTypeRule,
  dropViewRule,
} from "./codecs/drop-objects.ts";
import type {
  DropExtension,
  DropFunction,
  DropIndex,
  DropSchema,
  DropSequence,
  DropTrigger,
  DropType,
  DropView,
} from "./codecs/drop-objects.ts";
import { dropTableRule } from "./codecs/drop-table.ts";
import type { DropTable } from "./codecs/drop-table.ts";
import {
  alterEventTriggerRule,
  createEventTriggerRule,
  dropEventTriggerRule,
} from "./codecs/event-trigger.ts";
import type {
  AlterEventTrigger,
  CreateEventTrigger,
  DropEventTrigger,
} from "./codecs/event-trigger.ts";
import { explainRule } from "./codecs/explain.ts";
import type { Explain } from "./codecs/explain.ts";
import { expressionFamily } from "./codecs/expression/expression-family.ts";
import type { ExpressionFamily } from "./codecs/expression/expression-family.ts";
import {
  postgresqlExpressionMembers,
  withoutSubqueries,
} from "./codecs/expression/postgresql-members.ts";
import { precedence } from "./codecs/expression/precedence.ts";
import type { Expression } from "./codecs/expression/types.ts";
import {
  alterForeignDataWrapperRule,
  alterServerRule,
  alterUserMappingRule,
  createForeignDataWrapperRule,
  createServerRule,
  createUserMappingRule,
  dropForeignDataWrapperRule,
  dropServerRule,
  dropUserMappingRule,
} from "./codecs/foreign-data.ts";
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
} from "./codecs/foreign-data.ts";
import {
  grantPrivilegesRule,
  grantRoleRule,
  revokePrivilegesRule,
  revokeRoleRule,
} from "./codecs/grant.ts";
import type { GrantPrivileges, GrantRole, RevokePrivileges, RevokeRole } from "./codecs/grant.ts";
import type { ImportForeignSchema } from "./codecs/import-foreign-schema.ts";
import { importForeignSchemaRule } from "./codecs/import-foreign-schema.ts";
import { alterLanguageRule, createLanguageRule, dropLanguageRule } from "./codecs/language.ts";
import type { AlterLanguage, CreateLanguage, DropLanguage } from "./codecs/language.ts";
import { alterLargeObjectRule } from "./codecs/large-object.ts";
import type { AlterLargeObject } from "./codecs/large-object.ts";
import { postgresNames } from "./codecs/lexical.ts";
import type { PostgresNames } from "./codecs/lexical.ts";
import {
  analyzeRule,
  checkpointRule,
  clusterRule,
  reindexRule,
  vacuumRule,
} from "./codecs/maintenance.ts";
import type { Analyze, Checkpoint, Cluster, Reindex, Vacuum } from "./codecs/maintenance.ts";
import { mergeRule } from "./codecs/merge.ts";
import type { Merge } from "./codecs/merge.ts";
import {
  alterOperatorClassRule,
  createOperatorClassRule,
  createOperatorFamilyRule,
  dropOperatorClassRule,
  operatorKinds,
  operatorWords,
} from "./codecs/operator-class.ts";
import type {
  AlterOperatorClass,
  CreateOperatorClass,
  CreateOperatorFamily,
  DropOperatorClass,
} from "./codecs/operator-class.ts";
import { alterOperatorRule, createOperatorRule, dropOperatorRule } from "./codecs/operator.ts";
import type { AlterOperator, CreateOperator, DropOperator } from "./codecs/operator.ts";
import { dropOwnedRule, reassignOwnedRule } from "./codecs/owned.ts";
import type { DropOwned, ReassignOwned } from "./codecs/owned.ts";
import { alterPolicyRule, createPolicyRule, dropPolicyRule } from "./codecs/policy.ts";
import type { AlterPolicy, CreatePolicy, DropPolicy } from "./codecs/policy.ts";
import { deallocateRule, executeRule } from "./codecs/prepared.ts";
import type { DeallocateStatement, Execute } from "./codecs/prepared.ts";
import {
  alterPublicationRule,
  createPublicationRule,
  dropPublicationRule,
} from "./codecs/publication.ts";
import type { AlterPublication, CreatePublication, DropPublication } from "./codecs/publication.ts";
import { fromItemRule, tableReferenceRule } from "./codecs/query/from.ts";
import { queryRule } from "./codecs/query/query.ts";
import { bareLabelRule, resultColumnRule } from "./codecs/query/result-columns.ts";
import type { CteWrite, Query, TableExpression } from "./codecs/query/types.ts";
import { placed } from "./codecs/query/with-placement.ts";
import { withRule } from "./codecs/query/with.ts";
import { refreshMaterializedViewRule } from "./codecs/refresh-materialized-view.ts";
import type { RefreshMaterializedView } from "./codecs/refresh-materialized-view.ts";
import { alterRoleRule, createRoleRule, dropRoleRule } from "./codecs/role.ts";
import type { AlterRoleStatement, CreateRole, DropRole } from "./codecs/role.ts";
import { callRule, doRule } from "./codecs/routine-calls.ts";
import type { Call, Do } from "./codecs/routine-calls.ts";
import { alterRuleRule, createRuleRule, dropRuleRule } from "./codecs/rule.ts";
import type { AlterRuleRename, CreateRule, DropRule } from "./codecs/rule.ts";
import {
  postgresqlStatementMembers,
  preparableRule,
  schemaRule,
  statementRule,
} from "./codecs/schema.ts";
import type { PostgresqlStatementMembers, Statement } from "./codecs/schema.ts";
import { securityLabelRule } from "./codecs/security-label.ts";
import type { SecurityLabel } from "./codecs/security-label.ts";
import {
  discardRule,
  listenRule,
  loadRule,
  notifyRule,
  unlistenRule,
} from "./codecs/session-commands.ts";
import type { Discard, Listen, Load, Notify, Unlisten } from "./codecs/session-commands.ts";
import {
  insertRule,
  lockTableRule,
  prepareRule,
  queryStatementRule,
  sequencePositionCopyRule,
} from "./codecs/session-data.ts";
import type { Insert, LockTable, Prepare, SequencePositionCopy } from "./codecs/session-data.ts";
import { resetSettingRule, setSettingRule, showSettingRule } from "./codecs/session-setting.ts";
import type {
  ResetSettingStatement,
  SetSettingStatement,
  ShowSettingStatement,
} from "./codecs/session-setting.ts";
import {
  alterStatisticsRule,
  createStatisticsRule,
  dropStatisticsRule,
} from "./codecs/statistics.ts";
import type { AlterStatistics, CreateStatistics, DropStatistics } from "./codecs/statistics.ts";
import {
  alterSubscriptionRule,
  createSubscriptionRule,
  dropSubscriptionRule,
} from "./codecs/subscription.ts";
import type {
  AlterSubscription,
  CreateSubscription,
  DropSubscription,
} from "./codecs/subscription.ts";
import {
  alterTablespaceRule,
  createTablespaceRule,
  dropTablespaceRule,
} from "./codecs/tablespace.ts";
import type {
  AlterTablespaceStatement,
  CreateTablespace,
  DropTablespace,
} from "./codecs/tablespace.ts";
import {
  alterTextSearchRule,
  createTextSearchRule,
  dropTextSearchRule,
} from "./codecs/text-search.ts";
import type { AlterTextSearch, CreateTextSearch, DropTextSearch } from "./codecs/text-search.ts";
import {
  beginRule,
  commitRule,
  prepareTransactionRule,
  releaseRule,
  rollbackRule,
  savepointRule,
  setTransactionRule,
} from "./codecs/transaction.ts";
import type {
  Begin,
  CommitStatement,
  PrepareTransaction,
  Release,
  RollbackStatement,
  Savepoint,
  SetTransactionStatement,
} from "./codecs/transaction.ts";
import { createTransformRule, dropTransformRule } from "./codecs/transform.ts";
import type { CreateTransform, DropTransform } from "./codecs/transform.ts";
import { typeName as typeNameRule } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { copyLexicon, freezeLexicon, postgresLexicon } from "./lexer/lexicon.ts";
import type { PostgresLexicon } from "./lexer/lexicon.ts";

/** The codecs of one PostgreSQL grammar. Each `postgresqlGrammar()` call builds its own. */
export interface PostgresqlGrammar {
  /** `ALTER TYPE [schema.]name` with `ADD VALUE`, `RENAME TO` or `RENAME VALUE`. */
  /** `ALTER COLLATION [schema.]name` with one action. */
  readonly alterCollation: Codec<AlterCollation>;
  /** `ALTER CONVERSION [schema.]name` with `RENAME TO`, `OWNER TO` or `SET SCHEMA`. */
  readonly alterConversion: Codec<AlterConversion>;
  /** `GRANT role, … TO role_spec, … [WITH …] [GRANTED BY …]`. */
  readonly alterDatabase: Codec<AlterDatabaseStatement>;
  /** `ALTER DEFAULT PRIVILEGES [FOR ROLE …] [IN SCHEMA …] GRANT | REVOKE …`. */
  readonly alterDefaultPrivileges: Codec<AlterDefaultPrivileges>;
  /** `ALTER DOMAIN [schema.]name` with one action. */
  readonly alterDomain: Codec<AlterDomain>;
  /** `ALTER EVENT TRIGGER name` with `DISABLE`, `ENABLE`, `OWNER TO` or `RENAME TO`. */
  readonly alterEventTrigger: Codec<AlterEventTrigger>;
  readonly alterExtension: Codec<AlterExtension>;
  /** `ALTER FOREIGN DATA WRAPPER name`: its functions, `OPTIONS`, `OWNER TO` and `RENAME TO`. */
  readonly alterForeignDataWrapper: Codec<AlterForeignDataWrapperStatement>;
  /** `ALTER FOREIGN TABLE`: the `ALTER TABLE` node with `foreign`. */
  readonly alterForeignTable: Codec<AlterTable>;
  readonly alterLanguage: Codec<AlterLanguage>;
  readonly alterLargeObject: Codec<AlterLargeObject>;
  /** `ALTER MATERIALIZED VIEW`: its actions, `DEPENDS ON EXTENSION` and `ALL IN TABLESPACE`. */
  readonly alterMaterializedView: Codec<AlterMaterializedViewStatement>;
  /** `ALTER OPERATOR name (left, right)` with `SET (…)`, `SET SCHEMA` or `OWNER TO`. */
  readonly alterOperator: Codec<AlterOperator | AlterOperatorClass>;
  /** `ALTER POLICY name ON table` with `RENAME TO` or `[TO …] [USING (…)] [WITH CHECK (…)]`. */
  readonly alterPolicy: Codec<AlterPolicy>;
  readonly alterPublication: Codec<AlterPublication>;
  /** `ALTER USER MAPPING FOR role SERVER s OPTIONS (…)`. */
  /** `ALTER ROLE | USER | GROUP`. */
  readonly alterRole: Codec<AlterRoleStatement>;
  /** `ALTER RULE name ON table RENAME TO new`. */
  readonly alterRule: Codec<AlterRuleRename>;
  /** `ALTER SCHEMA name` with `RENAME TO` or `OWNER TO`. */
  readonly alterSchema: Codec<AlterSchema>;
  /** `ALTER SEQUENCE [schema.]name` with `OWNED BY`, `RENAME TO` or options. */
  readonly alterSequence: Codec<AlterSequence>;
  /** `ALTER SERVER name`: `VERSION`, `OPTIONS`, `OWNER TO` and `RENAME TO`. */
  readonly alterServer: Codec<AlterServerStatement>;
  /** `ALTER STATISTICS name` with `OWNER TO`, `RENAME TO`, `SET SCHEMA` or `SET STATISTICS`. */
  readonly alterStatistics: Codec<AlterStatistics>;
  readonly alterSubscription: Codec<AlterSubscription>;
  readonly alterSystem: Codec<AlterSystem>;
  /** `ALTER TABLE [ONLY] [schema.]name action`, with one action. */
  readonly alterTable: Codec<AlterTable>;
  readonly alterTablespace: Codec<AlterTablespaceStatement>;
  /** `ALTER TEXT SEARCH PARSER | TEMPLATE | DICTIONARY name` with one action. */
  readonly alterTextSearch: Codec<AlterTextSearch>;
  readonly alterTrigger: Codec<AlterTrigger>;
  readonly alterType: Codec<AlterType>;
  readonly alterUserMapping: Codec<AlterUserMapping>;
  /** `ALTER VIEW [IF EXISTS] [schema.]name action`, with one action. */
  readonly alterView: Codec<AlterView>;
  readonly analyze: Codec<Analyze>;
  /** `BEGIN`. */
  readonly begin: Codec<Begin>;
  readonly call: Codec<Call>;
  readonly checkpoint: Codec<Checkpoint>;
  /** One column constraint, with its optional `CONSTRAINT name`. */
  readonly closeCursor: Codec<CloseStatement>;
  readonly cluster: Codec<Cluster>;
  readonly columnConstraint: Codec<ColumnConstraint>;
  /** The column constraint forms, by `_tag`. A frozen record. */
  readonly columnConstraints: PostgresqlColumnConstraintMembers;
  /** `name type [COLLATE collation] [constraint …]`. */
  readonly columnDefinition: Codec<ColumnDefinition>;
  /** `COMMENT ON target IS string`: the syntax of ADR 0029 Decision 1. */
  readonly commentOn: Codec<CommentOn>;
  /** `COMMIT`. */
  readonly commit: Codec<CommitStatement>;
  /** `COPY … FROM` and `COPY … TO`. */
  readonly copy: Codec<CopyStatement>;
  readonly createAccessMethod: Codec<CreateAccessMethod>;
  /**
   * `CREATE [OR REPLACE] FUNCTION [schema.]name (arguments) [RETURNS …] option …`: the syntax
   * of ADR 0023 Decision 3, with the body kept raw.
   */
  readonly createAggregate: Codec<CreateAggregate>;
  /** `CREATE CAST (source AS target) WITH FUNCTION f | WITHOUT FUNCTION | WITH INOUT [AS …]`. */
  readonly createCast: Codec<CreateCast>;
  /** `CREATE COLLATION [IF NOT EXISTS] name (options)` or `FROM existing`. */
  readonly createCollation: Codec<CreateCollationStatement>;
  /** `CREATE DOMAIN [schema.]name [AS] type [COLLATE c] [DEFAULT e] [constraint …]`. */
  /** `CREATE [DEFAULT] CONVERSION [schema.]name FOR 'source' TO 'destination' FROM function`. */
  readonly createConversion: Codec<CreateConversion>;
  readonly createDatabase: Codec<CreateDatabase>;
  readonly createDomain: Codec<CreateDomain>;
  /** `CREATE EVENT TRIGGER name ON event [WHEN …] EXECUTE FUNCTION f()`. */
  readonly createEventTrigger: Codec<CreateEventTrigger>;
  /** `CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA schema] [VERSION version]`. */
  readonly createExtension: Codec<CreateExtension>;
  /** `CREATE FOREIGN DATA WRAPPER name [HANDLER h | NO HANDLER] [VALIDATOR v | NO VALIDATOR] [OPTIONS (…)]`. */
  readonly createForeignDataWrapper: Codec<CreateForeignDataWrapper>;
  readonly createForeignTable: Codec<CreateForeignTable>;
  readonly createFunction: Codec<CreateFunction>;
  /**
   * `CREATE [UNIQUE] INDEX [IF NOT EXISTS] name ON [schema.]table ( term [, …] )
   * [WHERE predicate]`.
   */
  readonly createIndex: Codec<CreateIndex>;
  readonly createLanguage: Codec<CreateLanguage>;
  /** `CREATE OPERATOR name (FUNCTION = f, LEFTARG = t, …)`. */
  readonly createOperator: Codec<CreateOperator | CreateOperatorClass | CreateOperatorFamily>;
  /** `CREATE POLICY name ON table [AS …] [FOR …] [TO …] [USING (…)] [WITH CHECK (…)]`. */
  readonly createPolicy: Codec<CreatePolicy>;
  readonly createPublication: Codec<CreatePublication>;
  /** `CREATE USER MAPPING [IF NOT EXISTS] FOR role SERVER s [OPTIONS (…)]`. */
  /** `CREATE ROLE | USER | GROUP name [[WITH] option …]`. */
  readonly createRole: Codec<CreateRole>;
  /** `CREATE [OR REPLACE] RULE name AS ON event TO table …`. */
  readonly createRule: Codec<CreateRule>;
  /** `CREATE SCHEMA [IF NOT EXISTS] name`. */
  readonly createSchema: Codec<CreateSchema>;
  /** `CREATE SEQUENCE [IF NOT EXISTS] [schema.]name [option …]`. */
  readonly createSequence: Codec<CreateSequence>;
  /** `CREATE SERVER [IF NOT EXISTS] name [TYPE 't'] [VERSION 'v'] FOREIGN DATA WRAPPER w [OPTIONS (…)]`. */
  readonly createServer: Codec<CreateServer>;
  /** `CREATE STATISTICS [IF NOT EXISTS] [name] [(kinds)] ON terms FROM table`. */
  readonly createStatistics: Codec<CreateStatistics>;
  readonly createSubscription: Codec<CreateSubscription>;
  /** `CREATE TABLE [IF NOT EXISTS] [schema.]name ( element [, …] )`. */
  readonly createTable: Codec<CreateTable>;
  /** `CREATE TABLE … AS query` and `AS EXECUTE`, with their options. */
  readonly createTableAs: Codec<CreateTableAs>;
  readonly createTablespace: Codec<CreateTablespace>;
  /** `CREATE TEMPORARY | TEMP TABLE … [ON COMMIT DROP]`. */
  readonly createTemporaryTable: Codec<CreateTemporaryTable>;
  /** `CREATE TEXT SEARCH PARSER | TEMPLATE | DICTIONARY name (parameters)`. */
  readonly createTextSearch: Codec<CreateTextSearch>;
  readonly createTransform: Codec<CreateTransform>;
  readonly createTrigger: Codec<CreateTrigger>;
  /** `CREATE TYPE [schema.]name AS ENUM ( [ 'label' [, …] ] )`. */
  readonly createType: Codec<CreateType>;
  readonly createUserMapping: Codec<CreateUserMapping>;
  /** `CREATE VIEW [schema.]name [(column [, …])] AS query`. */
  readonly createView: Codec<CreateView>;
  /** `DECLARE EXTERNAL PUBLICATION name`. */
  readonly deallocate: Codec<DeallocateStatement>;
  readonly declareCursor: Codec<DeclareCursor>;
  readonly declareExternalDatabase: Codec<DeclareExternalDatabase>;
  /** `DECLARE EXTERNAL EXTENSION name [WITH] SCHEMA schema [VERSION version]`. */
  readonly declareExternalExtension: Codec<DeclareExternalExtension>;
  /** `DECLARE EXTERNAL FOREIGN DATA WRAPPER name`. */
  readonly declareExternalForeignDataWrapper: Codec<DeclareExternalForeignDataWrapper>;
  /** `DECLARE EXTERNAL FUNCTION [schema.]name (arguments) RETURNS …`. */
  readonly declareExternalFunction: Codec<DeclareExternalFunction>;
  readonly declareExternalPublication: Codec<DeclareExternalPublication>;
  readonly declareExternalRole: Codec<DeclareExternalRole>;
  /** `DECLARE EXTERNAL SERVER name`. */
  readonly declareExternalServer: Codec<DeclareExternalServer>;
  /** `DECLARE EXTERNAL TABLE [schema.]name ( [element, …] )`. */
  readonly declareExternalTable: Codec<DeclareExternalTable>;
  readonly declareExternalTablespace: Codec<DeclareExternalTablespace>;
  /** `DECLARE EXTERNAL TYPE schema.name AS ENUM ( [ 'label' [, …] ] )`. */
  readonly declareExternalType: Codec<DeclareExternalType>;
  /**
   * The restricted expression (`b_expr`) that column `DEFAULT` reads: `AND`, `OR`, `NOT`, `IS`,
   * `IN`, `BETWEEN`, `LIKE` and `COLLATE` need parentheses, so `1 NOT NULL` stops before
   * `NOT NULL`. Its encoder parenthesizes any node outside `b_expr`. It rejects subqueries, as
   * PostgreSQL does in `DEFAULT`.
   */
  readonly defaultExpression: Codec<Expression>;
  /** `DELETE FROM [ONLY] [schema.]name [[AS] alias] [USING item] [WHERE condition]`. */
  readonly deleteStatement: Codec<Delete>;
  readonly discard: Codec<Discard>;
  readonly doStatement: Codec<Do>;
  readonly dropAccessMethod: Codec<DropAccessMethod>;
  /** `DROP CAST [IF EXISTS] (source AS target) [CASCADE | RESTRICT]`. */
  readonly dropCast: Codec<DropCast>;
  /** `DROP COLLATION [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
  readonly dropCollation: Codec<DropCollation>;
  /** `DROP CONVERSION [IF EXISTS] [schema.]name [CASCADE | RESTRICT]`. */
  readonly dropConversion: Codec<DropConversion>;
  readonly dropDatabase: Codec<DropDatabase>;
  /** `DROP DOMAIN [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
  readonly dropDomain: Codec<DropDomain>;
  /** `DROP EVENT TRIGGER [IF EXISTS] name [CASCADE | RESTRICT]`. */
  readonly dropEventTrigger: Codec<DropEventTrigger>;
  /** `DROP EXTENSION name`. */
  readonly dropExtension: Codec<DropExtension>;
  /** `DROP FOREIGN DATA WRAPPER [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
  readonly dropForeignDataWrapper: Codec<DropForeignDataWrapper>;
  readonly dropForeignTable: Codec<DropForeignTable>;
  /** `DROP FUNCTION [schema.]name(types) [, …] RESTRICT`. */
  readonly dropFunction: Codec<DropFunction>;
  /** `DROP INDEX [CONCURRENTLY] [schema.]name`. */
  readonly dropIndex: Codec<DropIndex>;
  readonly dropLanguage: Codec<DropLanguage>;
  /** `DROP OPERATOR [IF EXISTS] name (left, right) [, …] [CASCADE | RESTRICT]`. */
  readonly dropOperator: Codec<DropOperator | DropOperatorClass>;
  /** `DROP OWNED BY … [CASCADE | RESTRICT]`. */
  readonly dropOwned: Codec<DropOwned>;
  /** `DROP POLICY [IF EXISTS] name ON [schema.]table [CASCADE | RESTRICT]`. */
  readonly dropPolicy: Codec<DropPolicy>;
  readonly dropPublication: Codec<DropPublication>;
  /** `DROP USER MAPPING [IF EXISTS] FOR role SERVER s`. */
  /** `DROP ROLE | USER | GROUP [IF EXISTS] name, …`. */
  readonly dropRole: Codec<DropRole>;
  /** `DROP RULE [IF EXISTS] name ON [schema.]table [CASCADE | RESTRICT]`. */
  readonly dropRule: Codec<DropRule>;
  /** `DROP SCHEMA`. */
  readonly dropSchema: Codec<DropSchema>;
  /** `DROP SEQUENCE [schema.]name [, …] RESTRICT`. */
  readonly dropSequence: Codec<DropSequence>;
  /** `DROP SERVER [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
  readonly dropServer: Codec<DropServer>;
  /** `DROP STATISTICS [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
  readonly dropStatistics: Codec<DropStatistics>;
  readonly dropSubscription: Codec<DropSubscription>;
  /** `DROP TABLE [schema.]name [, …]`. */
  readonly dropTable: Codec<DropTable>;
  readonly dropTablespace: Codec<DropTablespace>;
  /** `DROP TEXT SEARCH PARSER | TEMPLATE | DICTIONARY [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
  readonly dropTextSearch: Codec<DropTextSearch>;
  readonly dropTransform: Codec<DropTransform>;
  readonly dropTrigger: Codec<DropTrigger>;
  /** `DROP TYPE [schema.]name`. */
  readonly dropType: Codec<DropType>;
  readonly dropUserMapping: Codec<DropUserMapping>;
  /** `DROP [MATERIALIZED] VIEW [schema.]name`. */
  readonly dropView: Codec<DropView>;
  /** The full expression of ADR 0003 Decision 4, subqueries included. */
  readonly execute: Codec<Execute>;
  /** `EXPLAIN [(option, …)] statement`, and the legacy `ANALYZE` and `VERBOSE` words. */
  readonly explain: Codec<Explain>;
  readonly expression: Codec<Expression>;
  readonly fetch: Codec<Fetch>;
  readonly grantPrivileges: Codec<GrantPrivileges>;
  readonly grantRole: Codec<GrantRole>;
  readonly importForeignSchema: Codec<ImportForeignSchema>;
  /** `INSERT INTO [schema.]name [(columns)] query | VALUES … | DEFAULT VALUES [ON CONFLICT …]`. */
  readonly insert: Codec<Insert>;
  /** A frozen copy of the grammar's key words. */
  readonly lexicon: PostgresLexicon;
  readonly listen: Codec<Listen>;
  readonly load: Codec<Load>;
  /** `LOCK TABLE [schema.]name IN ACCESS EXCLUSIVE MODE`. */
  readonly lockTable: Codec<LockTable>;
  /** `MERGE INTO target USING source ON condition when … [RETURNING …]`. */
  readonly merge: Codec<Merge>;
  readonly names: PostgresNames;
  readonly notify: Codec<Notify>;
  readonly prepare: Codec<Prepare>;
  readonly prepareTransaction: Codec<PrepareTransaction>;
  /**
   * The query of ADR 0003 Decision 4, used by views and statements: SELECT cores, `VALUES`,
   * `TABLE`, joins, set operators, then `ORDER BY`, `LIMIT` and `OFFSET`. It reads expressions, whose subqueries read it back.
   */
  readonly query: Codec<Query>;
  /** `REASSIGN OWNED BY … TO …`. */
  readonly reassignOwned: Codec<ReassignOwned>;
  /** `REFRESH MATERIALIZED VIEW [CONCURRENTLY] [schema.]name [WITH [NO] DATA]`. */
  readonly refreshMaterializedView: Codec<RefreshMaterializedView>;
  readonly reindex: Codec<Reindex>;
  readonly release: Codec<Release>;
  /** `RESET` of a setting, of the role or of the session user. */
  readonly resetSetting: Codec<ResetSettingStatement>;
  /** `REVOKE [… OPTION FOR] role, … FROM role_spec, … [GRANTED BY …] [CASCADE | RESTRICT]`. */
  readonly revokePrivileges: Codec<RevokePrivileges>;
  readonly revokeRole: Codec<RevokeRole>;
  readonly rollback: Codec<RollbackStatement>;
  readonly savepoint: Codec<Savepoint>;
  /** A schema document: statements separated by `;`, with empty statements allowed. */
  readonly schema: Codec<readonly Statement[]>;
  /** The identity position copy, `SELECT setval(…) FROM sequence`. */
  readonly securityLabel: Codec<SecurityLabel>;
  readonly sequencePositionCopy: Codec<SequencePositionCopy>;
  /** `SET` of a setting, of the role or of the session user; no transaction form. */
  readonly setSetting: Codec<SetSettingStatement>;
  readonly setTransaction: Codec<SetTransactionStatement>;
  readonly showSetting: Codec<ShowSettingStatement>;
  /** One statement without terminator, dispatched on the key word after `CREATE`. */
  readonly statement: Codec<Statement>;
  /** The statement kinds, by key word. A frozen record. */
  readonly statements: PostgresqlStatementMembers;
  /** One table constraint, with its optional `CONSTRAINT name`. */
  readonly tableConstraint: Codec<TableConstraint>;
  /** The table constraint forms, by `_tag`. A frozen record. */
  readonly tableConstraints: PostgresqlTableConstraintMembers;
  /** `TRUNCATE [TABLE] [schema.]name, …`. */
  readonly truncate: Codec<Truncate>;
  readonly typeName: Codec<TypeName>;
  readonly unlisten: Codec<Unlisten>;
  /** `UPDATE [ONLY] [schema.]name [[AS] alias] SET … [FROM item] [WHERE condition]`. */
  readonly update: Codec<Update>;
  readonly vacuum: Codec<Vacuum>;
}

/** The factories an assembly calls. Internal: tests instrument them; there is no override. */
export interface PostgresqlGrammarRules {
  readonly expressionFamily: typeof expressionFamily;
  readonly expressionMembers: typeof postgresqlExpressionMembers;
  readonly postgresNames: typeof postgresNames;
  readonly query: typeof queryRule;
  readonly typeName: typeof typeNameRule;
}

export const postgresqlGrammarRules: PostgresqlGrammarRules = Object.freeze({
  expressionFamily,
  expressionMembers: postgresqlExpressionMembers,
  postgresNames,
  query: queryRule,
  typeName: typeNameRule,
});

/**
 * Assembles a grammar from its factories: the composition root of the dialect. It copies the
 * lexicon, builds the names and the type name once, then the expression and the query. The
 * expression's self-reference and the expression ↔ query knot are tied once here with `lazy`;
 * decoding and encoding build nothing.
 */
export const assemblePostgresqlGrammar = (rules: PostgresqlGrammarRules): PostgresqlGrammar => {
  const lexicon = copyLexicon(postgresLexicon);
  const names = rules.postgresNames(lexicon);
  const type = rules.typeName();
  const expression: Codec<Expression> = lazy(() => family.expression);
  // The expression ↔ query knot: subquery members read the query through this reference, tied
  // here once; the query takes the expression as a parameter.
  const subquery: Codec<Query> = lazy(() => query);
  const lexical = { columnNameKeywords: lexicon.columnName, names, typeName: type };
  const family: ExpressionFamily<Expression> = rules.expressionFamily({
    expression,
    members: (context) => rules.expressionMembers(context, lexical, subquery),
  });
  const write: Codec<CteWrite> = lazy(() => cteWrite);
  const bExpression = family.defaultExpression;
  const primary = family.at(precedence.primary);
  const query = rules.query({
    bExpression,
    expression,
    lexicon,
    names,
    primary,
    typeName: type,
    write,
  });
  // Statements: each member record is built once, a plain record inside the assembly. PostgreSQL
  // forbids subqueries outside views, so every DDL position reads a guarded expression.
  const checkExpression = withoutSubqueries(expression, "CHECK constraints");
  const defaultExpression = withoutSubqueries(family.defaultExpression, "DEFAULT expressions");
  const indexExpression = withoutSubqueries(expression, "index expressions");
  const indexPredicate = withoutSubqueries(expression, "index predicates");
  const constraintLexical = {
    checkExpression,
    defaultExpression,
    generatedExpression: withoutSubqueries(expression, "generated column expressions"),
    indexPredicate,
    indexTerm: indexTermRule({ expression: indexExpression, names }),
    names,
  };
  const columnConstraints = Object.freeze(postgresqlColumnConstraintMembers(constraintLexical));
  const columnConstraint = columnConstraintRule(columnConstraints, names);
  const tableConstraints = Object.freeze(postgresqlTableConstraintMembers(constraintLexical));
  const tableConstraint = tableConstraintRule(tableConstraints, names);
  const columnDefinition = columnDefinitionRule({ columnConstraint, names, typeName: type });
  const createSequence = createSequenceRule({ names, typeName: type });
  const partitionBound = partitionBoundRule(withoutSubqueries(expression, "partition bounds"));
  const createTable = createTableRule({
    columnConstraint,
    columnDefinition,
    indexTerm: constraintLexical.indexTerm,
    names,
    partitionBound,
    tableConstraint,
  });
  const foreignColumnDefinition = columnDefinitionRule({
    columnConstraint,
    foreign: true,
    names,
    typeName: type,
  });
  const createForeignTable = createForeignTableRule({
    columnConstraint,
    columnDefinition: foreignColumnDefinition,
    indexTerm: constraintLexical.indexTerm,
    names,
    partitionBound,
    tableConstraint,
  });
  const createTableAs = placed(createTableAsRule({ expression, names, query }));
  const createTemporaryTable = temporaryTableRule(
    {
      columnConstraint,
      columnDefinition,
      indexTerm: constraintLexical.indexTerm,
      names,
      partitionBound,
      tableConstraint,
    },
    createTable,
  );
  const begin = beginRule();
  const commit = commitRule();
  const prepareTransaction = prepareTransactionRule();
  const release = releaseRule(names);
  const rollback = rollbackRule(names);
  const savepoint = savepointRule(names);
  const setTransaction = setTransactionRule(names);
  const bareLabel = bareLabelRule(lexicon);
  const returning = returningRule({
    names,
    output: resultColumnRule({ bareLabel, expression, names }),
  });
  const withClause = withRule({ expression, names, query, write });
  const plainInsert = insertRule({
    expression,
    names,
    query,
    returning,
    term: indexTermRule({ expression: indexExpression, names }),
    withClause,
  });
  const dataRules = {
    expression,
    from: fromItemRule(
      { bExpression, expression, names, primary, query: () => query, typeName: type },
      tableReferenceRule({ expression, names }),
    ),
    names,
    returning,
    withClause,
  };
  // The RETURNING list of MERGE reads `merge_action()`, its subqueries included, so it has its
  // own expression and query.
  const mergeOutput: Codec<Expression> = lazy(() => mergeFamily.expression);
  const mergeSubquery: Codec<Query> = lazy(() => mergeQuery);
  const mergeFamily: ExpressionFamily<Expression> = rules.expressionFamily({
    expression: mergeOutput,
    members: (context) =>
      rules.expressionMembers(context, { ...lexical, mergeAction: true }, mergeSubquery),
  });
  const mergeQuery = rules.query({
    bExpression: mergeFamily.defaultExpression,
    expression: mergeOutput,
    lexicon,
    names,
    primary: mergeFamily.at(precedence.primary),
    typeName: type,
    write,
  });
  const plainMerge = mergeRule({
    expression,
    names,
    returning: returningRule({
      names,
      output: resultColumnRule({ bareLabel, expression: mergeOutput, names }),
    }),
    source: fromItemRule(
      { bExpression, expression, names, primary, query: () => query, typeName: type },
      tableReferenceRule({ expression, names }),
      { single: true },
    ) as Codec<TableExpression>,
    withClause,
  });
  const plainUpdate = updateRule(dataRules);
  const plainDelete = deleteRule(dataRules);
  const cteWrite = taggedUnion({
    Delete: plainDelete,
    Insert: plainInsert,
    Merge: plainMerge,
    Update: plainUpdate,
  });
  const insert = placed(plainInsert);
  const merge = placed(plainMerge);
  const updateStatement = placed(plainUpdate);
  const deleteStatement = placed(plainDelete);
  const truncate = truncateRule(names);
  const refreshMaterializedView = refreshMaterializedViewRule(names);
  const lockTable = lockTableRule(names);
  const execute = executeRule({ expression, names });
  const deallocate = deallocateRule(names);
  const declareCursor = declareCursorRule({ names, query });
  const fetch = fetchRule(names);
  const closeCursor = closeCursorRule(names);
  const analyze = analyzeRule(names);
  const cluster = clusterRule(names);
  const listen = listenRule(names);
  const notify = notifyRule(names);
  const reindex = reindexRule(names);
  const unlisten = unlistenRule(names);
  const vacuum = vacuumRule(names);
  const checkpoint = checkpointRule();
  const call = callRule(primary);
  const doStatement = doRule(names);
  const discard = discardRule();
  const load = loadRule();
  const sequencePositionCopy = sequencePositionCopyRule({ expression, names });
  const queryStatement = placed(queryStatementRule(query));
  const preparable = preparableRule({
    delete: deleteStatement,
    insert,
    merge,
    queryStatement,
    update: updateStatement,
    withClause,
  });
  const prepare = prepareRule({ names, statement: preparable, typeName: type });
  const copy = copyRule({ expression, names, statement: preparable });
  const createView = placed(createViewRule({ names, query }));
  const explain = explainRule({
    createTableAs,
    createView,
    declareCursor,
    execute,
    names,
    preparable,
    refreshMaterializedView,
  });
  // A `BEGIN ATOMIC` body reads the dialect's full statement rule, tied here once.
  const bodyStatement: Codec<Statement> = lazy(() => statement);
  const createAggregate = createAggregateRule({ names, typeName: type });
  const createFunction = createFunctionRule({
    bodyExpression: expression,
    bodyStatement,
    defaultExpression,
    names,
    typeName: type,
  });
  const createIndex = createIndexRule({
    expression: indexExpression,
    names,
    predicate: indexPredicate,
  });
  const createTrigger = createTriggerRule({
    names,
    whenExpression: withoutSubqueries(expression, "trigger WHEN conditions"),
  });
  const grantPrivileges = grantPrivilegesRule({ names, typeName: type });
  const createSchema = createSchemaRule({
    createIndex,
    createSequence,
    createTable,
    createTrigger,
    createView,
    grantPrivileges,
    names,
  });
  const dropTable = dropTableRule(names);
  const dropIndex = dropIndexRule(names);
  const dropTrigger = dropTriggerRule(names);
  const dropRule = dropRuleRule(names);
  const alterPolicy = alterPolicyRule(names, expression);
  const createPolicy = createPolicyRule(names, expression);
  const dropPolicy = dropPolicyRule(names);
  const alterPublication = alterPublicationRule(names, expression);
  const createPublication = createPublicationRule(names, expression);
  const dropPublication = dropPublicationRule(names);
  const alterSubscription = alterSubscriptionRule(names);
  const createSubscription = createSubscriptionRule(names);
  const dropSubscription = dropSubscriptionRule(names);
  const alterStatistics = alterStatisticsRule(names);
  const createStatistics = createStatisticsRule(names, expression);
  const dropStatistics = dropStatisticsRule(names);
  const alterRule = alterRuleRule(names);
  const createRule = createRuleRule({
    delete: deleteStatement,
    expression,
    insert,
    names,
    queryStatement,
    update: updateStatement,
  });
  const alterEventTrigger = alterEventTriggerRule(names);
  const createEventTrigger = createEventTriggerRule(names);
  const dropEventTrigger = dropEventTriggerRule(names);
  const alterForeignDataWrapper = alterForeignDataWrapperRule(names);
  const createForeignDataWrapper = createForeignDataWrapperRule(names);
  const dropForeignDataWrapper = dropForeignDataWrapperRule(names);
  const dropForeignTable = dropForeignTableRule(names);
  const importForeignSchema = importForeignSchemaRule(names);
  const alterServer = alterServerRule(names);
  const createServer = createServerRule(names);
  const dropServer = dropServerRule(names);
  const alterRole = alterRoleRule(names);
  const createRole = createRoleRule(names);
  const dropRole = dropRoleRule(names);
  const alterDatabase = alterDatabaseRule(names);
  const alterDefaultPrivileges = alterDefaultPrivilegesRule(names);
  const alterSystem = alterSystemRule(names);
  const alterTablespace = alterTablespaceRule(names);
  const createDatabase = createDatabaseRule(names);
  const createTablespace = createTablespaceRule(names);
  const dropDatabase = dropDatabaseRule(names);
  const dropTablespace = dropTablespaceRule(names);
  const revokePrivileges = revokePrivilegesRule({ names, typeName: type });
  const alterLargeObject = alterLargeObjectRule(names);
  const reassignOwned = reassignOwnedRule(names);
  const dropOwned = dropOwnedRule(names);
  const setSetting = setSettingRule(names);
  const resetSetting = resetSettingRule(names);
  const showSetting = showSettingRule(names);
  const grantRole = grantRoleRule(names);
  const revokeRole = revokeRoleRule(names);
  const alterUserMapping = alterUserMappingRule(names);
  const createUserMapping = createUserMappingRule(names);
  const dropUserMapping = dropUserMappingRule(names);
  const alterLanguage = alterLanguageRule(names);
  const createLanguage = createLanguageRule(names);
  const dropLanguage = dropLanguageRule(names);
  const createAccessMethod = createAccessMethodRule(names);
  const dropAccessMethod = dropAccessMethodRule(names);
  const dropType = dropTypeRule(names);
  const alterCollation = alterCollationRule(names);
  const createCollation = createCollationRule(names);
  const dropCollation = dropCollationRule(names);
  const alterConversion = alterConversionRule(names);
  const createConversion = createConversionRule(names);
  const dropConversion = dropConversionRule(names);
  const operatorRules = { names, typeName: type };
  // `CREATE | ALTER | DROP OPERATOR CLASS | FAMILY` share their keys with the operator statements.
  const alterOperator = operatorKinds(
    operatorWords.alter,
    [operatorWords.class, operatorWords.family],
    alterOperatorRule(operatorRules),
    alterOperatorClassRule(operatorRules),
    (value): value is AlterOperatorClass => /^AlterOperator(Class|Family)/.test(value._tag),
  );
  const createOperator = operatorKinds(
    operatorWords.create,
    [operatorWords.class, operatorWords.family],
    createOperatorRule(operatorRules),
    operatorKinds(
      operatorWords.create,
      [operatorWords.family],
      createOperatorClassRule(operatorRules),
      createOperatorFamilyRule(operatorRules),
      (value): value is CreateOperatorFamily => value._tag === "CreateOperatorFamily",
    ),
    (value): value is CreateOperatorClass | CreateOperatorFamily => value._tag !== "CreateOperator",
  );
  const dropOperator = operatorKinds(
    operatorWords.drop,
    [operatorWords.class, operatorWords.family],
    dropOperatorRule(operatorRules),
    dropOperatorClassRule(operatorRules),
    (value): value is DropOperatorClass => value._tag !== "DropOperator",
  );
  const createCast = createCastRule({ names, typeName: type });
  const dropCast = dropCastRule({ typeName: type });
  const domainRules = { checkExpression, defaultExpression, names, typeName: type };
  const alterDomain = alterDomainRule(domainRules);
  const createDomain = createDomainRule(domainRules);
  const dropDomain = dropDomainRule(names);
  const dropSchema = dropSchemaRule(names);
  const alterSchema = alterSchemaRule(names);
  const dropExtension = dropExtensionRule(names);
  const alterExtension = alterExtensionRule({ names, typeName: type });
  const dropSequence = dropSequenceRule(names);
  const dropFunction = dropFunctionRule(names, type);
  const dropView = dropViewRule(names);
  const setDefaultExpression = withoutSubqueries(expression, "DEFAULT expressions");
  const alterView = alterViewRule({ names, setDefaultExpression });
  const alterTableRules = {
    columnDefinition,
    generatedExpression: constraintLexical.generatedExpression,
    identity: columnConstraints.Identity,
    names,
    partitionBound,
    setDefaultExpression,
    tableConstraint,
    typeName: type,
    usingExpression: withoutSubqueries(expression, "USING expressions"),
  };
  const alterTable = alterTableRule(alterTableRules);
  const alterForeignTable = alterForeignTableRule({
    ...alterTableRules,
    columnDefinition: foreignColumnDefinition,
  });
  const alterTableMoveAll = alterTableMoveAllRule(names);
  const alterFunction = alterFunctionRule({ names, typeName: type });
  const alterIndex = alterIndexRule(names);
  const alterMaterializedView = alterMaterializedViewRule(names);
  const alterSequence = alterSequenceRule(names, type);
  const alterTextSearch = alterTextSearchRule(names);
  const createTextSearch = createTextSearchRule(names);
  const dropTextSearch = dropTextSearchRule(names);
  const alterTrigger = alterTriggerRule(names);
  const createExtension = createExtensionRule(names);
  const declareExternalExtension = declareExternalExtensionRule(names);
  const declareExternalFunction = declareExternalFunctionRule({ names, typeName: type });
  const declareExternalForeignDataWrapper = declareExternalForeignDataWrapperRule(names);
  const declareExternalPublication = declareExternalPublicationRule(names);
  const declareExternalRole = declareExternalRoleRule(names);
  const declareExternalDatabase = declareExternalDatabaseRule(names);
  const declareExternalTablespace = declareExternalTablespaceRule(names);
  const declareExternalServer = declareExternalServerRule(names);
  const declareExternalTable = declareExternalTableRule({ names, typeName: type });
  const declareExternalType = declareExternalTypeRule(names);
  const createType = createTypeRule({ names, typeName: type });
  const createTransform = createTransformRule({ names, typeName: type });
  const dropTransform = dropTransformRule({ names, typeName: type });
  const alterType = alterTypeRule({ names, typeName: type });
  const commentOn = commentOnRule({ names, typeName: type });
  const securityLabel = securityLabelRule({ names, typeName: type });
  const statements = Object.freeze(
    postgresqlStatementMembers({
      alterCollation,
      alterConversion,
      alterDatabase,
      alterDefaultPrivileges,
      alterDomain,
      alterEventTrigger,
      alterExtension,
      alterForeignDataWrapper,
      alterForeignTable,
      alterFunction,
      alterIndex,
      alterLanguage,
      alterLargeObject,
      alterMaterializedView,
      alterOperator,
      alterPolicy,
      alterPublication,
      alterRole,
      alterRule,
      alterSchema,
      alterSequence,
      alterServer,
      alterStatistics,
      alterSubscription,
      alterSystem,
      alterTable,
      alterTableMoveAll,
      alterTablespace,
      alterTextSearch,
      alterTrigger,
      alterType,
      alterUserMapping,
      alterView,
      analyze,
      begin,
      call,
      checkpoint,
      closeCursor,
      cluster,
      commentOn,
      commit,
      copy,
      createAccessMethod,
      createAggregate,
      createCast,
      createCollation,
      createConversion,
      createDatabase,
      createDomain,
      createEventTrigger,
      createExtension,
      createForeignDataWrapper,
      createForeignTable,
      createFunction,
      createIndex,
      createLanguage,
      createOperator,
      createPolicy,
      createPublication,
      createRole,
      createRule,
      createSchema,
      createSequence,
      createServer,
      createStatistics,
      createSubscription,
      createTable,
      createTableAs,
      createTablespace,
      createTemporaryTable,
      createTextSearch,
      createTransform,
      createTrigger,
      createType,
      createUserMapping,
      createView,
      deallocate,
      declareCursor,
      declareExternalDatabase,
      declareExternalExtension,
      declareExternalForeignDataWrapper,
      declareExternalFunction,
      declareExternalPublication,
      declareExternalRole,
      declareExternalServer,
      declareExternalTable,
      declareExternalTablespace,
      declareExternalType,
      deleteStatement,
      discard,
      doStatement,
      dropAccessMethod,
      dropCast,
      dropCollation,
      dropConversion,
      dropDatabase,
      dropDomain,
      dropEventTrigger,
      dropExtension,
      dropForeignDataWrapper,
      dropForeignTable,
      dropFunction,
      dropIndex,
      dropLanguage,
      dropOperator,
      dropOwned,
      dropPolicy,
      dropPublication,
      dropRole,
      dropRule,
      dropSchema,
      dropSequence,
      dropServer,
      dropStatistics,
      dropSubscription,
      dropTable,
      dropTablespace,
      dropTextSearch,
      dropTransform,
      dropTrigger,
      dropType,
      dropUserMapping,
      dropView,
      execute,
      explain,
      fetch,
      grantPrivileges,
      grantRole,
      importForeignSchema,
      insert,
      listen,
      load,
      lockTable,
      merge,
      notify,
      prepare,
      prepareTransaction,
      queryStatement,
      reassignOwned,
      refreshMaterializedView,
      reindex,
      release,
      resetSetting,
      revokePrivileges,
      revokeRole,
      rollback,
      savepoint,
      securityLabel,
      sequencePositionCopy,
      setSetting,
      setTransaction,
      showSetting,
      truncate,
      unlisten,
      update: updateStatement,
      vacuum,
      withClause,
    }),
  );
  const statement = statementRule(statements);
  return Object.freeze({
    alterCollation,
    alterConversion,
    alterDatabase,
    alterDefaultPrivileges,
    alterDomain,
    alterEventTrigger,
    alterExtension,
    alterForeignDataWrapper,
    alterForeignTable,
    alterLanguage,
    alterLargeObject,
    alterMaterializedView,
    alterOperator,
    alterPolicy,
    alterPublication,
    alterRole,
    alterRule,
    alterSchema,
    alterSequence,
    alterServer,
    alterStatistics,
    alterSubscription,
    alterSystem,
    alterTable,
    alterTablespace,
    alterTextSearch,
    alterTrigger,
    alterType,
    alterUserMapping,
    alterView,
    analyze,
    begin,
    call,
    checkpoint,
    closeCursor,
    cluster,
    columnConstraint,
    columnConstraints,
    columnDefinition,
    commentOn,
    commit,
    copy,
    createAccessMethod,
    createAggregate,
    createCast,
    createCollation,
    createConversion,
    createDatabase,
    createDomain,
    createEventTrigger,
    createExtension,
    createForeignDataWrapper,
    createForeignTable,
    createFunction,
    createIndex,
    createLanguage,
    createOperator,
    createPolicy,
    createPublication,
    createRole,
    createRule,
    createSchema,
    createSequence,
    createServer,
    createStatistics,
    createSubscription,
    createTable,
    createTableAs,
    createTablespace,
    createTemporaryTable,
    createTextSearch,
    createTransform,
    createTrigger,
    createType,
    createUserMapping,
    createView,
    deallocate,
    declareCursor,
    declareExternalDatabase,
    declareExternalExtension,
    declareExternalForeignDataWrapper,
    declareExternalFunction,
    declareExternalPublication,
    declareExternalRole,
    declareExternalServer,
    declareExternalTable,
    declareExternalTablespace,
    declareExternalType,
    defaultExpression,
    deleteStatement,
    discard,
    doStatement,
    dropAccessMethod,
    dropCast,
    dropCollation,
    dropConversion,
    dropDatabase,
    dropDomain,
    dropEventTrigger,
    dropExtension,
    dropForeignDataWrapper,
    dropForeignTable,
    dropFunction,
    dropIndex,
    dropLanguage,
    dropOperator,
    dropOwned,
    dropPolicy,
    dropPublication,
    dropRole,
    dropRule,
    dropSchema,
    dropSequence,
    dropServer,
    dropStatistics,
    dropSubscription,
    dropTable,
    dropTablespace,
    dropTextSearch,
    dropTransform,
    dropTrigger,
    dropType,
    dropUserMapping,
    dropView,
    execute,
    explain,
    expression,
    fetch,
    grantPrivileges,
    grantRole,
    importForeignSchema,
    insert,
    lexicon: freezeLexicon(lexicon),
    listen,
    load,
    lockTable,
    merge,
    names,
    notify,
    prepare,
    prepareTransaction,
    query,
    reassignOwned,
    refreshMaterializedView,
    reindex,
    release,
    resetSetting,
    revokePrivileges,
    revokeRole,
    rollback,
    savepoint,
    schema: schemaRule(statement),
    securityLabel,
    sequencePositionCopy,
    setSetting,
    setTransaction,
    showSetting,
    statement,
    statements,
    tableConstraint,
    tableConstraints,
    truncate,
    typeName: type,
    unlisten,
    update: updateStatement,
    vacuum,
  });
};

/**
 * Builds an independent PostgreSQL grammar: a frozen record of codecs, built once per call.
 * Nothing is registered or shared, so grammars coexist.
 */
export const postgresqlGrammar = (): PostgresqlGrammar =>
  assemblePostgresqlGrammar(postgresqlGrammarRules);

/** The default grammar. The published codecs are its fields. */
export const grammar: PostgresqlGrammar = postgresqlGrammar();

/** The full PostgreSQL expression of the default grammar. */
export const expression: Codec<Expression> = grammar.expression;

/** The query of the default grammar. */
export const query: Codec<Query> = grammar.query;

/** A schema document of the default grammar. */
export const schema: Codec<readonly Statement[]> = grammar.schema;

/** `BEGIN` of the default grammar. */
export const begin: Codec<Begin> = grammar.begin;

/** `COMMIT` and `COMMIT PREPARED` of the default grammar. */
export const commit: Codec<CommitStatement> = grammar.commit;

/** `CREATE TEMPORARY TABLE` of the default grammar. */
export const createTemporaryTable: Codec<CreateTemporaryTable> = grammar.createTemporaryTable;

/** `INSERT INTO … query` of the default grammar. */
export const insert: Codec<Insert> = grammar.insert;

/** The identity position copy of the default grammar. */
export const sequencePositionCopy: Codec<SequencePositionCopy> = grammar.sequencePositionCopy;

/** `LOCK TABLE` of the default grammar. */
export const lockTable: Codec<LockTable> = grammar.lockTable;
export const prepare: Codec<Prepare> = grammar.prepare;

/** `ALTER SEQUENCE` of the default grammar. */
export const alterSequence: Codec<AlterSequence> = grammar.alterSequence;

/** `ALTER VIEW` of the default grammar. */
export const alterView: Codec<AlterView> = grammar.alterView;

/** `ALTER TABLE` of the default grammar. */
export const alterTable: Codec<AlterTable> = grammar.alterTable;

/** `DROP SEQUENCE` of the default grammar. */
export const dropSequence: Codec<DropSequence> = grammar.dropSequence;

/** `DROP FUNCTION` of the default grammar. */
export const dropFunction: Codec<DropFunction> = grammar.dropFunction;

/** `DROP SCHEMA` of the default grammar. */
export const dropSchema: Codec<DropSchema> = grammar.dropSchema;

/** `DROP EXTENSION` of the default grammar. */
export const dropExtension: Codec<DropExtension> = grammar.dropExtension;

/** `ALTER EXTENSION … UPDATE | SET SCHEMA` of the default grammar. */
export const alterExtension: Codec<AlterExtension> = grammar.alterExtension;

/** `ALTER SCHEMA` of the default grammar. */
export const alterSchema: Codec<AlterSchema> = grammar.alterSchema;

/** `ALTER COLLATION` of the default grammar. */
export const alterCollation: Codec<AlterCollation> = grammar.alterCollation;

/** `CREATE COLLATION` of the default grammar. */
export const createCollation: Codec<CreateCollationStatement> = grammar.createCollation;

/** `ALTER DOMAIN` of the default grammar. */
export const alterDomain: Codec<AlterDomain> = grammar.alterDomain;

/** `CREATE DOMAIN` of the default grammar. */
export const createDomain: Codec<CreateDomain> = grammar.createDomain;

/** `DROP DOMAIN` of the default grammar. */
export const dropDomain: Codec<DropDomain> = grammar.dropDomain;

/** `DROP COLLATION` of the default grammar. */
export const dropCollation: Codec<DropCollation> = grammar.dropCollation;

/** `DROP TYPE` of the default grammar. */
export const dropType: Codec<DropType> = grammar.dropType;

/** `ALTER TYPE` of the default grammar. */
export const alterType: Codec<AlterType> = grammar.alterType;

/** `COMMENT ON` of the default grammar. */
export const commentOn: Codec<CommentOn> = grammar.commentOn;

/** `SECURITY LABEL` of the default grammar. */
export const securityLabel: Codec<SecurityLabel> = grammar.securityLabel;

/** `CREATE TYPE … AS ENUM` of the default grammar. */
export const createType: Codec<CreateType> = grammar.createType;

/** `DECLARE EXTERNAL TYPE` of the default grammar. */
export const declareExternalType: Codec<DeclareExternalType> = grammar.declareExternalType;

/** `CREATE EXTENSION` of the default grammar. */
export const createExtension: Codec<CreateExtension> = grammar.createExtension;

/** `DECLARE EXTERNAL EXTENSION` of the default grammar. */
export const declareExternalExtension: Codec<DeclareExternalExtension> =
  grammar.declareExternalExtension;

/** `CREATE FUNCTION` of the default grammar. */
export const createFunction: Codec<CreateFunction> = grammar.createFunction;

/** `CREATE INDEX` of the default grammar. */
export const createIndex: Codec<CreateIndex> = grammar.createIndex;

/** `CREATE SCHEMA` of the default grammar. */
export const createSchema: Codec<CreateSchema> = grammar.createSchema;

/** `CREATE SEQUENCE` of the default grammar. */
export const createSequence: Codec<CreateSequence> = grammar.createSequence;

/** `CREATE TABLE` of the default grammar. */
export const createTable: Codec<CreateTable> = grammar.createTable;
export const createTableAs: Codec<CreateTableAs> = grammar.createTableAs;

/** `CREATE TRIGGER` of the default grammar. */
export const createTrigger: Codec<CreateTrigger> = grammar.createTrigger;

/** `CREATE VIEW` of the default grammar. */
export const createView: Codec<CreateView> = grammar.createView;

/** A column definition of the default grammar, as `CREATE TABLE` writes it. */
export const columnDefinition: Codec<ColumnDefinition> = grammar.columnDefinition;

/** A table constraint of the default grammar, as `CREATE TABLE` writes it. */
export const tableConstraint: Codec<TableConstraint> = grammar.tableConstraint;

/** A type name of the default grammar, as `CREATE TABLE` writes it. */
export const typeName: Codec<TypeName> = grammar.typeName;

/** `DECLARE EXTERNAL FUNCTION` of the default grammar. */
export const declareExternalFunction: Codec<DeclareExternalFunction> =
  grammar.declareExternalFunction;

/** `DECLARE EXTERNAL TABLE` of the default grammar. */
export const declareExternalTable: Codec<DeclareExternalTable> = grammar.declareExternalTable;

/** `DECLARE EXTERNAL PUBLICATION` of the default grammar. */
export const declareExternalPublication: Codec<DeclareExternalPublication> =
  grammar.declareExternalPublication;

/** `DECLARE EXTERNAL FOREIGN DATA WRAPPER` of the default grammar. */
export const declareExternalForeignDataWrapper: Codec<DeclareExternalForeignDataWrapper> =
  grammar.declareExternalForeignDataWrapper;

/** `DECLARE EXTERNAL ROLE` of the default grammar. */
export const declareExternalRole: Codec<DeclareExternalRole> = grammar.declareExternalRole;

/** `DECLARE EXTERNAL DATABASE` of the default grammar. */
export const declareExternalDatabase: Codec<DeclareExternalDatabase> =
  grammar.declareExternalDatabase;

/** `DECLARE EXTERNAL TABLESPACE` of the default grammar. */
export const declareExternalTablespace: Codec<DeclareExternalTablespace> =
  grammar.declareExternalTablespace;

/** `DECLARE EXTERNAL SERVER` of the default grammar. */
export const declareExternalServer: Codec<DeclareExternalServer> = grammar.declareExternalServer;
