import type { DatabaseCast } from "@uncutsql/core";

import { closedTypeNames, intervalFullPrecision, modelTypeName } from "../codecs/type-name.ts";
import { builtinCasts } from "../model/builtin-catalog.ts";
import { isEnumDataType } from "../model/data-type.ts";
import type { DataType, DataTypeName } from "../model/data-type.ts";
import { resolutionType } from "../model/type-resolution.ts";

/*
 * The implicit (`i`) and assignment (`a`) casts of PostgreSQL 18's `pg_cast`, between the types
 * the model holds, by `format_type` name: a view of the generated built-in catalog (ADR 0057
 * planning decision D6), with no list of its own. Self-casts are the length coercions of types
 * with modifiers. Automatic I/O conversion casts, which `pg_cast` does not list, are left out. A
 * native test asserts that this table equals `pg_cast` (ADR 0004 Decision 7, item 4).
 * `ALTER COLUMN TYPE` without `USING` applies these casts (Decision 1).
 */

export type CastContext = "a" | "i";

let castRows: readonly (readonly [DataTypeName, DataTypeName, CastContext])[] | undefined;
let castContexts: ReadonlyMap<string, CastContext> | undefined;

/** `[source, target, context]`, sorted by source then target; decoded on first use. */
export const casts = (): readonly (readonly [DataTypeName, DataTypeName, CastContext])[] =>
  (castRows ??= builtinCasts()
    .flatMap((cast) => {
      const source = modelTypeName(cast.source) as DataTypeName | undefined;
      const target = modelTypeName(cast.target) as DataTypeName | undefined;
      return source === undefined || target === undefined || cast.context === "explicit"
        ? []
        : [[source, target, cast.context === "implicit" ? "i" : "a"] as const];
    })
    .toSorted(([a, b], [c, d]) => (a === c ? (b < d ? -1 : b > d ? 1 : 0) : a < c ? -1 : 1)));

/** The name `pg_cast` knows a model type by: `bpchar` is `character`, `"bit"` is `bit`. */
const catalogName = (name: string): string =>
  name === "bpchar" ? "character" : name === '"bit"' ? "bit" : name;

const contextOf = (source: string, target: string): CastContext | undefined =>
  (castContexts ??= new Map(
    casts().map(([from, to, context]) => [`${from}→${to}`, context] as const),
  )).get(`${catalogName(source)}→${catalogName(target)}`);

/** Whether PostgreSQL 18 has an implicit or assignment cast from `source` to `target`. */
const hasAssignmentCast = (source: DataTypeName, target: DataTypeName): boolean =>
  contextOf(source, target) !== undefined;

/** The declared casts of the model, which the retypes read besides the built-in table. */
export type DeclaredCastList = readonly DatabaseCast[] | undefined;

const withoutShape = (type: unknown): DataType => {
  const { dimensions: _dimensions, modifiers: _modifiers, ...rest } = type as DataType;
  return rest as DataType;
};

/**
 * Whether a declared assignment or implicit cast converts `before` to `after` (ADR 0073 Decision
 * 5.2): the same array dimension count, and the base types the cast names (arrays apply it per
 * element). An explicit-only cast is not applied without `USING`; `explicit` counts it.
 */
export const declaredAssignment = (
  before: DataType,
  after: DataType,
  declared: DeclaredCastList,
  explicit = false,
): boolean =>
  declared !== undefined &&
  (before.dimensions ?? 0) === (after.dimensions ?? 0) &&
  declared.some(
    (cast) =>
      (explicit || cast.definition["postgresql:context"] !== undefined) &&
      resolutionType(withoutShape(cast.source)) === resolutionType(withoutShape(before)) &&
      resolutionType(withoutShape(cast.target)) === resolutionType(withoutShape(after)),
  );

/**
 * Whether `ALTER COLUMN TYPE` without `USING` can retype `before` to `after`: the same array
 * dimension count, and either the same base name (only modifiers change) or an implicit or
 * assignment cast between the base types, which arrays apply per element.
 */
export const castable = (before: DataType, after: DataType, declared?: DeclaredCastList): boolean =>
  (before.dimensions ?? 0) === (after.dimensions ?? 0) &&
  // Interval fields drop the smaller units silently: a change of fields is not a cast the model
  // retypes.
  !(
    (hasIntervalFields(before) || hasIntervalFields(after)) &&
    JSON.stringify(before.modifiers) !== JSON.stringify(after.modifiers)
  ) &&
  (sameBase(before, after) ||
    (before.schema === undefined &&
      after.schema === undefined &&
      hasAssignmentCast(before.name as DataTypeName, after.name as DataTypeName)) ||
    declaredAssignment(before, after, declared));

