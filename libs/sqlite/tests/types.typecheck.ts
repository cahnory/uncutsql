import type { Effect } from "effect";

import { prefixed, transform } from "@uncutsql/codec";
import type { Codec, document, EncodeError, ParseError } from "@uncutsql/codec";
import type { Value } from "@uncutsql/codec";
import type { diffDatabases, SchemaDiffError } from "@uncutsql/core";

import type { columnConstraint, ColumnConstraint } from "../src/codecs/column-constraint.ts";
import type { columnDefinition } from "../src/codecs/column-definition.ts";
import type { ColumnDefinition } from "../src/codecs/column-definition/column-definition-rule.ts";
import type { SqliteLexical } from "../src/codecs/lexical.ts";
import type {
  ColumnType,
  ForeignKeyClause,
  columnType as publishedColumnType,
  foreignKeyClause as publishedForeignKeyClause,
  identifier as publishedIdentifier,
  tableReference as publishedTableReference,
  TableReference,
} from "../src/index.ts";
import type {
  createTable,
  encodeMigration,
  grammar,
  lowerMigration,
  MigrationPlanError,
  sqlExpression,
} from "../src/index.ts";
import {
  expression,
  literalValue,
  primaryMember,
  sqliteGrammar,
  sqliteSchemaStatements,
  statementBodyRule,
  stringValue,
} from "../src/index.ts";
import type {
  AlterTableStatement,
  CreateIndex,
  CreateTable,
  CreateTableAs,
  CreateTableAsDefinition,
  CreateTableStatement,
  CreateTrigger,
  CreateView,
  CreateVirtualTable,
  DatabaseStatement,
  DataStatement,
  DropStatement,
  Explain,
  IndexTerm,
  SessionStatement,
  SqliteColumnConstraintMembers,
  SqliteSchemaStatements,
  SqliteStatementMembers,
  SqliteTableConstraintMembers,
  Statement,
  StatementMember,
  StatementOf,
  TableConstraint,
  tableConstraint,
  TableDefinition,
  TableOption,
  TriggerAction,
} from "../src/index.ts";
import type {
  BetweenExpression,
  BinaryExpression,
  BindParameter,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnConstraintsOverride,
  ColumnReference,
  ExistsExpression,
  Expression,
  ExpressionMember,
  ExpressionMembers,
  FunctionCall,
  InExpression,
  InQueryExpression,
  InTableExpression,
  NullTestExpression,
  PatternExpression,
  PrimaryExpressionsOverride,
  Query,
  RaiseExpression,
  RaiseIgnoreExpression,
  RaiseMessageExpression,
  RowValueExpression,
  SqliteExpressionMembers,
  SqliteExpressionNode,
  SqliteGrammar,
  StatementDocument,
  SubqueryExpression,
  TableConstraintsOverride,
  UnaryExpression,
} from "../src/index.ts";
import type { SqliteLexicon } from "../src/lexer/lexicon.ts";
import type { Named } from "../src/operators/named-constraint.ts";
import { keyword } from "../src/tokens.ts";
import { mini, arrayExpression as miniArray } from "./fixtures/mini-dialect.ts";
import type {
  ArrayExpression as MiniArrayExpression,
  CommentConstraint as MiniCommentConstraint,
  MiniExpression,
} from "./fixtures/mini-dialect.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<A extends true> = A;
type _SqlRequirements = Assert<
  Equal<Effect.Services<ReturnType<typeof createTable.decode>>, never>
>;
type _SqlErrors = Assert<Equal<Effect.Error<ReturnType<typeof createTable.decode>>, ParseError>>;
type _ExpressionValue = Assert<Equal<Value<typeof expression>, Expression>>;
type _ExpressionRequirements = Assert<
  Equal<Effect.Services<ReturnType<typeof sqlExpression.decode>>, never>
>;
type _ExpressionDecodeErrors = Assert<
  Equal<Effect.Error<ReturnType<typeof sqlExpression.decode>>, ParseError>
>;
type _ExpressionEncodeErrors = Assert<
  Equal<Effect.Error<ReturnType<typeof sqlExpression.encode>>, EncodeError>
>;

// The closed SQLite fixpoint equals the union of default-instantiated nodes.
type DefaultExpressionNodes =
  | RaiseExpression
  | RowValueExpression
  | BindParameter
  | PatternExpression
  | CaseExpression
  | CastExpression
  | CollateExpression
  | InExpression
  | InTableExpression
  | InQueryExpression
  | SubqueryExpression
  | ExistsExpression
  | BetweenExpression
  | FunctionCall
  | LiteralValueNode
  | ColumnReference
  | UnaryExpression
  | BinaryExpression
  | NullTestExpression;
type LiteralValueNode = Value<typeof literalValue>;
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type _DefaultNodes = Assert<MutuallyAssignable<Expression, DefaultExpressionNodes>>;
type _SqliteNodeFixpoint = Assert<MutuallyAssignable<Expression, SqliteExpressionNode<Expression>>>;
type _DefaultQuery = Assert<Equal<Query, Query<Expression>>>;

