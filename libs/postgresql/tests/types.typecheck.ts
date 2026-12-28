// Compile-only checks, run by `tsc` (pnpm check:types); not a test file.
import { Effect } from "effect";

import type { Codec } from "@uncutsql/codec";

import { expressionFamily } from "../src/codecs/expression/expression-family.ts";
import type { ExpressionMember, ExpressionMembers } from "../src/codecs/expression/members.ts";
import { grammar } from "../src/index.ts";
import type {
  createIndex,
  createSchema,
  createSequence,
  createTable,
  createView,
  expression,
  query,
  schema,
} from "../src/index.ts";
import type {
  AllColumns,
  AlterCollation,
  AlterConversion,
  AlterDatabaseStatement,
  AlterDefaultPrivileges,
  AlterDomain,
  AlterEventTrigger,
  AlterExtension,
  AlterForeignDataWrapperStatement,
  AlterFunctionStatement,
  AlterIndexStatement,
  AlterLanguage,
  AlterLargeObject,
  AlterMaterializedViewStatement,
  AlterOperator,
  AlterOperatorClass,
  AlterPolicyChange,
  AlterPolicyRename,
  AlterPublication,
  AlterRoleStatement,
  AlterRuleRename,
  AlterSchema,
  AlterSequence,
  AlterServerStatement,
  AlterStatistics,
  AlterSubscription,
  AlterSystem,
  AlterTable,
  AlterTableMoveAll,
  AlterTablespaceStatement,
  AlterTextSearch,
  AlterTrigger,
  AlterTypeAddValue,
  AlterTypeAttributes,
  AlterTypeOwner,
  AlterTypeRename,
  AlterTypeRenameAttribute,
  AlterTypeRenameValue,
  AlterTypeSet,
  AlterTypeSetSchema,
  AlterUserMapping,
  AlterView,
  Analyze,
  Begin,
  Call,
  Checkpoint,
  CloseStatement,
  Cluster,
  ColumnConstraint,
  ColumnDefinition,
  ColumnOptions,
  CommentOn,
  CommitStatement,
  CompoundSelect,
  CopyStatement,
  CreateAccessMethod,
  CreateAggregate,
  CreateBaseType,
  CreateCast,
  CreateCollationStatement,
  CreateCompositeType,
  CreateConversion,
  CreateDatabase,
  CreateDomain,
  CreateEnumType,
  CreateEventTrigger,
  CreateExtension,
  CreateForeignDataWrapper,
  CreateForeignTable,
  CreateFunction,
  CreateIndex,
  CreateLanguage,
  CreateOperator,
  CreateOperatorClass,
  CreateOperatorFamily,
  CreatePolicy,
  CreatePublication,
  CreateRangeType,
  CreateRole,
  CreateRule,
  CreateSchema,
  CreateSequence,
  CreateServer,
  CreateShellType,
  CreateStatistics,
  CreateSubscription,
  CreateTable,
  CreateTableAs,
  CreateTablespace,
  CreateTemporaryTable,
  CreateTextSearch,
  CreateTransform,
  CreateTrigger,
  CreateUserMapping,
  CreateView,
  DeallocateStatement,
  DeclareCursor,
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
  Delete,
  DerivedTable,
  Discard,
  Do,
  DropAccessMethod,
  DropCast,
  DropCollation,
  DropConversion,
  DropDatabase,
  DropDomain,
  DropEventTrigger,
  DropExtension,
  DropForeignDataWrapper,
  DropForeignTable,
  DropFunction,
  DropIndex,
  DropLanguage,
  DropOperator,
  DropOperatorClass,
  DropOwned,
  DropPolicy,
  DropPublication,
  DropRole,
  DropRule,
  DropSchema,
  DropSequence,
  DropServer,
  DropStatistics,
  DropSubscription,
  DropTable,
  DropTablespace,
  DropTextSearch,
  DropTransform,
  DropTrigger,
  DropType,
  DropUserMapping,
  DropView,
  Execute,
  Explain,
  Expression,
  ExpressionColumn,
  Fetch,
  FromItem,
  FromList,
  GrantPrivileges,
  GrantRole,
  ImportForeignSchema,
  Insert,
  Join,
  JsonTable,
  Listen,
  Load,
  LockTable,
  Merge,
  Notify,
  PostgresqlColumnConstraintMembers,
  PostgresqlStatementMembers,
  PostgresqlTableConstraintMembers,
  Prepare,
  PrepareTransaction,
  Query,
  QueryBody,
  QueryStatement,
  ReassignOwned,
  RefreshMaterializedView,
  Reindex,
  Release,
  ResetSettingStatement,
  ResultColumn,
  RevokePrivileges,
  RevokeRole,
  RollbackStatement,
  Savepoint,
  SecurityLabel,
  SelectCore,
  SequencePositionCopy,
  SetSettingStatement,
  SetTransactionStatement,
  ShowSettingStatement,
  Statement,
  StatementMember,
  TableBody,
  TableConstraint,
  TableElement,
  TableExpression,
  TableFunction,
  TableLike,
  TableReference,
  Truncate,
  Unlisten,
  Update,
  Vacuum,
  ValuesBody,
  XmlTable,
} from "../src/index.ts";
import type { DataTypeName } from "../src/model/data-type.ts";
import type { columnTypeDomains } from "../src/semantic/column-type.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;