/**
 * Whether an assignment changes the length of a built-in bit string in a way PostgreSQL rejects on
 * every such row: `bit(n)` to another length, or `bit varying` to a shorter or bounded length.
 * An unbounded `bit` is `bit(1)`. Arrays apply the cast per element, so dimensions do not matter.
 */
const bitLengthChange = (before: DataType, after: DataType): boolean => {
  if (before.schema !== undefined || after.schema !== undefined || before.name !== after.name) {
    return false;
  }
  if (before.name === "bit") {
    return (before.modifiers?.[0] ?? 1) !== (after.modifiers?.[0] ?? 1);
  }
  if (before.name === "bit varying") {
    return (
      after.modifiers?.[0] !== undefined &&
      (before.modifiers?.[0] === undefined || before.modifiers[0] > after.modifiers[0])
    );
  }
  return false;
};

/**
 * `castable`, minus the bit string changes that PostgreSQL rejects on every non-null row. An
 * assignment to `bit(n)` of another length, or to a shorter `bit varying(n)`, raises 22026 or
 * 22001. The generator refuses them until the cast table of PGE-05 states them; replay accepts
 * them, as PostgreSQL does.
 */
export const migrationCastable = (
  before: DataType,
  after: DataType,
  declared?: DeclaredCastList,
): boolean => castable(before, after, declared) && !bitLengthChange(before, after);

/**
 * Whether both types have one base type, so only modifiers differ. An extension type is the same
 * only with the same schema and name: the table above has no extension casts, so a change between
 * an extension type and another type is refused (ADR 0026 Decision 3).
 */
const sameBase = (before: DataType, after: DataType): boolean =>
  before.name === after.name && before.schema === after.schema;

const closedNames: ReadonlySet<string> = new Set(closedTypeNames);

/** Whether `type` is a built-in type outside the closed type list of ADR 0003 Decision 3. */
export const outsideClosedList = (type: DataType): boolean =>
  type.kind === undefined &&
  type.schema === undefined &&
  !closedNames.has(type.name) &&
  !(type.name === "bpchar" && closedNames.has("character"));

/**
 * The implicit casts that keep every value, by catalog name. Every other implicit or assignment
 * cast may alter or reject values (`integer` to `oid`, `text` to `name`, `macaddr8` to `macaddr`),
 * so a retype across it is refused.
 */
const valuePreserving: ReadonlySet<string> = new Set([
  "cidr→inet",
  "macaddr→macaddr8",
  "bit→bit varying",
]);

/**
 * Whether a castable retype involving a type outside the closed list keeps every value: the same
 * base (only modifiers change), or one of the `valuePreserving` implicit casts to a type without
 * modifiers. Any other cast may fail or alter a value, and no guard checks it for these types yet,
 * so the change is refused.
 */
export const keepsEveryValue = (before: DataType, after: DataType): boolean => {
  if (sameBase(before, after)) {
    // A change of modifiers alone is written as it always was; PostgreSQL checks the values.
    return true;
  }
  return (
    after.modifiers === undefined &&
    valuePreserving.has(`${catalogName(before.name)}→${catalogName(after.name)}`)
  );
};

/** Whether the change involves an extension type. */
export const involvesExtensionType = (before: DataType, after: DataType): boolean =>
  before.schema !== undefined || after.schema !== undefined;

/** Whether `type` is `text`, `character varying` or `character`, or an array of one. */
const textLike = (type: DataType): boolean =>
  type.schema === undefined && ["character", "character varying", "text"].includes(type.name);

/**
 * How `ALTER COLUMN TYPE` retypes to or from an enum (ADR 0028 Decision 4): `"using"` for an enum
 * or a text type becoming an enum, which has no cast without `USING`; `"automatic"` for an enum
 * becoming a text type. `undefined` for any other pair, or another array dimension count.
 */
export const enumRetype = (
  before: DataType,
  after: DataType,
): "automatic" | "using" | undefined => {
  if ((before.dimensions ?? 0) !== (after.dimensions ?? 0)) {
    return undefined;
  }
  if (isEnumDataType(after)) {
    return isEnumDataType(before) || textLike(before) ? "using" : undefined;
  }
  return isEnumDataType(before) && textLike(after) ? "automatic" : undefined;
};