// A derived dialect closes its own fixpoint; SQLite parents pick it up without casts.
interface ArrayExpression {
  readonly _tag: "ArrayExpression";
  readonly elements: readonly Ext[];
}
type Ext =
  | RaiseIgnoreExpression
  | RaiseMessageExpression<Ext>
  | RowValueExpression<Ext>
  | BindParameter
  | PatternExpression<Ext>
  | CaseExpression<Ext>
  | CastExpression<Ext>
  | CollateExpression<Ext>
  | InExpression<Ext>
  | InTableExpression<Ext>
  | InQueryExpression<Ext>
  | SubqueryExpression<Ext>
  | ExistsExpression<Ext>
  | BetweenExpression<Ext>
  | FunctionCall<Ext>
  | LiteralValueNode
  | ColumnReference
  | UnaryExpression<Ext>
  | BinaryExpression<Ext>
  | NullTestExpression<Ext>
  | ArrayExpression;
type _ExtContainsSqliteNodes = Assert<
  MutuallyAssignable<Ext, SqliteExpressionNode<Ext> | ArrayExpression>
>;
const arrayExpression: ArrayExpression = {
  _tag: "ArrayExpression",
  elements: [{ _tag: "NullLiteral" }],
};
const extendedLeft: BinaryExpression<Ext>["left"] = arrayExpression;
const extendedBinary: Ext = {
  _tag: "BinaryExpression",
  left: arrayExpression,
  operator: "+",
  right: { _tag: "ArrayExpression", elements: [] },
};
type _ExtendedWhere = Assert<
  Equal<Extract<Query<Ext>, { readonly where?: unknown }>["where"], Ext | undefined>
>;
const extendedQuery: Query<Ext> = {
  _tag: "SelectQuery",
  columns: [{ _tag: "ExpressionColumn", expression: arrayExpression }],
  where: extendedBinary,
};
// @ts-expect-error The closed SQLite expression does not contain the derived node.
const sqliteLeft: BinaryExpression["left"] = arrayExpression;
// @ts-expect-error A SQLite query cannot carry the derived node in `where`.
const sqliteQuery: Query = { _tag: "SelectQuery", columns: [], where: arrayExpression };
// A grammar carries its expression type into every codec it exposes.
type _GrammarExpression = Assert<Equal<Value<typeof grammar.expression>, Expression>>;
type _GrammarQuery = Assert<Equal<Value<typeof grammar.queries.schema>, Query>>;
type _DerivedGrammarExpression = Assert<Equal<Value<SqliteGrammar<Ext>["expression"]>, Ext>>;
type _DerivedGrammarQuery = Assert<
  Equal<Value<SqliteGrammar<Ext>["queries"]["from-subquery"]>, Query<Ext>>
>;
// The SQLite forms cover exactly the SQLite nodes: `Ext` needs a member for its own node.
type _SqliteMembersCoverExpression = Assert<
  SqliteExpressionMembers<Expression> extends ExpressionMembers<Expression> ? true : false
>;
type _SqliteMembersDoNotCoverExt = Assert<
  SqliteExpressionMembers<Ext> extends ExpressionMembers<Ext> ? false : true
>;
type _ExtMembersCoverExt = Assert<
  SqliteExpressionMembers<Ext> & {
    readonly ArrayExpression: ExpressionMember<ArrayExpression>;
  } extends ExpressionMembers<Ext>
    ? true
    : false
>;
void extendedLeft;
void extendedQuery;
void sqliteLeft;
void sqliteQuery;

// An expression member must classify its nodes as constants or not.
const arrayMember: ExpressionMember<ArrayExpression> = {
  constant: (value) => (value.elements.length === 0 ? "grouped" : false),
  decode: undefined,
  encode: () => expression.encode({ _tag: "NullLiteral" }),
  precedence: 110,
};
sqliteGrammar<Ext>({ primaryExpressions: (base) => ({ ...base, ArrayExpression: arrayMember }) });
sqliteGrammar<Ext>({
  primaryExpressions: (base) => ({
    ...base,
    // @ts-expect-error A member without its constant classification is not a member.
    ArrayExpression: { decode: undefined, encode: arrayMember.encode, precedence: 110 },
  }),
});
// @ts-expect-error primaryMember requires the constant classification.
primaryMember(literalValue);

// Column constraint members: an added member enters the inferred constraint type,
// and a removed one leaves it, up to the column definition.
interface CommentConstraint {
  readonly _tag: "Comment";
  readonly text: string;
}
const comment: Codec<CommentConstraint> = transform(
  prefixed(keyword("COMMENT"), stringValue, " "),
  {
    decode: (text): CommentConstraint => ({ _tag: "Comment", text }),
    encode: (value: CommentConstraint) => value.text,
  },
);
const g = sqliteGrammar({
  columnConstraints: ({ Collate: _collate, ...base }) => ({ ...base, Comment: comment }),
});
type DerivedConstraint = Value<typeof g.columnDefinition>["constraints"][number];
type _AddedMember = Assert<
  Equal<Extract<DerivedConstraint, { readonly _tag: "Comment" }>, Named<CommentConstraint>>