// The semantic mapping has exactly one domain entry per DataTypeName: a new name fails to compile
// until it is mapped, and an entry for an unknown name fails the table's `satisfies` clause.
assertType<Equal<keyof typeof columnTypeDomains, DataTypeName>>();

// The published expression codecs have the documented AST type.
assertType<Equal<typeof expression, Codec<Expression>>>();
assertType<Equal<typeof grammar.defaultExpression, Codec<Expression>>>();

// The published statement codecs have the documented AST types.
assertType<Equal<typeof schema, Codec<readonly Statement[]>>>();
assertType<Equal<typeof createIndex, Codec<CreateIndex>>>();
assertType<Equal<typeof grammar.createIndex, Codec<CreateIndex>>>();
assertType<Equal<typeof createSchema, Codec<CreateSchema>>>();
assertType<Equal<typeof createTable, Codec<CreateTable>>>();
assertType<Equal<typeof grammar.statement, Codec<Statement>>>();
assertType<Equal<typeof grammar.columnDefinition, Codec<ColumnDefinition>>>();
assertType<Equal<typeof grammar.columnConstraint, Codec<ColumnConstraint>>>();
assertType<Equal<typeof grammar.tableConstraint, Codec<TableConstraint>>>();
assertType<Equal<typeof createView, Codec<CreateView>>>();
assertType<Equal<typeof grammar.createView, Codec<CreateView>>>();
assertType<Equal<CreateView["query"], Query>>();
assertType<
  Equal<
    Statement,
    | AlterFunctionStatement
    | AlterIndexStatement
    | AlterForeignDataWrapperStatement
    | AlterLanguage
    | AlterServerStatement
    | AlterUserMapping
    | AlterRoleStatement
    | GrantRole
    | RevokeRole
    | GrantPrivileges
    | RevokePrivileges
    | CreateDatabase
    | AlterDatabaseStatement
    | DropDatabase
    | CreateTablespace
    | AlterTablespaceStatement
    | DropTablespace
    | AlterDefaultPrivileges
    | AlterSystem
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
    | CloseStatement
    | Analyze
    | Checkpoint
    | Cluster
    | Discard
    | Do
    | Call
    | Explain
    | Listen
    | Load
    | Notify
    | Reindex
    | Unlisten
    | Vacuum
    | CopyStatement
    | CreateRole
    | DropRole
    | AlterMaterializedViewStatement
    | AlterSchema
    | AlterSequence
    | AlterView
    | AlterTable
    | AlterTableMoveAll
    | AlterEventTrigger
    | AlterPolicyChange
    | AlterPolicyRename
    | AlterPublication
    | AlterSubscription
    | AlterStatistics
    | AlterRuleRename
    | AlterTextSearch
    | AlterTrigger
    | AlterTypeAddValue
    | AlterTypeAttributes
    | AlterTypeOwner
    | AlterTypeRename
    | AlterTypeRenameAttribute
    | AlterTypeRenameValue
    | AlterTypeSet
    | AlterTypeSetSchema
    | CommentOn
    | SecurityLabel
    | SequencePositionCopy
    | Merge
    | AlterCollation
    | AlterDomain
    | CreateBaseType
    | CreateCollationStatement
    | CreateDomain
    | DropCollation
    | DropDomain
    | CreateCompositeType
    | CreateEnumType
    | CreateRangeType
    | CreateShellType
    | CreateExtension
    | CreateAggregate
    | CreateFunction
    | CreateIndex
    | CreateSchema
    | CreateSequence
    | CreateTable
    | CreateEventTrigger
    | CreateForeignDataWrapper
    | CreateForeignTable
    | CreateLanguage
    | CreateServer
    | CreateUserMapping
    | CreateAccessMethod
    | DropAccessMethod
    | CreateTextSearch
    | CreateTransform
    | DropTextSearch
    | DropTransform
    | AlterConversion
    | AlterOperator
    | AlterOperatorClass
    | CreateCast
    | DropCast
    | CreateConversion
    | CreateOperator
    | CreateOperatorClass
    | CreateOperatorFamily
    | DropConversion
    | DropOperator
    | DropOperatorClass
    | CreatePolicy
    | CreatePublication
    | CreateSubscription
    | CreateStatistics
    | CreateRule
    | CreateTrigger
    | CreateView
    | DeclareExternalExtension
    | DeclareExternalForeignDataWrapper
    | DeclareExternalDatabase
    | DeclareExternalPublication
    | DeclareExternalRole
    | DeclareExternalTablespace
    | DeclareExternalServer
    | DeclareExternalFunction
    | DeclareExternalTable
    | DeclareExternalType
    | AlterExtension
    | DropEventTrigger
    | DropForeignDataWrapper
    | DropForeignTable
    | ImportForeignSchema
    | DropLanguage
    | DropServer
    | DropUserMapping
    | DropExtension
    | DropFunction
    | DropIndex
    | DropPolicy
    | DropPublication
    | DropSubscription
    | DropStatistics
    | DropRule
    | DropSchema
    | DropSequence
    | DropTable
    | DropTrigger
    | DropType
    | DropView
    | Begin
    | CommitStatement
    | CreateTemporaryTable
    | CreateTableAs
    | Delete
    | Insert
    | LockTable
    | Prepare
    | PrepareTransaction
    | Release
    | RollbackStatement
    | Savepoint
    | SetTransactionStatement
    | QueryStatement
    | RefreshMaterializedView
    | Truncate
    | Update
  >
