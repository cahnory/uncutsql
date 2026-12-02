import { Data, Result } from "effect";

import { charsetTypes, typeNames, typeParameters } from "../codecs/type-name.ts";
import type { TypeName, TypeNameKey } from "../codecs/type-name.ts";
import { mysqlCharsetRules, noCharsetMessage } from "./charsets.ts";
import type { CharsetError, CharsetRules } from "./charsets.ts";

type IntegerName = "tinyint" | "smallint" | "mediumint" | "int" | "bigint";
type TextName = "tinytext" | "text" | "mediumtext" | "longtext";
type BlobName = "tinyblob" | "blob" | "mediumblob" | "longblob";

/** A canonical charset and collation: both present, or both absent. */
type Charset = { readonly charset?: string; readonly collation?: string };

/**
 * The canonical model value of a column type (ADR 0009 Decision 4): `{ name, … }` with only the
 * listed parameters, defaults filled in. `unsigned` is present only when declared. `charset` and
 * `collation` are present only on charset types, and only when declared: table and database
 * inheritance is resolved by `toDatabaseSchema`.
 */
export type DataType =
  | { readonly name: IntegerName; readonly unsigned?: true }
  | { readonly name: "boolean" | "float" | "double" | "date" | "year" | "json" | BlobName }
  | { readonly name: "decimal"; readonly precision: number; readonly scale: number }
  | { readonly fsp: number; readonly name: "time" | "datetime" | "timestamp" }
  | ({ readonly length: number; readonly name: "char" | "varchar" } & Charset)
  | { readonly length: number; readonly name: "binary" | "varbinary" }
  | ({ readonly name: TextName } & Charset)
  | ({ readonly name: "enum" | "set"; readonly values: readonly string[] } & Charset);

export class DataTypeError extends Data.TaggedError("DataTypeError")<{
  readonly message: string;
}> {}

const fail = (message: string) => Result.fail(new DataTypeError({ message }));

const inRange = (value: number, min: number, max: number): boolean => value >= min && value <= max;

/** The most characters (or bytes) each length-typed name accepts. */
const maxLengths: Partial<Record<TypeNameKey, number>> = {
  binary: 255,
  char: 255,
  varbinary: 65_535,
  varchar: 65_535,
};

/** The base value with defaults and MySQL's bounds, without charset. */
const base = (type: TypeName): Result.Result<DataType, DataTypeError> => {
  const { name } = type;
  switch (name) {
    case "decimal": {
      const precision = type.precision ?? 10;
      const scale = type.scale ?? 0;
      if (!inRange(precision, 1, 65)) {
        return fail(`DECIMAL precision ${precision} must be between 1 and 65`);
      }
      if (!inRange(scale, 0, 30) || scale > precision) {
        return fail(`DECIMAL scale ${scale} must be between 0 and 30 and at most the precision`);
      }
      return Result.succeed({ name, precision, scale });
    }
    case "time":
    case "datetime":
    case "timestamp": {
      const fsp = type.fsp ?? 0;
      return inRange(fsp, 0, 6)
        ? Result.succeed({ fsp, name })
        : fail(`${name.toUpperCase()} fractional seconds precision ${fsp} must be between 0 and 6`);
    }
    case "char":
    case "varchar":
    case "binary":
    case "varbinary": {
      const length = type.length ?? 1;
      const max = maxLengths[name]!;
      return length <= max
        ? Result.succeed({ length, name })
        : fail(`${name.toUpperCase()} length ${length} must be at most ${max}`);
    }
    case "enum":
    case "set": {
      // MySQL deletes the trailing spaces of members when it creates the column.
      const values = (type.values ?? []).map((value) => value.replace(/(?<! ) +$/, ""));
      const max = name === "enum" ? 65_535 : 64;
      return inRange(values.length, 1, max)
        ? Result.succeed({ name, values })
        : fail(`${name.toUpperCase()} has between 1 and ${max} values`);
    }
    case "tinyint":
    case "smallint":
    case "mediumint":
    case "int":
    case "bigint":
      return Result.succeed(type.unsigned === true ? { name, unsigned: true } : { name });
    default:
      return Result.succeed({ name });
  }
};

/**
 * Maps a type-name AST to its canonical model value. A parameter out of MySQL's range, an
 * unknown charset or collation, a collation of another charset, `CHARACTER SET binary`, and a
 * charset or collation on a type without one are diagnostics. `charsets` resolves the pair, MySQL's
 * table by default.
 */
export const toDataType = (
  type: TypeName,
  charsets: CharsetRules = mysqlCharsetRules,
): Result.Result<DataType, DataTypeError | CharsetError> =>
  Result.flatMap(base(type), (value): Result.Result<DataType, DataTypeError | CharsetError> => {
    const declared = type.charset !== undefined || type.collation !== undefined;
    if (!charsetTypes.has(type.name)) {
      return declared ? fail(noCharsetMessage(type.name)) : Result.succeed(value);
    }
    return Result.map(charsets.resolveCharsetPair(type), (pair) =>
      pair === undefined ? value : ({ ...value, ...pair } as DataType),
    );
  });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The type-name AST that writes a model value back: the inverse of `toDataType` on its image.
 * It writes every parameter explicitly except `fsp` 0. A value of another shape fails; values
 * out of range are caught by the caller's reparse.
 */
export const fromDataType = (value: unknown): Result.Result<TypeName, DataTypeError> => {
  const invalid = () => fail(`unsupported column data type ${JSON.stringify(value)}`);
  if (!isRecord(value) || !(typeNames as readonly unknown[]).includes(value["name"])) {
    return invalid();
  }
  const name = value["name"] as TypeNameKey;
  const parameters: readonly string[] = typeParameters(name);
  const charset = charsetTypes.has(name);
  const allowed = [...parameters, "name", ...(charset ? ["charset", "collation"] : [])];
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    return invalid();
  }
  const { collation, fsp, length, precision, scale, unsigned, values } = value;
  const declared = value["charset"];
  if (
    (declared === undefined) !== (collation === undefined) ||
    (declared !== undefined && typeof declared !== "string") ||
    (collation !== undefined && typeof collation !== "string")
  ) {
    return invalid();
  }
  if (
    (parameters.includes("length") && !isCount(length)) ||
    (name === "decimal" && !(isCount(precision) && isCount(scale))) ||
    (parameters.includes("fsp") && !isCount(fsp)) ||
    (unsigned !== undefined && unsigned !== true) ||
    (parameters.includes("values") &&
      !(
        Array.isArray(values) &&
        values.length > 0 &&
        values.every((item) => typeof item === "string")
      ))
  ) {
    return invalid();
  }
  return Result.succeed({
    name,
    ...(parameters.includes("length") ? { length: length as number } : {}),
    ...(name === "decimal" ? { precision: precision as number, scale: scale as number } : {}),
    ...(fsp === undefined || fsp === 0 ? {} : { fsp: fsp as number }),
    ...(unsigned === true ? { unsigned: true as const } : {}),
    ...(parameters.includes("values") ? { values: [...(values as string[])] } : {}),
    ...(value["charset"] === undefined ? {} : { charset: value["charset"] as string }),
    ...(collation === undefined ? {} : { collation: collation as string }),
  });
};