>;
type _RemovedMember = Assert<
  Equal<Extract<DerivedConstraint, { readonly _tag: "Collate" }>, never>
>;
type _DerivedTags = Assert<
  Equal<
    DerivedConstraint["_tag"],
    | "PrimaryKey"
    | "NotNull"
    | "Unique"
    | "Default"
    | "Check"
    | "References"
    | "Generated"
    | "Comment"
  >
>;
type _DerivedColumnConstraint = Assert<Equal<Value<typeof g.columnConstraint>, DerivedConstraint>>;
// The default grammar keeps the published types.
type SqliteConstraint = Value<typeof grammar.columnDefinition>["constraints"][number];
type _PublishedConstraint = Assert<Equal<Value<typeof columnConstraint>, ColumnConstraint>>;
type _PublishedDefinition = Assert<Equal<Value<typeof columnDefinition>, ColumnDefinition>>;
type _GrammarConstraint = Assert<Equal<SqliteConstraint, ColumnConstraint>>;
type _SqliteTags = Assert<
  Equal<SqliteConstraint["_tag"], Exclude<DerivedConstraint["_tag"], "Comment"> | "Collate">
>;
type _DefaultValue = Assert<
  Equal<Extract<ColumnConstraint, { readonly _tag: "Default" }>["value"], Expression>
>;
// A derived expression type reaches DEFAULT, CHECK and GENERATED.
type ExtConstraint = Value<SqliteGrammar<Ext>["columnDefinition"]>["constraints"][number];
type _ExtDefault = Assert<
  Equal<Extract<ExtConstraint, { readonly _tag: "Default" }>["value"], Ext>
>;
type _ExtCheck = Assert<
  Equal<Extract<ExtConstraint, { readonly _tag: "Check" }>["expression"], Ext>
>;
type _ExtGenerated = Assert<
  Equal<Extract<ExtConstraint, { readonly _tag: "Generated" }>["expression"], Ext>
>;
sqliteGrammar({
  // @ts-expect-error A member's key must be the tag of the constraint it reads.
  columnConstraints: (base) => ({ ...base, Remark: comment }),
});
// @ts-expect-error The derived grammar has no Collate constraint.
g.columnConstraint.encode({ _tag: "Collate", collation: "nocase" });

// The derived constraint reaches CREATE TABLE and the schema statements. A
// document's decode reads a whole source string, so its value is the success
// type of `decode`; `Value` reads the codecs it is built from.
type Decoded<D extends { readonly decode: (source: string) => Effect.Effect<unknown, unknown> }> =
  Effect.Success<ReturnType<D["decode"]>>;
type DerivedCreateTableStatement = Decoded<typeof g.createTableStatement>;
// The declared `StatementDocument` is the type that `document` builds.
type _StatementDocument = Assert<
  Equal<
    StatementDocument<Expression, EncodeError, never>,
    ReturnType<typeof document<Expression, EncodeError, never>>
  >
>;
type _CreateTableStatementDocument = Assert<
  Equal<DerivedCreateTableStatement, Value<typeof g.createTableStatementGrammar>>
>;
type DerivedCreateTable = Extract<DerivedCreateTableStatement, { readonly _tag: "CreateTable" }>;
type DerivedTableConstraint = DerivedCreateTable["columns"][number]["constraints"][number];
type _CreateTableComment = Assert<
  Equal<Extract<DerivedTableConstraint, { readonly _tag: "Comment" }>, Named<CommentConstraint>>
>;
type _CreateTableConstraint = Assert<Equal<DerivedTableConstraint, DerivedConstraint>>;
type _CreateTableWithoutCollate = Assert<
  Equal<Extract<DerivedTableConstraint, { readonly _tag: "Collate" }>, never>
>;
type DerivedStatement = Value<typeof g.schemaGrammar>[number];
type _SchemaDocument = Assert<Equal<Decoded<typeof g.schema>[number], DerivedStatement>>;
type DerivedStatementConstraint = Extract<
  DerivedStatement,
  { readonly _tag: "CreateTable" }
>["columns"][number]["constraints"][number];
type _SchemaComment = Assert<
  Equal<Extract<DerivedStatementConstraint, { readonly _tag: "Comment" }>, Named<CommentConstraint>>
>;
type _SchemaConstraint = Assert<Equal<DerivedStatementConstraint, DerivedConstraint>>;
type _CreateTableGrammar = Assert<
  Equal<Value<typeof g.createTableGrammar>, Decoded<typeof g.createTable>>
>;
type _DerivedTableDefinition = Assert<
  Equal<Value<typeof g.tableDefinition>["columns"][number], Value<typeof g.columnDefinition>>
>;
// A derived expression type reaches table CHECK constraints.
type _ExtTableCheck = Assert<
  Equal<
    Extract<Value<SqliteGrammar<Ext>["tableConstraint"]>, { readonly _tag: "Check" }>["expression"],
    Ext
  >
