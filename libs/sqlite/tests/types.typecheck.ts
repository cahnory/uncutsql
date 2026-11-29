import type { Effect } from "effect";

import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Value } from "@uncutsql/codec";
import type { diffDatabases, SchemaDiffError } from "@uncutsql/core";

import type {
  createTable,
  encodeMigration,
  grammar,
  lowerMigration,
  MigrationPlanError,
  sqlExpression,
} from "../src/index.ts";
import { expression, literalValue } from "../src/index.ts";
import type {
  BetweenExpression,
  BinaryExpression,
  BindParameter,
  CaseExpression,
  CastExpression,
  CollateExpression,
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
  Query,
  RaiseExpression,
  RaiseIgnoreExpression,
  RaiseMessageExpression,
  RowValueExpression,
  SqliteExpressionMembers,
  SqliteExpressionNode,
  SqliteGrammar,
  SubqueryExpression,
  UnaryExpression,
} from "../src/index.ts";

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

// @ts-expect-error Diff orchestration is owned by the consumer, not exported by the dialect.
import { diffSchemas } from "../src/index.ts";
// @ts-expect-error Logical planning is owned by core, not exported by the dialect.
import { planMigration } from "../src/index.ts";

void diffSchemas;
void planMigration;