>();
assertType<Equal<typeof createSequence, Codec<CreateSequence>>>();
assertType<Equal<TableElement, ColumnDefinition | ColumnOptions | TableConstraint | TableLike>>();

// The published query codec has the documented AST type.
assertType<Equal<typeof query, Codec<Query>>>();
assertType<Equal<typeof grammar.query, Codec<Query>>>();
assertType<Equal<QueryBody, CompoundSelect | SelectCore | TableBody | ValuesBody>>();
assertType<Equal<ResultColumn, AllColumns | ExpressionColumn>>();
assertType<Equal<FromItem, FromList | TableExpression>>();
assertType<
  Equal<
    TableExpression,
    DerivedTable | Join | JsonTable | TableFunction | TableReference | XmlTable
  >
>();

// Tag dispatch is total: every constraint and statement tag has exactly one member.
assertType<Equal<ColumnConstraint["_tag"], keyof PostgresqlColumnConstraintMembers>>();
assertType<Equal<TableConstraint["_tag"], keyof PostgresqlTableConstraintMembers>>();
type MemberTags<M> = {
  [K in keyof M]: M[K] extends StatementMember<infer A> ? A["_tag"] : never;
}[keyof M];
assertType<Equal<Statement["_tag"], MemberTags<PostgresqlStatementMembers>>>();
assertType<
  Equal<
    PostgresqlColumnConstraintMembers["Check"],
    Codec<Extract<ColumnConstraint, { _tag: "Check" }>>
  >
>();

declare const tables: Codec<CreateTable>;
const tableMember: StatementMember<CreateTable> = {
  codec: tables,
  modifiers: [],
  tags: { CreateTable: true },
};

// @ts-expect-error A statement member claims every tag its codec writes.
const untagged: StatementMember<CreateTable> = { codec: tables, modifiers: [], tags: {} };

const foreignTag: StatementMember<CreateTable> = {
  codec: tables,
  modifiers: [],
  // @ts-expect-error A statement member claims no tag its codec does not write.
  tags: { CreateTable: true, CreateView: true },
};

// @ts-expect-error A column constraint record needs a member for every constraint kind.
const partialConstraints: PostgresqlColumnConstraintMembers = {
  Check: grammar.columnConstraints.Check,
};

interface Leaf {
  readonly _tag: "Leaf";
}

const leaf: ExpressionMember<Leaf> = {
  bExpr: true,
  decode: undefined,
  encode: () => Effect.succeed("leaf"),
  precedence: 17,
};

// @ts-expect-error A member without precedence data does not compile.
const withoutPrecedence: ExpressionMember<Leaf> = {
  bExpr: true,
  decode: undefined,
  encode: () => Effect.succeed("leaf"),
};

// @ts-expect-error A member record needs precedence data on every member.
const record: ExpressionMembers<Leaf> = { Leaf: { ...leaf, precedence: undefined } };

// @ts-expect-error A member record needs a member for every node kind.
const missing: ExpressionMembers<Leaf | { readonly _tag: "Other" }> = { Leaf: leaf };

export const checks = [
  tableMember,
  untagged,
  foreignTag,
  partialConstraints,
  withoutPrecedence,
  record,
  missing,
  (expression: Codec<Leaf>) =>
    expressionFamily<Leaf>({ expression, members: () => ({ Leaf: leaf }) }),
];