>;
// Table constraint members: an added member enters the inferred table
// constraint type, and a removed one leaves it, up to CREATE TABLE and the schema.
const t = sqliteGrammar({
  tableConstraints: ({ Check: _check, ...base }) => ({ ...base, Comment: comment }),
});
type DerivedTableDefinitionConstraint = Value<typeof t.tableDefinition>["tableConstraints"][number];
type _AddedTableMember = Assert<
  Equal<
    Extract<DerivedTableDefinitionConstraint, { readonly _tag: "Comment" }>,
    Named<CommentConstraint>
  >
>;
type _RemovedTableMember = Assert<
  Equal<Extract<DerivedTableDefinitionConstraint, { readonly _tag: "Check" }>, never>
>;
type _DerivedTableTags = Assert<
  Equal<
    DerivedTableDefinitionConstraint["_tag"],
    "PrimaryKey" | "Unique" | "ForeignKey" | "Comment"
  >
>;
type _DerivedTableConstraintCodec = Assert<
  Equal<Value<typeof t.tableConstraint>, DerivedTableDefinitionConstraint>
>;
type DerivedCreateTableTableConstraint = Extract<
  Value<typeof t.createTableStatementGrammar>,
  { readonly _tag: "CreateTable" }
>["tableConstraints"][number];
type _CreateTableAddedTableMember = Assert<
  Equal<
    Extract<DerivedCreateTableTableConstraint, { readonly _tag: "Comment" }>,
    Named<CommentConstraint>
  >
>;
type _CreateTableRemovedTableMember = Assert<
  Equal<Extract<DerivedCreateTableTableConstraint, { readonly _tag: "Check" }>, never>
>;
type _CreateTableTableConstraint = Assert<
  Equal<DerivedCreateTableTableConstraint, DerivedTableDefinitionConstraint>
>;
type _SchemaTableConstraint = Assert<
  Equal<
    Extract<
      Value<typeof t.schemaGrammar>[number],
      { readonly _tag: "CreateTable" }
    >["tableConstraints"][number],
    DerivedTableDefinitionConstraint
  >
>;
// The column constraints keep SQLite's forms.
type _TableOverrideColumns = Assert<
  Equal<Value<typeof t.columnConstraint>, Value<typeof grammar.columnConstraint>>
>;
// @ts-expect-error The derived table definition has COMMENT and lacks CHECK.
const sqliteTableDefinition: typeof grammar.tableDefinition = t.tableDefinition;
void sqliteTableDefinition;
// @ts-expect-error The derived grammar has no table Check constraint.
t.tableConstraint.encode({ _tag: "Check", expression: { _tag: "NullLiteral" } });
sqliteGrammar({
  // @ts-expect-error A table member's key must be the tag of the constraint it reads.
  tableConstraints: (base) => ({ ...base, Remark: comment }),
});
// Both overrides, with a derived expression, infer both constraint types.
const extExpressions: PrimaryExpressionsOverride<Ext> = (base) => ({
  ...base,
  ArrayExpression: arrayMember,
});
const both = sqliteGrammar({
  columnConstraints: ({ Collate: _collate, ...base }) => ({ ...base, Comment: comment }),
  primaryExpressions: extExpressions,
  tableConstraints: ({ Check: _check, ...base }) => ({ ...base, Comment: comment }),
});
type BothTable = Extract<
  Value<typeof both.createTableStatementGrammar>,
  { readonly _tag: "CreateTable" }
>;
type _BothTableTags = Assert<
  Equal<BothTable["tableConstraints"][number]["_tag"], DerivedTableDefinitionConstraint["_tag"]>
>;
type _BothColumnTags = Assert<
  Equal<BothTable["columns"][number]["constraints"][number]["_tag"], DerivedConstraint["_tag"]>
>;
type _BothExpression = Assert<Equal<Value<typeof both.expression>, Ext>>;
// Each combination of constraint hooks yields the grammar of its members, and
// a missing hook keeps SQLite's members: none, column only, table only, both.
const none = sqliteGrammar({});
type ColumnHookMembers = typeof g.columnConstraints;
type TableHookMembers = typeof t.tableConstraints;
type _NoHooks = Assert<Equal<typeof none, SqliteGrammar>>;
type _NoHooksDefault = Assert<Equal<typeof grammar, SqliteGrammar>>;
type _ColumnHookTags = Assert<Equal<keyof ColumnHookMembers, DerivedConstraint["_tag"]>>;
type _ColumnHook = Assert<
  Equal<typeof g, SqliteGrammar<Expression, ColumnHookMembers, SqliteTableConstraintMembers>>
>;
type _TableHookTags = Assert<
  Equal<keyof TableHookMembers, DerivedTableDefinitionConstraint["_tag"]>
>;
type _TableHook = Assert<
  Equal<typeof t, SqliteGrammar<Expression, SqliteColumnConstraintMembers, TableHookMembers>>
