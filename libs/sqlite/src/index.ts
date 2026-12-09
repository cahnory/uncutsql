import type { Codec } from "@uncutsql/codec";

import type { ForeignKeyClause } from "./codecs/foreign-key-clause.ts";
import type { TableReference } from "./codecs/table-reference.ts";
import { grammar } from "./grammar.ts";

export * from "./create-table.ts";
export { columnType, identifier, stringValue } from "./tokens.ts";
export type { ColumnType } from "./tokens.ts";
export { numericLiteral } from "./codecs/numeric-literal.ts";
export type { NumericLiteral } from "./codecs/numeric-literal.ts";
export { blobLiteral } from "./codecs/blob-literal.ts";
export type { BlobLiteral } from "./codecs/blob-literal.ts";
export type { StringLiteral } from "./codecs/string-literal.ts";
export type { NullLiteral } from "./codecs/null-literal.ts";
export type { KeywordLiteral } from "./codecs/keyword-literal.ts";
export {
  expression,
  expressionFamily,
  expressionRule,
  primaryMember,
  sqlExpression,
  sqliteExpressionMembers,
} from "./codecs/expression.ts";
export type {
  BetweenExpression,
  BinaryExpression,
  BinaryOperator,
  BindParameter,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnReference,
  Constancy,
  ExistsExpression,
  Expression,
  ExpressionAt,
  ExpressionContext,
  ExpressionDecoder,
  ExpressionFamily,
  ExpressionForm,
  ExpressionGrammar,
  ExpressionMember,
  ExpressionMembers,
  ExpressionNode,
  ExpressionRules,
  FrameBoundary,
  FunctionCall,
  InExpression,
  InfixContinuation,
  InfixExpressionMembers,
  InfixForm,
  InfixMember,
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
  SqliteExpressionMembers,
  SqliteExpressionNode,
  SubqueryExpression,
  TaggedExpressionMembers,
  UnaryExpression,
  UnaryOperator,
  WindowDefinition,
  WindowFrame,
  WindowReference,
} from "./codecs/expression.ts";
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
export type { SqliteLexicon } from "./lexer/lexicon.ts";
export { tableConstraint } from "./codecs/table-constraint.ts";
export type { TableConstraint } from "./codecs/table-constraint.ts";
/** The REFERENCES clause of the default grammar. */
export const foreignKeyClause: Codec<ForeignKeyClause> = grammar.lexical.foreignKeyClause;
export type { ForeignKeyClause } from "./codecs/foreign-key-clause.ts";
export { sqliteTableOptions, tableOptionsRule } from "./codecs/table-options.ts";
export type { SqliteTableOptions, TableOption, TableOptionWords } from "./codecs/table-options.ts";
export type { GeneratedColumnConstraint } from "./codecs/column-constraint/generated-column-constraint.ts";
export { columnConstraintRule, sqliteColumnConstraintMembers } from "./codecs/column-constraint.ts";
export type {
  ColumnConstraintCodec,
  ColumnConstraintMember,
  ColumnConstraintMembers,
  ColumnConstraintOf,
  SqliteColumnConstraintMembers,
  TaggedColumnConstraintMembers,
} from "./codecs/column-constraint.ts";
export { columnDefinitionRule, columnWithLabelRule } from "./codecs/column-definition.ts";
export type { ColumnDefinitionRules } from "./codecs/column-definition.ts";
/** A table name, optionally qualified by its schema, of the default grammar. */
export const tableReference: Codec<TableReference> = grammar.lexical.tableReference;
export type { TableReference } from "./codecs/table-reference.ts";

export { sqliteTableConstraintMembers, tableConstraintRule } from "./codecs/table-constraint.ts";
export type {
  SqliteTableConstraintMembers,
  TableConstraintCodec,
  TableConstraintMembers,
  TableConstraintOf,
} from "./codecs/table-constraint.ts";
export type { TaggedTableConstraintMembers } from "./codecs/table-constraint/table-constraint-rule.ts";
export { tableDefinitionRule } from "./codecs/table-definition.ts";
export type { TableDefinition, TableDefinitionRules } from "./codecs/table-definition.ts";
export { createTableAsRule } from "./codecs/create-table-as.ts";
export type { CreateTableAsDefinition } from "./codecs/create-table-as.ts";
export {
  createTableBodyRule,
  createTableGrammarRule,
  createTableStatementBodyRule,
  createTableStatementGrammarRule,
} from "./codecs/create-table-statement.ts";
export type {
  CreateTableStatementRules,
  StatementDocument,
} from "./codecs/create-table-statement.ts";
export type { SqliteTableDefinition } from "./grammar.ts";

export {
  schema,
  schemaGrammar,
  schemaGrammarRule,
  sqliteSchemaStatements,
  sqliteStatementMembers,
  statementBodyRule,
} from "./schema.ts";
export type {
  SqliteSchemaStatements,
  SqliteStatementMembers,
  SqliteStatementRules,
  SqliteStatementSources,
  Statement,
  StatementMember,
  StatementMembers,
  StatementOf,
} from "./schema.ts";
export type {
  AlterTableAddColumn,
  AlterTableRename,
  AlterTableRenameColumn,
  AlterTableStatement,
} from "./codecs/alter-table.ts";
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
  PragmaForeignKeys,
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
} from "./query.ts";

export { createIndex } from "./codecs/create-index.ts";
export type { CreateIndex, IndexTerm } from "./codecs/create-index.ts";
export { createTrigger } from "./codecs/create-trigger.ts";
export type { CreateTrigger } from "./codecs/create-trigger.ts";
export type { TriggerAction } from "./codecs/trigger-action.ts";
export { createView } from "./codecs/create-view.ts";
export type { CreateView } from "./codecs/create-view.ts";