/** Whether PostgreSQL retypes `before` to `after` without `USING`. */
export const retypableWithoutUsing = (
  before: DataType,
  after: DataType,
  declared?: DeclaredCastList,
): boolean => castable(before, after, declared) || enumRetype(before, after) === "automatic";

/**
 * Whether `ALTER COLUMN TYPE` keeps the stored values as they are, so PostgreSQL rewrites nothing:
 * `varchar(n)` to a wider `varchar` or to `text`, and `text` to an unbounded `varchar`.
 */
export const binaryCoercible = (before: DataType, after: DataType): boolean => {
  const plain = (type: DataType) =>
    type.schema === undefined &&
    type.dimensions === undefined &&
    (type.name === "text" || type.name === "character varying");
  if (!plain(before) || !plain(after)) {
    return false;
  }
  const limit = after.modifiers?.[0];
  const held = before.modifiers?.[0];
  return limit === undefined || (held !== undefined && limit >= held);
};

/** Types whose every value the target type holds exactly, by base name. */
const wideningTargets: Readonly<Partial<Record<DataTypeName, readonly DataTypeName[]>>> = {
  bigint: ["numeric"],
  "character varying": ["text"],
  date: ["timestamp without time zone"],
  integer: ["bigint", "numeric", "double precision"],
  jsonb: ["json"],
  real: ["double precision"],
  smallint: ["integer", "bigint", "numeric", "real", "double precision"],
  text: ["character varying"],
};

/** The length of a character type, `undefined` when unbounded. */
const lengthOf = (type: DataType): number | undefined => type.modifiers?.[0];

/** Whether `type` is an `interval` with fields, whose modifiers are `[range mask, precision]`. */
const hasIntervalFields = (type: DataType): boolean =>
  type.name === "interval" && type.schema === undefined && type.modifiers?.length === 2;

/** The fractional-second precision of a time type, 6 when absent. */
export const precisionOf = (type: DataType): number =>
  hasIntervalFields(type)
    ? type.modifiers![1] === intervalFullPrecision
      ? 6
      : type.modifiers![1]!
    : (type.modifiers?.[0] ?? 6);

/**
 * Conservative widening rules. Migration guards classify casts in `type-change.ts`.
 */
export const lossless = (before: DataType, after: DataType): boolean => {
  if (isEnumDataType(before) && textLike(after)) {
    // A length limit may be shorter than a label.
    return after.modifiers === undefined;
  }
  if (before.schema !== undefined || after.schema !== undefined) {
    // An extension type's modifier (pgvector's dimension count) rejects values of another one.
    return (
      sameBase(before, after) &&
      (after.modifiers === undefined ||
        JSON.stringify(before.modifiers ?? []) === JSON.stringify(after.modifiers))
    );
  }
  if (before.name === after.name) {
    switch (before.name) {
      case "character varying":
      case "character": {
        const target = lengthOf(after);
        const source = lengthOf(before);
        return target === undefined || (source !== undefined && target >= source);
      }
      case "bit":
        return (before.modifiers?.[0] ?? 1) === (after.modifiers?.[0] ?? 1);
      case "bit varying": {
        const target = lengthOf(after);
        const source = lengthOf(before);
        return target === undefined || (source !== undefined && target >= source);
      }
      case "numeric": {
        if (after.modifiers === undefined) {
          return true;
        }
        if (before.modifiers === undefined) {
          return false;
        }
        const [precision, scale] = before.modifiers as readonly [number, number];
        const [targetPrecision, targetScale] = after.modifiers as readonly [number, number];
        return targetScale >= scale && targetPrecision - targetScale >= precision - scale;
      }
      case "time without time zone":
      case "time with time zone":
      case "timestamp without time zone":
      case "timestamp with time zone":
        return precisionOf(after) >= precisionOf(before);
      case "interval":
        // Fields (`[range mask, precision]`) narrow the values: only the same ones keep them all.
        return hasIntervalFields(after)
          ? JSON.stringify(before.modifiers) === JSON.stringify(after.modifiers)
          : precisionOf(after) >= precisionOf(before);
      default:
        return true;
    }
  }
  if (!(wideningTargets[before.name as DataTypeName] ?? []).includes(after.name as DataTypeName)) {
    return false;
  }
  if (after.name === "numeric") {
    return after.modifiers === undefined;
  }
  return after.name !== "character varying" || lengthOf(after) === undefined;
};