>;
type _BothHooks = Assert<
  Equal<
    typeof both,
    SqliteGrammar<Ext, typeof both.columnConstraints, typeof both.tableConstraints>
  >
>;
type _BothHookTags = Assert<
  Equal<
    [keyof typeof both.columnConstraints, keyof typeof both.tableConstraints],
    [keyof ColumnHookMembers, keyof TableHookMembers]
  >
>;
// A derived expression without constraint hooks keeps SQLite's members over it.
const derivedNone = sqliteGrammar({ primaryExpressions: extExpressions });
type _DerivedNoHooks = Assert<Equal<typeof derivedNone, SqliteGrammar<Ext>>>;
// A lexicon override changes words, never types: with it, each combination
// yields the same grammar type as without it.
declare const reserveArray: (base: SqliteLexicon) => SqliteLexicon;
const lexiconOnly = sqliteGrammar({ lexicon: reserveArray });
type _LexiconHook = Same<typeof lexiconOnly, typeof none>;
const derivedLexicon = sqliteGrammar({ lexicon: reserveArray, primaryExpressions: extExpressions });
type _DerivedLexiconHook = Same<typeof derivedLexicon, typeof derivedNone>;
// A tableOptions override infers the option type, without casts, through
// CREATE TABLE, CREATE TABLE AS and the schema. The checks compare option
// types, not option arrays: relating two arrays structurally instantiates
// every array method (about 1,800 instantiations).
const optioned = sqliteGrammar({ tableOptions: (base) => [...base, "FOO BAR"] });
type FooOption = TableOption | "FOO BAR";
type OptionOf<Statement> = Statement extends {
  readonly _tag: "CreateTable";
  readonly options?: readonly (infer Option)[];
}
  ? Option
  : never;
type _OptionWords = Assert<Equal<(typeof optioned.tableOptions)[number], FooOption>>;
type _OptionCreateTable = Assert<Equal<OptionOf<Decoded<typeof optioned.createTable>>, FooOption>>;
type _OptionCreateTableStatement = Assert<
  Equal<OptionOf<Decoded<typeof optioned.createTableStatement>>, FooOption>
>;
type _OptionSchema = Assert<
  Equal<OptionOf<Value<typeof optioned.schemaGrammar>[number]>, FooOption>
>;
type _PublishedOption = Assert<
  Equal<OptionOf<Decoded<typeof grammar.schema>[number]>, TableOption>
>;
// An identity override keeps SQLite's options, and so the default grammar type.
const sameOptions = sqliteGrammar({ tableOptions: (base) => base });
type _SameOptions = Same<typeof sameOptions, typeof none>;
// @ts-expect-error The default grammar does not write an option of another grammar.
grammar.createTable.encode({ ...({} as CreateTable), options: ["FOO BAR"] });
// @ts-expect-error The option list holds at least one option.
sqliteGrammar({ tableOptions: () => [] });
// The default grammar keeps the published table constraint forms.
type _PublishedTableConstraints = Assert<
  Equal<typeof grammar.tableConstraints, SqliteTableConstraintMembers>
>;
// The default grammar keeps the published CREATE TABLE and schema types.
type _PublishedCreateTable = Assert<Equal<Decoded<typeof grammar.createTable>, CreateTable>>;
type _PublishedCreateTableStatement = Assert<
  Equal<Decoded<typeof grammar.createTableStatement>, CreateTableStatement>
>;
type _PublishedStatement = Assert<Equal<Value<typeof grammar.schemaGrammar>[number], Statement>>;
type _PublishedTableDefinition = Assert<
  Equal<Value<typeof grammar.tableDefinition>, TableDefinition>
>;
type _PublishedTableConstraint = Assert<Equal<Value<typeof tableConstraint>, TableConstraint>>;
type _DefaultStatement = Assert<
  Equal<
    Statement,
    | CreateTableStatement
    | CreateIndex
    | CreateView
    | CreateTrigger
    | CreateVirtualTable
    | AlterTableStatement
    | DataStatement
    | DropStatement
    | SessionStatement
    | DatabaseStatement
    | Explain<Statement>
  >
>;
g.createTableStatement.encode({
  _tag: "CreateTable",
  columns: [
    {
      // @ts-expect-error The derived CREATE TABLE has no Collate constraint.
      constraints: [{ _tag: "Collate", collation: "nocase" }],
      name: "a",
      typeName: undefined,
    },
  ],
  ifNotExists: false,
  name: "t",
  tableConstraints: [],
  temporary: false,
});

// The test-only mini-dialect (ADR 0002, Decision 5): COMMENT added, COLLATE
// removed and ARRAY added, inferred up to CREATE TABLE from one explicit type
// argument, `MiniExpression`.
type MiniCreateTableStatement = Value<typeof mini.createTableStatementGrammar>;
type _MiniDocument = Assert<
  Equal<Decoded<typeof mini.createTableStatement>, MiniCreateTableStatement>
