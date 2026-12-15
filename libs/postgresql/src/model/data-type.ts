import { Data, Result } from "effect";

import { isRecord } from "@uncutsql/core/utils";

import type { CatalogRowType } from "../codecs/builtin-type-names.ts";
import {
  intervalFullPrecision,
  intervalRanges,
  isBuiltinTypeName,
  isPseudoTypeName,
  isUserTypeName,
} from "../codecs/type-name.ts";
import type { BuiltinTypeName, TypeName, TypeNameKey } from "../codecs/type-name.ts";
import { extensionType } from "./extensions/catalog.ts";
import { defaultNamespace } from "./identity.ts";

/** The `format_type` names of ADR 0003 Decision 3 and ADR 0057 Decision 4. `float(p)` is normalized away. */
export type DataTypeName = Exclude<TypeNameKey, "float">;

/**
 * The canonical model value of a built-in column type: `{ name, modifiers?, dimensions? }`.
 * Modifiers are the ones `format_type` prints (`numeric(p)` becomes `[p, 0]`, bare `character`
 * becomes `[1]`), and `dimensions` is the array dimension count, without sizes. `interval` with
 * fields has the modifiers `[range mask, precision]` (`intervalRanges`, `intervalFullPrecision`),
 * and `interval(p)` has `[p]`. Absent fields are omitted, so equal types give deeply equal values.
 * A built-in type has no schema. A system catalog row type (`pg_class`) is one too.
 */
export type BuiltinDataType = {
  readonly dimensions?: number;
  readonly kind?: never;
  readonly modifiers?: readonly number[];
  readonly name: CatalogRowType | DataTypeName;
  readonly schema?: never;
};

/**
 * A type of the extension catalog (ADR 0026 Decision 3), with the schema it resolves to: the
 * written qualifier, or `public` when unqualified.
 */
export type ExtensionDataType = {
  readonly dimensions?: number;
  readonly kind?: never;
  readonly modifiers?: readonly number[];
  readonly name: string;
  readonly schema: string;
};

/**
 * A reference to a managed or external enum (ADR 0028 Decision 3), with its resolved schema. The
 * `kind` tag tells it from a catalog type without the model. Casts in model expressions hold it
 * too.
 */
export type EnumDataType = {
  readonly dimensions?: number;
  readonly kind: "enum";
  readonly modifiers?: never;
  readonly name: string;
  readonly schema: string;
};

/**
 * A reference to a composite type of the schema (ADR 0057 Decision 5), with its resolved schema, as
 * `EnumDataType` refers to an enum. Its value domain is `anything`.
 */
export type CompositeDataType = {
  readonly dimensions?: number;
  readonly kind: "composite";
  readonly modifiers?: never;
  readonly name: string;
  readonly schema: string;
};

/**
 * A reference to a domain of the schema (ADR 0057 Decision 7), with its resolved schema. Typing goes
 * through the domain's base type; the domain itself says what the column refuses.
 */
export type DomainDataType = {
  readonly dimensions?: number;
  readonly kind: "domain";
  readonly modifiers?: never;
  readonly name: string;
  readonly schema: string;
};

export type DataType =
  | BuiltinDataType
  | CompositeDataType
  | DomainDataType
  | EnumDataType
  | ExtensionDataType;

export class DataTypeError extends Data.TaggedError("DataTypeError")<{
  readonly message: string;
  /** The pseudo-type as `format_type` writes it, when the type is refused as a column type. */
  readonly pseudo?: string;
}> {}

/**
 * The message of a failed column type: PostgreSQL's for a pseudo-type (`column "c" has
 * pseudo-type record`), else the failure prefixed with the column.
 */
export const columnTypeMessage = (column: string, failure: DataTypeError): string =>
  failure.pseudo === undefined
    ? `Column ${column}: ${failure.message}`
    : `column ${JSON.stringify(column)} has pseudo-type ${failure.pseudo}`;

/** Whether `type` refers to an enum. */
export const isEnumDataType = (type: object): type is EnumDataType =>
  (type as { readonly kind?: unknown }).kind === "enum";

/** Whether `type` refers to a composite type. */
export const isCompositeDataType = (type: object): type is CompositeDataType =>
  (type as { readonly kind?: unknown }).kind === "composite";

/** Whether `type` refers to a domain. */
const isDomainDataType = (type: object): type is DomainDataType =>
  (type as { readonly kind?: unknown }).kind === "domain";

/** Whether `type` refers to a type of the schema: an enum, a composite type or a domain. */
export const isUserDataType = (
  type: object,
): type is CompositeDataType | DomainDataType | EnumDataType =>
  isEnumDataType(type) || isCompositeDataType(type) || isDomainDataType(type);

/**
 * A type as messages write it: modifiers, then `[]` per dimension, with an extension type or an
 * enum qualified by its schema (`public.citext`). `separator` joins the modifiers.
 */