const integers: readonly string[] = ["smallint", "integer", "bigint"];
const fractions: readonly string[] = ["numeric", "real", "double precision"];
/** The 32-bit unsigned identifier types an `integer` converts to by its bits. */
const oidTypes: readonly string[] = [
  "oid",
  "regclass",
  "regcollation",
  "regconfig",
  "regdictionary",
  "regnamespace",
  "regoper",
  "regoperator",
  "regproc",
  "regprocedure",
  "regrole",
  "regtype",
];
const temporals: readonly string[] = [
  "date",
  "interval",
  "time without time zone",
  "time with time zone",
  "timestamp without time zone",
  "timestamp with time zone",
];

/**
 * Whether an assignment converts `source` to `target`: through the casts above, or through the
 * output and input functions, which assignment allows into a text type.
 */
export const assignable = (
  source: DataType,
  target: DataType,
  declared?: DeclaredCastList,
): boolean =>
  (textLike(target) && target.dimensions === undefined) || castable(source, target, declared);

/**
 * Whether the conversion may truncate, round or drop part of a value without an error (ADR 0048
 * Decision 7). An explicit cast truncates to a length that an assignment refuses to exceed, except
 * for trailing spaces. The text of a float, or of an array of floats, is rounded when
 * `extra_float_digits` is 0 or less.
 */
export const silentlyAlters = (
  source: DataType,
  target: DataType,
  kind: "explicit" | "implicit",
): boolean => {
  const explicit = kind === "explicit";
  if (textLike(target)) {
    if (source.schema === undefined && ["real", "double precision"].includes(source.name)) {
      return true;
    }
    return (
      target.modifiers !== undefined && (explicit || textLike(source) || isEnumDataType(source))
    );
  }
  if (source.schema !== undefined || target.schema !== undefined) {
    return false;
  }
  const bitStrings = ["bit", "bit varying"];
  if (target.name === "bit" || target.name === "bit varying") {
    // An assignment to `bit(n)` or `bit varying(n)` of another length raises; the explicit cast pads
    // or truncates.
    const limit = target.modifiers?.[0];
    const held = source.modifiers?.[0];
    return (
      explicit &&
      limit !== undefined &&
      // A text is read without the length, then padded or truncated like a bit string.
      (!bitStrings.includes(source.name) ||
        (target.name === "bit"
          ? !(source.name === "bit" && held === limit)
          : held === undefined || held > limit))
    );
  }
  if (target.name === "interval" && hasIntervalFields(target)) {
    // The fields drop the smaller units, on input from text and on a cast from another interval.
    return true;
  }
  if (target.name === "name" || target.name === '"char"') {
    // `name` keeps 63 bytes and `"char"` the first byte of a text, whichever the context.
    return textLike(source) || isEnumDataType(source);
  }
  if (target.name === "cidr") {
    // `inet` into `cidr` zeroes the host bits.
    return source.name === "inet";
  }
  if (target.name === "money") {
    // Cents: a numeric or a text with more digits is rounded.
    return fractions.includes(source.name) || textLike(source);
  }
  if (oidTypes.includes(target.name)) {
    // `integer` and `smallint` into an object identifier wrap a negative number around.
    return integers.slice(0, 2).includes(source.name);
  }
  // `jsonb` drops duplicate keys and normalizes key order and whitespace.
  if (source.name === "json" && target.name === "jsonb") {
    return true;
  }
  if (integers.includes(target.name)) {
    return fractions.includes(source.name);
  }
  if (target.name === "boolean") {
    return integers.includes(source.name);
  }
  if (target.name === "numeric") {
    if (explicit && target.modifiers !== undefined) {
      return true;
    }
    // An integer is rounded only by a negative scale.
    if (integers.includes(source.name)) {
      return (target.modifiers?.[1] ?? 0) < 0;
    }
    return fractions.includes(source.name) && !lossless(source, target);
  }
  if (fractions.includes(target.name)) {
    return (
      (integers.includes(source.name) || fractions.includes(source.name) || textLike(source)) &&
      !lossless(source, target)
    );
  }
  return (
    temporals.includes(target.name) && temporals.includes(source.name) && !lossless(source, target)
  );
};