>;
type MiniColumnConstraint = Extract<
  MiniCreateTableStatement,
  { readonly _tag: "CreateTable" }
>["columns"][number]["constraints"][number];
type _MiniComment = Assert<
  Equal<Extract<MiniColumnConstraint, { readonly _tag: "Comment" }>, Named<MiniCommentConstraint>>
>;
type _MiniWithoutCollate = Assert<
  Equal<Extract<MiniColumnConstraint, { readonly _tag: "Collate" }>, never>
>;
type _MiniConstraintTags = Assert<
  Equal<
    MiniColumnConstraint["_tag"],
    | "PrimaryKey"
    | "NotNull"
    | "Unique"
    | "Default"
    | "Check"
    | "References"
    | "Generated"
    | "Comment"
  >
>;
type _MiniSchemaConstraint = Assert<
  Equal<
    Extract<
      Value<typeof mini.schemaGrammar>[number],
      { readonly _tag: "CreateTable" }
    >["columns"][number]["constraints"][number],
    MiniColumnConstraint
  >
>;
// The derived expression reaches DEFAULT, CHECK, GENERATED and the queries.
type _MiniExpression = Assert<Equal<Value<typeof mini.expression>, MiniExpression>>;
type _MiniDefault = Assert<
  Equal<Extract<MiniColumnConstraint, { readonly _tag: "Default" }>["value"], MiniExpression>
>;
type _MiniCheck = Assert<
  Equal<Extract<MiniColumnConstraint, { readonly _tag: "Check" }>["expression"], MiniExpression>
>;
type _MiniGenerated = Assert<
  Equal<Extract<MiniColumnConstraint, { readonly _tag: "Generated" }>["expression"], MiniExpression>
>;
type _MiniArray = Assert<
  Equal<
    Extract<MiniExpression, { readonly _tag: "ArrayExpression" }>,
    MiniArrayExpression<MiniExpression>
  >
>;
type _MiniQuery = Assert<Equal<Value<typeof mini.queries.result>, Query<MiniExpression>>>;
// CREATE TABLE AS, INDEX, VIEW and TRIGGER read the mini expression and queries.
type MiniStatement = Value<typeof mini.schemaGrammar>[number];
type _MiniSchemaDocument = Assert<Equal<Decoded<typeof mini.schema>[number], MiniStatement>>;
type MiniIndex = Extract<MiniStatement, { readonly _tag: "CreateIndex" }>;
type _MiniIndex = Assert<Equal<MiniIndex, CreateIndex<MiniExpression>>>;
type _MiniIndexTerm = Assert<Equal<MiniIndex["terms"][number], IndexTerm<MiniExpression>>>;
type _MiniIndexTermExpression = Assert<
  Equal<MiniIndex["terms"][number]["expression"], MiniExpression>
>;
type _MiniIndexWhere = Assert<Equal<MiniIndex["where"], MiniExpression | undefined>>;
type MiniView = Extract<MiniStatement, { readonly _tag: "CreateView" }>;
type _MiniView = Assert<Equal<MiniView, CreateView<MiniExpression>>>;
type _MiniViewQuery = Assert<Equal<MiniView["query"], Query<MiniExpression>>>;
type MiniTrigger = Extract<MiniStatement, { readonly _tag: "CreateTrigger" }>;
type _MiniTrigger = Assert<Equal<MiniTrigger, CreateTrigger<MiniExpression>>>;
type _MiniTriggerWhen = Assert<Equal<MiniTrigger["when"], MiniExpression | undefined>>;
type MiniTriggerAction = MiniTrigger["actions"][number];
type _MiniTriggerAction = Assert<Equal<MiniTriggerAction, TriggerAction<MiniExpression>>>;
type _MiniTriggerSelect = Assert<
  Equal<
    Extract<MiniTriggerAction, { readonly _tag: "TriggerSelect" }>["value"],
    Query<MiniExpression>
  >
>;
type _MiniTriggerAssignment = Assert<
  Equal<
    Extract<
      MiniTriggerAction,
      { readonly _tag: "TriggerUpdate" }
    >["value"]["assignments"][number]["value"],
    MiniExpression
  >
>;
type _MiniTriggerDelete = Assert<
  Equal<
    Extract<MiniTriggerAction, { readonly _tag: "TriggerDelete" }>["value"]["where"],
    MiniExpression | undefined
  >
>;
type MiniTableAs = Extract<MiniStatement, { readonly _tag: "CreateTableAs" }>;
type _MiniTableAs = Assert<Equal<MiniTableAs, CreateTableAs<MiniExpression>>>;
type _MiniTableAsQuery = Assert<Equal<MiniTableAs["query"], Query<MiniExpression>>>;
type _MiniCreateTableStatementAs = Assert<
  Equal<
    Extract<MiniCreateTableStatement, { readonly _tag: "CreateTableAs" }>,
    CreateTableAs<MiniExpression>
  >
