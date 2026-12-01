// The DuckDB dialect's public entry point. The grammar grows with the slices of ADR 0013
// (Decision 10); the `dialect` record arrives with the model and lowering slices.
export { duckdbGrammar, expression, grammar, typeName } from "./grammar.ts";
export type { DuckdbGrammar } from "./grammar.ts";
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
