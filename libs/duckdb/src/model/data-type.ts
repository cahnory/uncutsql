import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";

import { primitiveTypeNames, typeNameProblem } from "../codecs/type-name.ts";
import type { PrimitiveTypeName, TypeField, TypeName } from "../codecs/type-name.ts";
import { typeName } from "../grammar.ts";
import { lowercaseAscii } from "../lexer/characters.ts";

/** A struct field or union member of the model: `key` is the ASCII-folded `name`. */
export type DuckdbDataTypeField = {
  readonly key: string;
  readonly name: string;
  readonly type: DuckdbDataType;
};

/**
 * The model value of a column type (ADR 0013 Decision 5), a structured `SchemaValue` with the
 * lower-case canonical names. Order lives in arrays, `decimal` always carries its precision and
 * scale, and an alias never reaches the model. It is a type alias, not an interface, so it stays
 * assignable to `SchemaValue`.
 */
export type DuckdbDataType =
  | { readonly name: PrimitiveTypeName }
  | { readonly name: "decimal"; readonly precision: number; readonly scale: number }
  | { readonly name: "enum"; readonly values: readonly string[] }
  | { readonly element: DuckdbDataType; readonly name: "list" }
  | { readonly element: DuckdbDataType; readonly length: number; readonly name: "array" }
  | { readonly fields: readonly DuckdbDataTypeField[]; readonly name: "struct" }
  | { readonly key: DuckdbDataType; readonly name: "map"; readonly value: DuckdbDataType }
  | { readonly members: readonly DuckdbDataTypeField[]; readonly name: "union" };

const toFields = (fields: readonly TypeField[]): DuckdbDataTypeField[] =>
  fields.map((field) => ({
    key: lowercaseAscii(field.name),
    name: field.name,
    type: toDataType(field.type),
  }));

/** The model value of a type-name AST. */
export const toDataType = (type: TypeName): DuckdbDataType => {
  switch (type.name) {
    case "decimal":
      return { name: "decimal", precision: type.precision, scale: type.scale };
    case "enum":
      return { name: "enum", values: [...type.values] };
    case "list":
      return { element: toDataType(type.element), name: "list" };
    case "array":
      return { element: toDataType(type.element), length: type.length, name: "array" };
    case "struct":
      return { fields: toFields(type.fields), name: "struct" };
    case "union":
      return { members: toFields(type.members), name: "union" };
    case "map":
      return { key: toDataType(type.key), name: "map", value: toDataType(type.value) };
    default:
      return { name: type.name };
  }
};

/** The keys each kind of value holds, `name` included. */
const shapes: Readonly<Record<string, readonly string[]>> = {
  array: ["element", "length", "name"],
  decimal: ["name", "precision", "scale"],
  enum: ["name", "values"],
  list: ["element", "name"],
  map: ["key", "name", "value"],
  struct: ["fields", "name"],
  union: ["members", "name"],
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sameKeys = (value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean => {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, index) => key === keys[index]);
};

const refuse = (value: unknown, reason: string): Result.Result<never, EncodeError> =>
  Result.fail(
    new EncodeError({
      message: `unsupported DuckDB column data type ${JSON.stringify(value)}: ${reason}`,
    }),
  );

const fromFields = (fields: unknown): Result.Result<TypeField[], EncodeError> => {
  if (!Array.isArray(fields)) {
    return refuse(fields, "fields and members are arrays");
  }
  const result: TypeField[] = [];
  for (const field of fields as readonly unknown[]) {
    if (!isRecord(field) || !sameKeys(field, ["key", "name", "type"])) {
      return refuse(field, "a field is { key, name, type }");
    }
    const { key, name } = field;
    if (typeof name !== "string" || key !== lowercaseAscii(name)) {
      return refuse(field, "key is the ASCII-folded name");
    }
    const type = fromDataType(field["type"]);
    if (Result.isFailure(type)) {
      return Result.fail(type.failure);
    }
    result.push({ name, type: type.success });
  }
  return Result.succeed(result);
};

/**
 * The type-name AST of a model value: the inverse of `toDataType`. A value outside
 * `DuckdbDataType` (an unknown name, a missing or extra key, a field object instead of an array,
 * a `key` that is not the folded name, or a parameter out of range) fails with an `EncodeError`.
 */
export const fromDataType = (value: unknown): Result.Result<TypeName, EncodeError> => {
  if (!isRecord(value) || typeof value["name"] !== "string") {
    return refuse(value, "expected { name, … }");
  }
  const name = value["name"];
  const primitive = (primitiveTypeNames as readonly string[]).includes(name);
  const shape = primitive ? ["name"] : Object.hasOwn(shapes, name) ? shapes[name] : undefined;
  if (shape === undefined) {
    return refuse(value, `unknown name ${name}`);
  }
  if (!sameKeys(value, shape)) {
    return refuse(value, `${name} has exactly ${shape.join(", ")}`);
  }
  const child = (key: string) => fromDataType(value[key]);
  let node: Result.Result<TypeName, EncodeError>;
  switch (name) {
    case "list":
      node = Result.map(child("element"), (element) => ({ element, name: "list" }));
      break;
    case "array":
      node = Result.map(child("element"), (element) => ({
        element,
        length: value["length"] as number,
        name: "array",
      }));
      break;
    case "map":
      node = Result.flatMap(child("key"), (key) =>
        Result.map(child("value"), (inner) => ({ key, name: "map", value: inner })),
      );
      break;
    case "struct":
      node = Result.map(fromFields(value["fields"]), (fields) => ({ fields, name: "struct" }));
      break;
    case "union":
      node = Result.map(fromFields(value["members"]), (members) => ({ members, name: "union" }));
      break;
    case "enum":
      node = Array.isArray(value["values"])
        ? Result.succeed({ name: "enum", values: [...(value["values"] as string[])] })
        : refuse(value, "values is an array");
      break;
    case "decimal":
      node = Result.succeed({
        name: "decimal",
        precision: value["precision"] as number,
        scale: value["scale"] as number,
      });
      break;
    default:
      node = Result.succeed({ name: name as PrimitiveTypeName });
  }
  return Result.flatMap(node, (type) => {
    const problem = typeNameProblem(type);
    return problem === undefined ? Result.succeed(type) : refuse(value, problem);
  });
};

/**
 * The canonical upper-case spelling of a model value, which is the text of
 * `duckdb_columns().data_type` (P8). A value outside `DuckdbDataType` fails with an `EncodeError`.
 */
export const formatDataType = (value: unknown): Effect.Effect<string, EncodeError> => {
  const type = fromDataType(value);
  return Result.isFailure(type) ? Effect.fail(type.failure) : typeName.encode(type.success);
};