>;
type _MiniSchemaStatements = Assert<
  Equal<
    Exclude<MiniStatement, { readonly _tag: "CreateTable" }>,
    | CreateTableAs<MiniExpression>
    | CreateIndex<MiniExpression>
    | CreateView<MiniExpression>
    | CreateTrigger<MiniExpression>
    | CreateVirtualTable
    | AlterTableStatement<ColumnDefinition<MiniColumnConstraint>, MiniExpression>
    | DataStatement<MiniExpression>
    | DropStatement
    | SessionStatement
    | DatabaseStatement<MiniExpression>
    | Explain<MiniStatement>
  >
>;
// The default grammar's statements keep the published SQLite types.
type SqliteStatement = Value<typeof grammar.schemaGrammar>[number];
type _SqliteIndex = Assert<
  Equal<Extract<SqliteStatement, { readonly _tag: "CreateIndex" }>, CreateIndex>
>;
type _SqliteView = Assert<
  Equal<Extract<SqliteStatement, { readonly _tag: "CreateView" }>, CreateView>
>;
type _SqliteTrigger = Assert<
  Equal<Extract<SqliteStatement, { readonly _tag: "CreateTrigger" }>, CreateTrigger>
>;
type _SqliteTableAs = Assert<
  Equal<Extract<SqliteStatement, { readonly _tag: "CreateTableAs" }>, CreateTableAs>
>;
type _PublishedIndexDefault = Assert<Equal<CreateIndex, CreateIndex<Expression>>>;
type _PublishedIndexTerm = Assert<Equal<IndexTerm["expression"], Expression>>;
type _PublishedViewQuery = Assert<Equal<CreateView["query"], Query>>;
type _PublishedTriggerWhen = Assert<Equal<CreateTrigger["when"], Expression | undefined>>;
type _PublishedTriggerAction = Assert<Equal<CreateTrigger["actions"][number], TriggerAction>>;
type _PublishedTableAsQuery = Assert<Equal<CreateTableAs["query"], Query>>;
type _PublishedTableAsDefinition = Assert<
  Equal<CreateTableAsDefinition, Pick<CreateTableAs, "_tag" | "query">>
>;
type _PublishedSchemaStatements = Assert<
  Equal<SqliteSchemaStatements, SqliteSchemaStatements<Expression>>
>;
type _PublishedStatementSelf = Assert<
  Equal<Statement, Statement<CreateTableStatement, Expression>>
>;
type _PublishedCreateTableStatementSelf = Assert<
  Equal<CreateTableStatement, CreateTableStatement<TableDefinition, Expression>>
>;
// Statement kinds (ADR 0002, Decision 9). Under fallback F2 the grammar types
// `schema` through the fixed `Statement`: the union of the member values equals it.
type _StatementOfMembers = Same<StatementOf<SqliteStatementMembers>, Statement>;
declare const tableStatement: Codec<CreateTableStatement>;
const tableMember: StatementMember<CreateTableStatement> = {
  codec: tableStatement,
  modifiers: ["TEMP"],
  tags: { CreateTable: true, CreateTableAs: true },
};
const tableWithoutAs: StatementMember<CreateTableStatement> = {
  codec: tableStatement,
  modifiers: ["TEMP"],
  // @ts-expect-error The TABLE codec also writes CreateTableAs.
  tags: { CreateTable: true },
};
void tableMember;
void tableWithoutAs;
const miniArrayNode: MiniExpression = {
  _tag: "ArrayExpression",
  elements: [{ _tag: "NullLiteral" }],
};
const miniIndex: CreateIndex<MiniExpression> = {
  _tag: "CreateIndex",
  ifNotExists: false,
  name: "i",
  table: "t",
  terms: [{ expression: miniArrayNode }],
  unique: false,
};
// @ts-expect-error A SQLite index term cannot hold the mini ARRAY node.
const sqliteIndex: CreateIndex = miniIndex;
// @ts-expect-error The statements over the mini expression are not the SQLite ones.
const sqliteStatements: SqliteSchemaStatements = sqliteSchemaStatements(mini);
const miniStatements: SqliteSchemaStatements<
  MiniExpression,
  ColumnDefinition<MiniColumnConstraint>
> = sqliteSchemaStatements(mini);
void sqliteIndex;
void sqliteStatements;
void miniStatements;
// A mini codec is not a SQLite codec.
// @ts-expect-error The mini CREATE TABLE has COMMENT and ARRAY, and lacks COLLATE.
const sqliteCreateTable: typeof grammar.createTableStatementGrammar =
  mini.createTableStatementGrammar;
