import type { Codec } from "@uncutsql/codec";

import type { ForeignKeyClause } from "./codecs/foreign-key-clause.ts";
import type { TableReference } from "./codecs/table-reference.ts";
import { grammar } from "./grammar.ts";

export {
  createTable,
  createTableGrammar,
  createTableStatement,
  createTableStatementGrammar,
} from "./codecs/create-table-statement.ts";
export type {
  CreateTable,
  CreateTableStatement,
} from "./codecs/create-table-statement/create-table-statement-rule.ts";
export { columnDefinition } from "./codecs/column-definition.ts";
export type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
export type { ColumnConstraint } from "./codecs/column-constraint.ts";
export { stringLiteral } from "./codecs/string-literal.ts";
export { literalValue } from "./codecs/literal-value.ts";
export type { LiteralValue } from "./codecs/literal-value.ts";
export type { CreateTableAs } from "./codecs/create-table-as/create-table-as-rule.ts";
export type {
  CreateVirtualTable,
  ModuleArgument,
  ModuleToken,
} from "./codecs/create-virtual-table.ts";
export { columnType, identifier, stringValue } from "./tokens.ts";
export type { ColumnType } from "./tokens.ts";
export { numericLiteral } from "./codecs/numeric-literal.ts";
export type { NumericLiteral } from "./codecs/numeric-literal.ts";
export { blobLiteral } from "./codecs/blob-literal.ts";
export type { BlobLiteral } from "./codecs/blob-literal.ts";
export type { StringLiteral } from "./codecs/string-literal.ts";
export type { NullLiteral } from "./codecs/null-literal.ts";
export type { KeywordLiteral } from "./codecs/keyword-literal.ts";
export { expression, sqlExpression } from "./codecs/expression.ts";
export { expressionFamily, expressionRule } from "./codecs/expression/expression-rule.ts";
export { primaryMember } from "./codecs/expression/members.ts";
export { sqliteExpressionMembers } from "./codecs/expression/sqlite-members.ts";
export type {
  BetweenExpression,
  BinaryExpression,
  BindParameter,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnReference,
  ExistsExpression,
  Expression,
  ExpressionAt,
  ExpressionNode,
  FrameBoundary,
  FunctionCall,
  InExpression,
  InQueryExpression,
  InTableExpression,
  InTableTarget,
  NullTestExpression,
  OrderingTerm,
  PatternExpression,
  RaiseExpression,
  RaiseIgnoreExpression,
  RaiseMessageExpression,
  RowValueExpression,
  SqliteExpressionNode,
  SubqueryExpression,
  UnaryExpression,
  WindowDefinition,
  WindowFrame,
  WindowReference,
} from "./codecs/expression/types.ts";
export type { BinaryOperator, UnaryOperator } from "./codecs/expression/operators.ts";
export type {
  Constancy,
  ExpressionContext,
  ExpressionDecoder,
  ExpressionForm,
  ExpressionMember,
  ExpressionMembers,
  InfixContinuation,
  InfixExpressionMembers,
  InfixForm,
  InfixMember,
  TaggedExpressionMembers,
} from "./codecs/expression/members.ts";
export type {
  ExpressionFamily,
  ExpressionGrammar,
  ExpressionRules,
} from "./codecs/expression/expression-rule.ts";
export type { SqliteExpressionMembers, SubqueryRules } from "./codecs/expression/sqlite-members.ts";
export { grammar, sqliteGrammar } from "./grammar.ts";
export type {
  ColumnConstraintsOverride,
  DerivedSqliteGrammarOverrides,
  LexiconOverride,
  PrimaryExpressionsOverride,
  SqliteGrammar,
  SqliteGrammarOverrides,
  SqliteGrammarRules,
  TableConstraintsOverride,
  TableOptionsOverride,
} from "./grammar.ts";
export type { SqliteLexical } from "./codecs/lexical.ts";
export type { SqliteLexicon } from "./lexer/lexicon.ts";
export { tableConstraint } from "./codecs/table-constraint.ts";
export type { TableConstraint } from "./codecs/table-constraint.ts";
/** The REFERENCES clause of the default grammar. */
export const foreignKeyClause: Codec<ForeignKeyClause> = grammar.lexical.foreignKeyClause;
export type { ForeignKeyClause } from "./codecs/foreign-key-clause.ts";
export { sqliteTableOptions, tableOptionsRule } from "./codecs/table-options.ts";
export type { SqliteTableOptions, TableOption, TableOptionWords } from "./codecs/table-options.ts";
export type { GeneratedColumnConstraint } from "./codecs/column-constraint/generated-column-constraint.ts";
export {
  columnConstraintRule,
  sqliteColumnConstraintMembers,
} from "./codecs/column-constraint/column-constraint-rule.ts";
export type {
  ColumnConstraintCodec,
  ColumnConstraintMember,
  ColumnConstraintMembers,
  ColumnConstraintOf,
  SqliteColumnConstraintMembers,
  TaggedColumnConstraintMembers,
} from "./codecs/column-constraint/column-constraint-rule.ts";
export {
  columnDefinitionRule,
  columnWithLabelRule,
} from "./codecs/column-definition/column-definition-rule.ts";
export type {
  ColumnDefinitionRules,
  ColumnWithLabel,
} from "./codecs/column-definition/column-definition-rule.ts";
/** A table name, optionally qualified by its schema, of the default grammar. */
export const tableReference: Codec<TableReference> = grammar.lexical.tableReference;
export type { TableReference } from "./codecs/table-reference.ts";

