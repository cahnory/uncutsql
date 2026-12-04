// The DuckDB dialect's public entry point: the grammar and model of ADR 0013, lowering and the
// `dialect` record of ADR 0014 (Decision 6).
export { fromDatabaseSchema, toDatabaseSchema } from "./database.ts";
export { dialect } from "./dialect.ts";
export { canonicalDatabaseSchema, liveDataType } from "./migration/canonical.ts";
export { encodeMigration } from "./migration/encode.ts";
export { lowerMigration } from "./migration/lower.ts";
export { MigrationPlanError } from "./migration/plan.ts";
export { resolveSemanticSchema } from "./semantic/schema.ts";
export type {
  AlterAction,
  MigrationDiagnostic,
  MigrationDiagnosticCode,
  MigrationPlan,
  MigrationWarning,
  PlannedStatement,
} from "./migration/plan.ts";
export type { DuckdbDataType, DuckdbDataTypeField } from "./model/data-type.ts";
export {
  createIndex,
  createSchema,
  createTable,
  createView,
  duckdbGrammar,
  expression,
  grammar,
  query,
  schema,
  statement,
  typeName,
} from "./grammar.ts";
export type { DuckdbGrammar } from "./grammar.ts";
export type { AlterTable, AlterTableAction, RenameTo } from "./codecs/alter-table.ts";
export type {
  ColumnIndexTerm,
  CreateIndex,
  ExpressionIndexTerm,
  IndexTerm,
} from "./codecs/create-index.ts";
export type { CreateSchema } from "./codecs/create-schema.ts";
export type { CreateView } from "./codecs/create-view.ts";
export type { DropIndex, DropSchema, DropTable, DropView } from "./codecs/drop.ts";
export type { CreateTemporaryTable, Guard, Insert } from "./codecs/data.ts";
export type { Begin, Commit, TransactionWord } from "./codecs/session.ts";
export type {
  AllColumns,
  CompoundSelect,
  ExpressionColumn,
  FromItem,
  Join,
  JoinKind,
  OrderTerm,
  Query,
  QueryBody,
  ResultColumn,
  SelectCore,
  SetOperator,
  TableReference,
} from "./codecs/query/types.ts";
export type {
  CheckAttribute,
  CheckConstraint,
  ColumnAttribute,
  ColumnDefinition,
  CreateTable,
  DefaultAttribute,
  ForeignKeyConstraint,
  GeneratedAttribute,
  NotNullAttribute,
  NullAttribute,
  PrimaryKeyAttribute,
  PrimaryKeyConstraint,
  ReferencesAttribute,
  TableConstraint,
  TableElement,
  UniqueAttribute,
  UniqueConstraint,
} from "./codecs/create-table/types.ts";
export type { DuckdbColumnAttributeMembers } from "./codecs/create-table/column-attributes.ts";
export type { DuckdbTableConstraintMembers } from "./codecs/create-table/table-constraints.ts";
export type { DuckdbStatementMembers, Statement, StatementMember } from "./codecs/schema.ts";
export type {
  BetweenExpression,
  BinaryExpression,
  BooleanLiteral,
  CaseBranch,
  CaseExpression,
  CastExpression,
  ColumnReference,
  Expression,
  FunctionCall,
  InExpression,
  IsDistinctExpression,
  IsNullExpression,
  KeywordFunction,
  LikeExpression,
  ListConstructor,
  LogicalExpression,
  MapConstructor,
  MapEntry,
  NotExpression,
  NullLiteral,
  NumericLiteral,
  StringLiteral,
  StructConstructor,
  StructEntry,
  SubscriptExpression,
  TypedLiteral,
  UnaryExpression,
} from "./codecs/expression/types.ts";
export type { BinaryOperator, LogicalOperator } from "./codecs/expression/precedence.ts";
export type {
  ArrayType,
  DecimalType,
  EnumType,
  ListType,
  MapType,
  PrimitiveType,
  PrimitiveTypeName,
  StructType,
  TypeField,
  TypeName,
  UnionType,
} from "./codecs/type-name.ts";