export const dataTypeLabel = (type: DataType, separator = ", "): string =>
  type.name === "interval" && type.schema === undefined && type.modifiers?.length === 2
    ? `${intervalLabel(type.modifiers)}${"[]".repeat(type.dimensions ?? 0)}`
    : `${type.schema === undefined ? "" : `${type.schema}.`}${type.name}${
        type.modifiers === undefined ? "" : `(${type.modifiers.join(separator)})`
      }${"[]".repeat(type.dimensions ?? 0)}`;

/** `interval day to second(3)`, as `format_type` writes an interval with fields. */
const intervalLabel = ([mask, precision]: readonly number[]): string =>
  `interval ${intervalRanges[mask!] ?? String(mask)}${
    precision === intervalFullPrecision ? "" : `(${precision})`
  }`;

const maxLength = 10_485_760;
/** `MaxAttrSize * BITS_PER_BYTE`: the longest bit string. */
const maxBitLength = 83_886_080;

const outOfRange = (message: string) => Result.fail(new DataTypeError({ message }));

const inRange = (value: number, min: number, max: number): boolean => value >= min && value <= max;

/** The canonical name and modifiers of the base type, with PostgreSQL's bounds. */
const base = (
  type: BuiltinTypeName,
): Result.Result<Pick<BuiltinDataType, "modifiers" | "name">, DataTypeError> => {
  const [first, second] = type.modifiers ?? [];
  switch (type.name) {
    case "float":
      if (first === undefined) {
        return Result.succeed({ name: "double precision" });
      }
      if (!inRange(first, 1, 53)) {
        return outOfRange(`precision for type float must be between 1 and 53, got ${first}`);
      }
      return Result.succeed({
        name: first <= 24 ? "real" : "double precision",
      });
    case "numeric":
      if (first === undefined) {
        return Result.succeed({ name: "numeric" });
      }
      if (!inRange(first, 1, 1000)) {
        return outOfRange(`NUMERIC precision ${first} must be between 1 and 1000`);
      }
      if (second !== undefined && !inRange(second, -1000, 1000)) {
        return outOfRange(`NUMERIC scale ${second} must be between -1000 and 1000`);
      }
      return Result.succeed({
        modifiers: [first, second ?? 0],
        name: "numeric",
      });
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
    case "bit":
    case "bit varying": {
      if (first === undefined) {
        // `bit` alone is `bit(1)`; `bit varying` has no length limit.
        return Result.succeed(
          type.name === "bit" ? { modifiers: [1], name: "bit" } : { name: type.name },
        );
      }
      const typename = type.name === "bit" ? "bit" : "varbit";
      if (first < 1) {
        return outOfRange(`length for type ${typename} must be at least 1`);
      }
      if (first > maxBitLength) {
        return outOfRange(`length for type ${typename} cannot exceed ${maxBitLength}`);
      }
      return Result.succeed({ modifiers: [first], name: type.name });
    }
    case "interval":
      if (second !== undefined) {
        // `[range mask, precision]`: only a range that ends on seconds takes a precision.
        const range = Object.hasOwn(intervalRanges, first!) ? intervalRanges[first!] : undefined;
        if (
          range === undefined ||
          (second !== intervalFullPrecision &&
            (!range.endsWith("second") || !inRange(second, 0, 6)))
        ) {
          return outOfRange(
            range !== undefined && second !== intervalFullPrecision && range.endsWith("second")
              ? "precision for type interval must be between 0 and 6"
              : "invalid INTERVAL type modifier",
          );
        }
        return Result.succeed({ modifiers: [first!, second], name: "interval" });
      }
      if (first === undefined) {
        return Result.succeed({ name: type.name });
      }
      if (!inRange(first, 0, 6)) {
        return outOfRange(`precision for type ${type.name} must be between 0 and 6`);
      }
      return Result.succeed({ modifiers: [first], name: type.name });
    case "time without time zone":
    case "time with time zone":
    case "timestamp without time zone":
    case "timestamp with time zone":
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

/**
 * The model value of an extension type: the catalog's modifier rule and bounds (pgvector's
 * messages for the dimension count), and the schema it resolves to.
 */
const extensionDataType = (type: TypeName): Result.Result<ExtensionDataType, DataTypeError> => {
  const provided = extensionType(type.name);
  if (provided === undefined) {
    return outOfRange(`type ${type.name} is not supported`);
  }
  const rule = provided.value.modifier;
  const [first] = type.modifiers ?? [];
  if (type.modifiers !== undefined) {
    if (rule === "none" || type.modifiers.length !== 1 || first === undefined) {
      return outOfRange(
        rule === "none"
          ? `type ${type.name} takes no modifiers`
          : `type ${type.name} takes one modifier`,
      );
    }
    if (first < rule.min) {
      return outOfRange(`dimensions for type ${type.name} must be at least ${rule.min}`);
    }
    if (first > rule.max) {
      return outOfRange(`dimensions for type ${type.name} cannot exceed ${rule.max}`);
    }
  }
  return Result.succeed({
    name: type.name,
    schema: type.schema ?? defaultNamespace,
    ...(first === undefined ? {} : { modifiers: [first] }),
    ...(type.dimensions === undefined || type.dimensions.length === 0
      ? {}
      : { dimensions: type.dimensions.length }),
  });
};

const dimensionList = (count: unknown) =>
  count === undefined ? {} : { dimensions: Array.from({ length: count as number }, () => ({})) };

const isCount = (value: unknown): boolean =>
  value === undefined || (Number.isSafeInteger(value) && (value as number) > 0);

/**
 * The type-name AST that writes a model value back: the inverse of `toDataType` on its image.
 * An extension type is qualified unless its schema is `public`, as `format_type` writes it under
 * the migrations' `search_path`; an enum is always qualified, as canonical schema files write it.
 * A value of another shape, an unknown name or extra fields fail; values whose modifiers
 * `toDataType` would normalize differently are caught by the caller's reparse.
 */
export const fromDataType = (value: unknown): Result.Result<TypeName, DataTypeError> => {
  const invalid = () =>
    Result.fail(
      new DataTypeError({
        message: `unsupported column data type ${JSON.stringify(value)}`,
      }),
    );
  if (
    isRecord(value) &&
    (value["kind"] === "enum" || value["kind"] === "composite" || value["kind"] === "domain")
  ) {
    const { dimensions, name, schema } = value;
    return Object.keys(value).every((key) =>
      ["dimensions", "kind", "name", "schema"].includes(key),
    ) &&
      typeof name === "string" &&
      name !== "" &&
      typeof schema === "string" &&
      schema !== "" &&
      isCount(dimensions)
      ? Result.succeed({ name, schema, ...dimensionList(dimensions), userDefined: true })
      : invalid();
  }
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !["dimensions", "modifiers", "name", "schema"].includes(key),
    ) ||
    typeof value["name"] !== "string"
  ) {
    return invalid();
  }
  const name = value["name"];
  const schema = value["schema"];
  if (
    schema === undefined
      ? name === "float" || !isBuiltinTypeName({ name })
      : typeof schema !== "string" || schema === "" || extensionType(name) === undefined
  ) {
    return invalid();
  }
  const { dimensions, modifiers } = value;
  if (
    (modifiers !== undefined &&
      (!Array.isArray(modifiers) ||
        modifiers.length === 0 ||
        // The scale of `numeric` may be negative.
        !modifiers.every(
          (item, at) =>
            Number.isSafeInteger(item) && (item >= 0 || (name === "numeric" && at === 1)),
        ))) ||
    !isCount(dimensions)
  ) {
    return invalid();
  }
  return Result.succeed({
    name,
    ...(schema === undefined || schema === defaultNamespace ? {} : { schema }),
    ...(modifiers === undefined ? {} : { modifiers: [...(modifiers as number[])] }),
    ...dimensionList(dimensions),
  } as unknown as TypeName);
};

