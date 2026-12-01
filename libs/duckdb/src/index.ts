// The DuckDB dialect's public entry point. The grammar grows with the slices of ADR 0013
// (Decision 10); the `dialect` record arrives with the model and lowering slices.
export { duckdbGrammar, grammar, typeName } from "./grammar.ts";
export type { DuckdbGrammar } from "./grammar.ts";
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