// @ts-expect-error The mini column constraint is not the SQLite one.
const sqliteColumnConstraint: typeof grammar.columnConstraint = mini.columnConstraint;
// @ts-expect-error The mini expression is not the SQLite one.
const sqliteExpression: typeof grammar.expression = mini.expression;
void sqliteCreateTable;
void sqliteColumnConstraint;
void sqliteExpression;
// An ARRAY member must carry its precedence and its constant classification.
const withoutPrecedence: PrimaryExpressionsOverride<MiniExpression> = (base, self) => ({
  // @ts-expect-error An ARRAY member without its precedence is not a member.
  ArrayExpression: { constant: "grouped", ...miniArray(self) },
  ...base,
});
const withoutConstant: PrimaryExpressionsOverride<MiniExpression> = (base, self) => ({
  // @ts-expect-error An ARRAY member without its constant classification is not a member.
  ArrayExpression: { ...miniArray(self), precedence: 110 },
  ...base,
});
const withBoth: PrimaryExpressionsOverride<MiniExpression> = (base, self) => ({
  ArrayExpression: {
    ...miniArray(self),
    constant: false,
    precedence: 110,
  },
  ...base,
});
void withoutPrecedence;
void withoutConstant;
void withBoth;
// `lexical` is the last argument of `primaryExpressions`: an override written
// with the former three parameters still is one, and so are the mini fixture's
// and `withBoth` above, with two.
const threeParameters: PrimaryExpressionsOverride = (base, _self, _context) => base;
const fourParameters: PrimaryExpressionsOverride = (base, _self, _context, _: SqliteLexical) =>
  base;
void threeParameters;
void fourParameters;
// Likewise, `lexical` is the last argument of the constraint hooks: overrides
// written with the former single parameter still are ones.
const oneColumnParameter: ColumnConstraintsOverride = (base) => base;
const twoColumnParameters: ColumnConstraintsOverride = (base, _: SqliteLexical) => base;
const oneTableParameter: TableConstraintsOverride = (base) => base;
const twoTableParameters: TableConstraintsOverride = (base, _: SqliteLexical) => base;
void oneColumnParameter;
void twoColumnParameters;
void oneTableParameter;
void twoTableParameters;
// TypeScript infers no type argument of a call that passes one: with `Self`
// passed to `sqliteGrammar`, the constraint type stays SQLite's. The fixture
// annotates its expression override instead, and the call infers both.
sqliteGrammar<MiniExpression>({
  // @ts-expect-error The SQLite constraint type requires COLLATE.
  columnConstraints: ({ Collate: _removed, ...base }) => base,
  primaryExpressions: withBoth,
});

// @ts-expect-error Value is a string, not a number.
literalValue.encode({ _tag: "StringLiteral", value: 42 });
// @ts-expect-error Numeric SQL spelling is deliberately not a JavaScript number.
expression.encode({ _tag: "NumericLiteral", value: 42 });
// @ts-expect-error Only supported SQLite operators can be constructed.
expression.encode({ _tag: "UnaryExpression", operand: { _tag: "NullLiteral" }, operator: "!" });

type _DiffRequirements = Assert<Equal<Effect.Services<ReturnType<typeof diffDatabases>>, never>>;
type _DiffErrors = Assert<Equal<Effect.Error<ReturnType<typeof diffDatabases>>, SchemaDiffError>>;

type _PlanRequirements = Assert<Equal<Effect.Services<ReturnType<typeof lowerMigration>>, never>>;
type _PlanErrors = Assert<
  Equal<
    Effect.Error<ReturnType<typeof lowerMigration>>,
    SchemaDiffError | EncodeError | MigrationPlanError
  >
>;
type _MigrationEncodeErrors = Assert<
  Equal<Effect.Error<ReturnType<typeof encodeMigration>>, EncodeError>
>;

// The published lexical codecs come from the default grammar with unchanged types.
// Mutual assignability: cheaper than `Equal`, and exact for these declared codec types.
type Same<A extends B, B extends C, C = A> = [A, B, C];
// @ts-expect-error A wider type is not the same type.
type _SameIsMutual = Same<Codec<string>, Codec<string, unknown>>;
// @ts-expect-error A narrower type is not the same type.
type _SameIsMutualBack = Same<Codec<"a">, Codec<string>>;
type _PublishedIdentifier = Same<typeof publishedIdentifier, Codec<string>>;
type _PublishedColumnType = Same<typeof publishedColumnType, Codec<ColumnType>>;
type _PublishedTableReference = Same<typeof publishedTableReference, Codec<TableReference>>;
type _PublishedForeignKeyClause = Same<typeof publishedForeignKeyClause, Codec<ForeignKeyClause>>;
type _ColumnTypeIsString = Same<ColumnType, string>;
type _GrammarLexicon = Same<(typeof grammar)["lexicon"], SqliteLexicon>;
type _GrammarLexical = Same<(typeof grammar)["lexical"], SqliteLexical>;
type _DerivedGrammarLexical = Same<SqliteGrammar<Ext>["lexical"], SqliteLexical>;
type _CastTypeName = Same<SqliteLexical["typeNames"]["cast"], Codec<ColumnType>>;

// @ts-expect-error A statement rule needs at least one member.
statementBodyRule({});

// @ts-expect-error Diff orchestration is owned by the consumer, not exported by the dialect.
import { diffSchemas } from "../src/index.ts";
// @ts-expect-error Logical planning is owned by core, not exported by the dialect.
import { planMigration } from "../src/index.ts";

void diffSchemas;
void planMigration;