/**
 * Maps a type-name AST to its canonical model value, or fails when a modifier is out of range. A
 * user type name is an enum reference, or a composite one where replay resolved it so, whose
 * declaration `toDatabaseSchema` checks. An enum or composite reference, as a cast in a model expression holds it, is its own value.
 */
export const toDataType = (type: TypeName): Result.Result<DataType, DataTypeError> => {
  if (isUserTypeName(type)) {
    const count = type.dimensions?.length ?? 0;
    return Result.succeed({
      kind: type.kind ?? "enum",
      name: type.name,
      schema: type.schema ?? defaultNamespace,
      ...(count === 0 ? {} : { dimensions: count }),
    });
  }
  if (isUserDataType(type)) {
    return Result.succeed(type);
  }
  if (isPseudoTypeName(type)) {
    // ADR 0057 Decision 4.2: a pseudo-type is a cast target and a signature type, not a column type.
    // `format_type_be` quotes the reserved `any`. `_record` is a pseudo-type itself; the other pseudo
    // arrays (`_cstring`) are base types whose element is the one refused.
    const label = `${type.name === "any" ? '"any"' : type.name}${type.name === "record" ? "[]".repeat(type.dimensions?.length ?? 0) : ""}`;
    return Result.fail(new DataTypeError({ message: `pseudo-type ${label}`, pseudo: label }));
  }
  return isBuiltinTypeName(type) && type.schema === undefined
    ? Result.map(base(type), ({ modifiers, name }) => ({
        name,
        ...(modifiers === undefined ? {} : { modifiers }),
        ...(type.dimensions === undefined || type.dimensions.length === 0
          ? {}
          : { dimensions: type.dimensions.length }),
      }))
    : extensionDataType(type);
};