export {
  sqliteTableConstraintMembers,
  tableConstraintRule,
} from "./codecs/table-constraint/table-constraint-rule.ts";
export type {
  SqliteTableConstraintMembers,
  TableConstraintCodec,
  TableConstraintMembers,
  TableConstraintOf,
} from "./codecs/table-constraint/table-constraint-rule.ts";
export type { TaggedTableConstraintMembers } from "./codecs/table-constraint/table-constraint-rule.ts";
export { tableDefinitionRule } from "./codecs/table-definition/table-definition-rule.ts";
export type {
  TableDefinition,
  TableDefinitionRules,
} from "./codecs/table-definition/table-definition-rule.ts";
export { createTableAsRule } from "./codecs/create-table-as/create-table-as-rule.ts";
export type { CreateTableAsDefinition } from "./codecs/create-table-as/create-table-as-rule.ts";
export {
  createTableBodyRule,
  createTableGrammarRule,
  createTableStatementBodyRule,
  createTableStatementGrammarRule,
} from "./codecs/create-table-statement/create-table-statement-rule.ts";
export type {
  CreateTableStatementRules,
  StatementDocument,
} from "./codecs/create-table-statement/create-table-statement-rule.ts";
export type { SqliteTableDefinition } from "./grammar.ts";

export { schema, schemaGrammar } from "./schema.ts";
export {
  schemaGrammarRule,
  sqliteSchemaStatements,
  sqliteStatementMembers,
  statementBodyRule,
} from "./schema-rule.ts";
export type {
  SqliteSchemaStatements,
  SqliteStatementMembers,
  SqliteStatementRules,
  SqliteStatementSources,
  Statement,
  StatementMember,
  StatementMembers,
  StatementOf,
} from "./schema-rule.ts";
export type {
  AlterTableAddCheck,
  AlterTableAddColumn,
  AlterTableDropColumn,
  AlterTableDropConstraint,
  AlterTableDropNotNull,
  AlterTableRename,
  AlterTableRenameColumn,
  AlterTableSetNotNull,
  AlterTableStatement,
} from "./codecs/alter-table.ts";
export type {
  Analyze,
  Attach,
  DatabaseStatement,
  Detach,
  Explain,
  Reindex,
  Vacuum,
} from "./codecs/database-statements.ts";
export type {
  DataStatement,
  Delete,
  Insert,
  InsertConflictVerb,
  Select,
  Update,
  Upsert,
  UpsertAction,
} from "./codecs/data-statements.ts";
export type {
  DropIndex,
  DropStatement,
  DropTable,
  DropTrigger,
  DropView,
} from "./codecs/drop-statement.ts";
export type {
  Begin,
  Commit,
  Pragma,
  PragmaName,
  PragmaValue,
  Release,
  Rollback,
  Savepoint,
  SessionStatement,
} from "./codecs/session-statements.ts";
export {
  encodeMigration,
  lowerMigration,
  MigrationPlanError,
  sqliteLowering,
  sqliteLoweringProfile,
} from "./migration.ts";
export type {
  MigrationDiagnostic,
  MigrationOperation,
  MigrationPlan,
  MigrationWarning,
  SqliteLowering,
  SqliteLoweringOptions,
  SqliteLoweringProfile,
  SqliteLoweringSources,
} from "./migration.ts";

export type { RebuildTableOperation } from "./rebuild.ts";

export {
  fromDatabaseSchema,
  sqliteModel,
  sqliteModelProfile,
  toDatabaseSchema,
} from "./database.ts";
export type {
  SqliteAppliedStatement,
  SqliteDeclaration,
  SqliteModel,
  SqliteModelObject,
  SqliteModelProfile,
  SqliteModelStatement,
  SqliteStatementRule,
} from "./database.ts";
export type { SqliteProfileGrammar } from "./profile-codecs.ts";

export { countRecordSelect, rowCountRecord } from "./rebuild.ts";
export { createdShadowTables, isReadOnlyModule, reservedShadowNames } from "./virtual-modules.ts";
export type { ShadowTable } from "./virtual-modules.ts";
export { externalContent } from "./virtual-tables.ts";
export type { ExternalContent } from "./virtual-tables.ts";
export { dialect } from "./dialect.ts";
export { sqliteStatementEditor } from "./edit-statements.ts";
export type { EditableGrammar } from "./edit-statements.ts";
export { languageService } from "./language-service.ts";

export { queryGrammar, sqlQuery } from "./query.ts";
export type {
  CommonTableExpression,
  CompoundOperator,
  CompoundQuery,
  FromClause,
  GroupedSource,
  IndexHint,
  JoinConstraint,
  JoinedSource,
  JoinModifier,
  JoinOperator,
  LimitClause,
  Query,
  QueryBody,
  QueryCore,
  ResultColumn,
  SelectCore,
  SelectQuery,
  SubquerySource,
  TableReferenceSource,
  TableSource,
  ValuesQuery,
  WithClause,
} from "./codecs/query/types.ts";

export { createIndex } from "./codecs/create-index.ts";
export type { CreateIndex, IndexTerm } from "./codecs/create-index/create-index-rule.ts";
export { createTrigger } from "./codecs/create-trigger.ts";
export type { CreateTrigger } from "./codecs/create-trigger/create-trigger-rule.ts";
export type { TriggerAction } from "./codecs/create-trigger/trigger-action-rule.ts";
export { createView } from "./codecs/create-view.ts";
export type { CreateView } from "./codecs/create-view/create-view-rule.ts";
