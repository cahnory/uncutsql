import { Data, Result } from "effect";

import { typeNames } from "../codecs/type-name.ts";
import type { TypeName } from "../codecs/type-name.ts";

/** The `format_type` names of ADR 0003 Decision 3. `float(p)` is normalized away. */
export type DataTypeName = Exclude<TypeName["name"], "float">;

/**
 * The canonical model value of a column type: `{ name, modifiers?, dimensions? }`. Modifiers
 * are the ones `format_type` prints (`numeric(p)` becomes `[p, 0]`, bare `character` becomes
 * `[1]`), and `dimensions` is the array dimension count, without sizes. Absent fields are
 * omitted, so equal types give deeply equal values.
 */
export type DataType = {
  readonly dimensions?: number;
  readonly modifiers?: readonly number[];
  readonly name: DataTypeName;
};

export class DataTypeError extends Data.TaggedError("DataTypeError")<{
  readonly message: string;
}> {}

const maxLength = 10_485_760;

const outOfRange = (message: string) => Result.fail(new DataTypeError({ message }));

const inRange = (value: number, min: number, max: number): boolean => value >= min && value <= max;

/** The canonical name and modifiers of the base type, with PostgreSQL's bounds. */
const base = (
  type: TypeName,
): Result.Result<Pick<DataType, "modifiers" | "name">, DataTypeError> => {
  const [first, second] = type.modifiers ?? [];
  switch (type.name) {
    case "float":
      if (first === undefined) {
        return Result.succeed({ name: "double precision" });
      }
      if (!inRange(first, 1, 53)) {
        return outOfRange(`precision for type float must be between 1 and 53, got ${first}`);
      }
      return Result.succeed({ name: first <= 24 ? "real" : "double precision" });
    case "numeric":
      if (first === undefined) {
        return Result.succeed({ name: "numeric" });
      }
      if (!inRange(first, 1, 1000)) {
        return outOfRange(`NUMERIC precision ${first} must be between 1 and 1000`);
      }
      if (second !== undefined && !inRange(second, 0, 1000)) {
        return outOfRange(`NUMERIC scale ${second} must be between 0 and 1000`);
      }
      return Result.succeed({ modifiers: [first, second ?? 0], name: "numeric" });
    case "character":
    case "character varying": {
      const length = first ?? (type.name === "character" ? 1 : undefined);
      if (length === undefined) {
        return Result.succeed({ name: type.name });
      }
      if (!inRange(length, 1, maxLength)) {
        return outOfRange(`length for type ${type.name} must be between 1 and ${maxLength}`);
      }
      return Result.succeed({ modifiers: [length], name: type.name });
    }
    case "time without time zone":
    case "time with time zone":
    case "timestamp without time zone":
    case "timestamp with time zone":
    case "interval":
      if (first === undefined) {
        return Result.succeed({ name: type.name });
      }
      if (!inRange(first, 0, 6)) {
        return outOfRange(`precision for type ${type.name} must be between 0 and 6`);
      }
      return Result.succeed({ modifiers: [first], name: type.name });
    default:
      return type.modifiers === undefined
        ? Result.succeed({ name: type.name })
        : outOfRange(`type ${type.name} takes no modifiers`);
  }
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The type-name AST that writes a model value back: the inverse of `toDataType` on its image.
 * A value of another shape, an unknown name or extra fields fail; values whose modifiers
 * `toDataType` would normalize differently are caught by the caller's reparse.
 */
export const fromDataType = (value: unknown): Result.Result<TypeName, DataTypeError> => {
  const invalid = () =>
    Result.fail(
      new DataTypeError({ message: `unsupported column data type ${JSON.stringify(value)}` }),
    );
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !["dimensions", "modifiers", "name"].includes(key)) ||
    typeof value["name"] !== "string" ||
    value["name"] === "float" ||
    !(typeNames as readonly string[]).includes(value["name"])
  ) {
    return invalid();
  }
  const { dimensions, modifiers } = value;
  if (
    (modifiers !== undefined &&
      (!Array.isArray(modifiers) ||
        modifiers.length === 0 ||
        !modifiers.every((item) => Number.isSafeInteger(item) && item >= 0))) ||
    (dimensions !== undefined && !(Number.isSafeInteger(dimensions) && (dimensions as number) > 0))
  ) {
    return invalid();
  }
  return Result.succeed({
    name: value["name"] as TypeName["name"],
    ...(modifiers === undefined ? {} : { modifiers: [...(modifiers as number[])] }),
    ...(dimensions === undefined
      ? {}
      : { dimensions: Array.from({ length: dimensions as number }, () => ({})) }),
  });
};

/** Maps a type-name AST to its canonical model value, or fails when a modifier is out of range. */
export const toDataType = (type: TypeName): Result.Result<DataType, DataTypeError> =>
  Result.map(base(type), ({ modifiers, name }) => ({
    name,
    ...(modifiers === undefined ? {} : { modifiers }),
    ...(type.dimensions === undefined || type.dimensions.length === 0
      ? {}
      : { dimensions: type.dimensions.length }),
  }));
