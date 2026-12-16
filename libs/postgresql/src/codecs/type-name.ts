import { Effect, Result } from "effect";

import { attempt, EncodeError, expect, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";
import { lowercaseAscii } from "@uncutsql/core/utils";

import { scanWord } from "../lexer/identifier.ts";
import { postgresLexicon } from "../lexer/lexicon.ts";
import { trivia } from "../lexer/trivia.ts";
import { extensionType } from "../model/extensions/catalog.ts";
import type { ExtensionType } from "../model/extensions/entry.ts";
import {
  catalogRowTypes,
  columnBuiltinTypes,
  pseudoTypes,
  typesWithoutArray,
} from "./builtin-type-names.ts";
import type { CatalogRowType, PseudoTypeKey } from "./builtin-type-names.ts";
import {
  identifier,
  keyword,
  lexeme,
  numberValue,
  operator,
  postgresNames,
  punctuation,
} from "./lexical.ts";

/**
 * The base names a type-name AST can hold. Aliases decode to the name of their family
 * (`int4` → `integer`, `decimal` → `numeric`, `timestamptz` → `timestamp with time zone`), so
 * formatting is canonical and `decode → encode → decode` is the identity.
 *
 * `float` is the only name that is not a `format_type` name: `float(p)` keeps its precision,
 * and the model (`src/model/data-type.ts`) normalizes it to `real` or `double precision`, with
 * the bound check.
 */
/** The closed type list of ADR 0003 Decision 3: the types the cast and operator-class tables cover. */
export const closedTypeNames = Object.freeze([
  "smallint",
  "integer",
  "bigint",
  "real",
  "double precision",
  "float",
  "numeric",
  "boolean",
  "text",
  "bytea",
  "uuid",
  "json",
  "jsonb",
  "date",
  "character varying",
  "character",
  "time without time zone",
  "time with time zone",
  "timestamp without time zone",
  "timestamp with time zone",
  "interval",
  "int4range",
  "int8range",
  "numrange",
  "tsrange",
  "tstzrange",
  "daterange",
  "int4multirange",
  "int8multirange",
  "nummultirange",
  "tsmultirange",
  "tstzmultirange",
  "datemultirange",
  "tsvector",
] as const);

/** The other column types of ADR 0057 Decision 4.1, by `format_type` name. */
const addedTypeNames = [
  "bpchar",
  '"char"',
  "name",
  "money",
  "bit",
  '"bit"',
  "bit varying",
  "point",
  "line",
  "lseg",
  "box",
  "path",
  "polygon",
  "circle",
  "inet",
  "cidr",
  "macaddr",
  "macaddr8",
  "tsquery",
  "xml",
  "jsonpath",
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
  "xid",
  "xid8",
  "cid",
  "tid",
  "pg_lsn",
  "pg_snapshot",
  "txid_snapshot",
  "aclitem",
  "gtsvector",
  "int2vector",
  "oidvector",
  "pg_node_tree",
  "pg_ndistinct",
  "pg_dependencies",
  "pg_mcv_list",
  "pg_brin_bloom_summary",
  "pg_brin_minmax_multi_summary",
  "refcursor",
] as const;

export const typeNames = Object.freeze([...closedTypeNames, ...addedTypeNames] as const);

/**
 * The name of the `regclass` cast target (ADR 0022 Decision 4). A cast keeps it only when its
 * operand is a string literal; as a column type, `regclass` is an ordinary built-in name.
 */
export const regclassName = "regclass";

export type TypeNameKey = (typeof typeNames)[number];

/** One array dimension: `[]` or `[n]`. PostgreSQL ignores the size. */
export interface ArrayDimension {
  readonly size?: number;
}

/**
 * A built-in type name, a system catalog row type included. Absent modifiers and dimensions are
 * omitted, never `undefined`, so the AST survives a JSON round trip unchanged. `T ARRAY[n]` decodes
 * as `T[n]`.
 *
 * Modifiers are the integers written in parentheses. `interval` with fields has two: the field
 * range as PostgreSQL's bit mask (`intervalRanges`) and the precision, `intervalFullPrecision`
 * when none is written; `interval(p)` has one, the precision. `bit` without modifiers is only
 * written `pg_catalog.bit`: the word `bit` alone decodes with the modifier `1`.
 */
export interface BuiltinTypeName {
  readonly dimensions?: readonly ArrayDimension[];
  readonly modifiers?: readonly number[];
  readonly name: CatalogRowType | TypeNameKey;
  readonly schema?: never;
  readonly userDefined?: never;
}

/**
 * A pseudo-type (`record`, `cstring`, `anyelement`, …): valid as a cast target, refused as a column
 * type. It takes no modifiers.
 */
export interface PseudoTypeName {
  readonly dimensions?: readonly ArrayDimension[];
  readonly modifiers?: never;
  readonly name: PseudoTypeKey;
  readonly schema?: never;
  readonly userDefined?: never;
}

/**
 * A type of the extension catalog (ADR 0026 Decision 3), as written: `schema` is the qualifier,
 * omitted when the name is unqualified. Whether a declared extension provides it is the model's
 * check.
 */
export interface ExtensionTypeName {
  readonly dimensions?: readonly ArrayDimension[];
  readonly modifiers?: readonly number[];
  readonly name: string;
  readonly schema?: string;
  readonly userDefined?: never;
}

/**
 * A type the schema declares (ADR 0028 Decision 1), as written: `schema` is omitted when the name
 * is unqualified. The codec does not resolve the name. `userDefined` tells it apart from a
 * built-in type of the same name, such as `"integer"` in quotes.
 */
export interface UserTypeName {
  readonly dimensions?: readonly ArrayDimension[];
  /** Set where the name was resolved to a composite type; the model value is then `composite`. */
  readonly kind?: "composite" | "domain";
  readonly modifiers?: never;
  readonly name: string;
  readonly schema?: string;
  readonly userDefined: true;
}

/** A type name: built-in, pseudo, provided by a catalog extension, or declared by the schema. */
export type TypeName = BuiltinTypeName | ExtensionTypeName | PseudoTypeName | UserTypeName;

/** Whether `type` names a user type. */
export const isUserTypeName = (type: object): type is UserTypeName =>
  (type as { readonly userDefined?: unknown }).userDefined === true;

const catalogRowTypeSet: ReadonlySet<string> = new Set(catalogRowTypes);
const pseudoTypeSet: ReadonlySet<string> = new Set(pseudoTypes);
const typeNameSet: ReadonlySet<string> = new Set(typeNames);

/** Whether `name` is a system catalog row type of `pg_catalog`. */
export const isCatalogRowType = (name: string): name is CatalogRowType =>
  catalogRowTypeSet.has(name);

/** Whether `type` names a built-in type rather than an extension or user type. */
export const isBuiltinTypeName = (type: { readonly name: string }): type is BuiltinTypeName =>
  !isUserTypeName(type) && (typeNameSet.has(type.name) || catalogRowTypeSet.has(type.name));

/** Whether `type` names a pseudo-type, and not a user type of that name. */
export const isPseudoTypeName = (type: { readonly name: string }): type is PseudoTypeName =>
  !isUserTypeName(type) && pseudoTypeSet.has(type.name);

/** The `regclass` target of a cast of a string literal. */
export interface RegclassTypeName {
  readonly name: typeof regclassName;
}

/** The target type of a cast: a type name, or `regclass`. */
export type CastTypeName = RegclassTypeName | TypeName;

/** Whether a cast target is the built-in `regclass`, and not a user type of that name. */
export const isRegclass = (type: CastTypeName | undefined): type is RegclassTypeName =>
  type?.name === regclassName && !isUserTypeName(type);

/** The field ranges of `interval`, by PostgreSQL's bit mask (`INTERVAL_MASK` of `YEAR` … `SECOND`). */
export const intervalRanges: Readonly<Record<number, string>> = Object.freeze({
  1024: "hour",
  1032: "day to hour",
  2: "month",
  2048: "minute",
  3072: "hour to minute",
  3080: "day to minute",
  4: "year",
  4096: "second",
  6: "year to month",
  6144: "minute to second",
  7168: "hour to second",
  7176: "day to second",
  8: "day",
});

/** The precision of an `interval` with fields and none written (`INTERVAL_FULL_PRECISION`). */
export const intervalFullPrecision = 0xffff;

/** The most type modifiers a name accepts when it is not `0`. */
const modifierLimits: Readonly<Partial<Record<TypeNameKey, number>>> = {
  bit: 1,
  "bit varying": 1,
  bpchar: 1,
  character: 1,
  "character varying": 1,
  float: 1,
  interval: 2,
  numeric: 2,
  "timestamp without time zone": 1,
  "timestamp with time zone": 1,
  "time without time zone": 1,
  "time with time zone": 1,
};

const maxModifiers = (name: string): number => modifierLimits[name as TypeNameKey] ?? 0;

/** The spellings that are keywords or aliases of PostgreSQL's grammar, not `pg_type` names. */
const keywordSpellings: Readonly<Record<string, TypeNameKey>> = {
  bigint: "bigint",
  boolean: "boolean",
  dec: "numeric",
  decimal: "numeric",
  float: "float",
  int: "integer",
  integer: "integer",
  real: "real",
  smallint: "smallint",
};

/** The `pg_type` names that are not the `format_type` name of their type. */
const typnameAliases: Readonly<Record<string, TypeNameKey>> = {
  bool: "boolean",
  char: '"char"',
  float4: "real",
  float8: "double precision",
  int2: "smallint",
  int4: "integer",
  int8: "bigint",
  time: "time without time zone",
  timestamp: "timestamp without time zone",
  timestamptz: "timestamp with time zone",
  timetz: "time with time zone",
  varbit: "bit varying",
  varchar: "character varying",
};

/** What a `pg_type` name reads as, or `undefined` when `pg_catalog` has no such type. */
type Typname = CatalogRowType | PseudoTypeKey | TypeNameKey;

const columnBuiltins: ReadonlySet<string> = new Set(columnBuiltinTypes);
const withoutArray: ReadonlySet<string> = new Set(typesWithoutArray);

const typname = (name: string): Typname | undefined =>
  columnBuiltins.has(name) || pseudoTypeSet.has(name)
    ? Object.hasOwn(typnameAliases, name)
      ? typnameAliases[name]
      : (name as Typname)
    : undefined;

/**
 * What a `pg_catalog` type name reads as, an array type (`_int4`) included: the element, and
 * whether the name is an array's.
 */
const catalogType = (
  name: string,
): { readonly array: boolean; readonly type: Typname } | undefined => {
  const direct = typname(name);
  if (direct !== undefined) {
    return { array: false, type: direct };
  }
  const element = name.startsWith("_") ? typname(name.slice(1)) : undefined;
  return element === undefined ? undefined : { array: true, type: element };
};

const names = postgresNames(postgresLexicon);

/**
 * The model type name of a `pg_type` name, as `format_type(oid, NULL)` writes it (`bpchar` is
 * `character`), or `undefined` for an array, a pseudo-type or a type the model has no name for.
 */
export const modelTypeName = (name: string): TypeNameKey | undefined => {
  const key = name === "bpchar" ? "character" : typname(name);
  return key !== undefined && typeNameSet.has(key) ? (key as TypeNameKey) : undefined;
};

/** Whether `pg_catalog` has a type of this name, an array type included. */
export const isCatalogTypeName = (name: string): boolean => catalogType(name) !== undefined;

const quotedBuiltin = (name: string): string =>
  `type name (the quoted spelling "${name}" of an extension type is not supported yet)`;

const intervalFieldMasks: Readonly<Record<string, number>> = {
  day: 8,
  hour: 1024,
  minute: 2048,
  month: 2,
  second: 4096,
  year: 4,
};

const fieldOrder: readonly string[] = ["year", "month", "day", "hour", "minute", "second"];

/** The field a range may end on, for each field it starts on (`gram.y` `opt_interval`). */
const intervalEnds: Readonly<Record<string, readonly string[]>> = {
  day: ["hour", "minute", "second"],
  hour: ["minute", "second"],
  minute: ["second"],
  year: ["month"],
};

/** Any unquoted word, folded to lower case. Unlike `keyword`, it allows digits (`int4`). */
const word: Codec<string> = lexeme(
  make<string>({
    decode: (cursor) => {
      const end = scanWord(cursor.source, cursor.offset);
      return end === undefined
        ? Effect.fail(parseError(cursor, "type name"))
        : Effect.succeed(
            read(lowercaseAscii(cursor.source.slice(cursor.offset, end)), {
              ...cursor,
              offset: end,
            }),
          );
    },
    encode: (value) => Effect.succeed(value),
  }),
);

/** An unsigned integer constant, as PostgreSQL's `Iconst`. Other numbers are committed errors. */
const integer: Codec<number> = make<number>({
  decode: (cursor) =>
    Effect.flatMap(numberValue.decode(cursor), (result) => {
      const value = Number(result.value);
      return /^\d+$/.test(result.value) && Number.isSafeInteger(value)
        ? Effect.succeed(read(value, result.next, result.nodes))
        : Effect.fail(
            parseError(
              { ...cursor, offset: result.nodes[0]?.start ?? cursor.offset },
              "integer",
              true,
            ),
          );
    }),
  encode: (value) =>
    Number.isSafeInteger(value) && value >= 0
      ? Effect.succeed(String(value))
      : Effect.fail(
          new EncodeError({
            message: `Invalid type modifier: ${String(value)}`,
          }),
        ),
});

const openParen = punctuation("(");
const closeParen = punctuation(")");
const comma = punctuation(",");
const openBracket = punctuation("[");
const closeBracket = punctuation("]");
const dot = punctuation(".");
const arrayKeyword = keyword("ARRAY");
const precisionKeyword = keyword("PRECISION");
const varyingKeyword = keyword("VARYING");
const withKeyword = keyword("WITH");
const withoutKeyword = keyword("WITHOUT");
const timeKeyword = keyword("TIME");
const toKeyword = keyword("TO");
const zoneKeyword = keyword("ZONE");

/** The offset of the next token after trivia. */
const tokenStart = (cursor: Cursor): Effect.Effect<Cursor, ParseError> =>
  Effect.map(trivia.decode(cursor), (result) => result.next);

const minus = operator("-");

/**
 * `( n [, n …] )` with at most `max` integers, or nothing. The second integer of `numeric` may be
 * negative (PostgreSQL 15 and later).
 */
const decodeModifiers = (
  cursor: Cursor,
  max: number,
  label: string,
): Effect.Effect<Read<readonly number[] | undefined>, ParseError> =>
  Effect.gen(function* () {
    const open = yield* attempt(openParen, cursor);
    if (open === undefined) {
      return read(undefined, cursor);
    }
    if (max === 0) {
      const at = yield* tokenStart(cursor);
      return yield* Effect.fail(parseError(at, `${label} without type modifiers`, true));
    }
    const values: number[] = [];
    let next = open.next;
    while (true) {
      const negative =
        label === "numeric" && values.length === 1 ? yield* attempt(minus, next) : undefined;
      const value = yield* expect(integer, negative?.next ?? next);
      values.push(negative === undefined ? value.value : -value.value);
      next = value.next;
      const separator = yield* attempt(comma, next);
      if (separator === undefined) {
        break;
      }
      if (values.length === max) {
        const at = yield* tokenStart(next);
        return yield* Effect.fail(parseError(at, `at most ${max} modifiers for ${label}`, true));
      }
      next = separator.next;
    }
    const close = yield* expect(closeParen, next);
    return read(values, close.next);
  });

/** `WITH TIME ZONE` or `WITHOUT TIME ZONE`; `WITH` alone is left to the caller. */
const decodeZone = (cursor: Cursor): Effect.Effect<Read<boolean | undefined>, ParseError> =>
  Effect.gen(function* () {
    const without = yield* attempt(withoutKeyword, cursor);
    if (without !== undefined) {
      const time = yield* expect(timeKeyword, without.next);
      const zone = yield* expect(zoneKeyword, time.next);
      return read(false, zone.next);
    }
    const withWord = yield* attempt(withKeyword, cursor);
    const time = withWord && (yield* attempt(timeKeyword, withWord.next));
    if (time === undefined) {
      return read(undefined, cursor);
    }
    const zone = yield* expect(zoneKeyword, time.next);
    return read(true, zone.next);
  });

const datetime = (base: "time" | "timestamp", zone: boolean): TypeNameKey =>
  zone ? `${base} with time zone` : `${base} without time zone`;

interface Base {
  /** The name is an array type's (`_int4`): the type has one dimension unless brackets follow. */
  readonly array?: true;
  readonly modifiers: readonly number[] | undefined;
  readonly name: CatalogRowType | PseudoTypeKey | TypeNameKey;
}

/**
 * `INTERVAL` after its word: `(p)`, or fields (`YEAR`, `DAY TO SECOND(p)`, …) as `gram.y`'s
 * `opt_interval`; only a range that ends on `SECOND` takes a precision. Fields give the modifiers
 * `[range mask, precision]`.
 */
const decodeInterval = (cursor: Cursor): Effect.Effect<Read<Base>, ParseError> =>
  Effect.gen(function* () {
    const precision = yield* decodeModifiers(cursor, 1, "interval");
    if (precision.value !== undefined) {
      return read<Base>({ modifiers: precision.value, name: "interval" }, precision.next);
    }
    const fields = yield* decodeIntervalFields(cursor);
    return read<Base>({ modifiers: fields.value, name: "interval" }, fields.next);
  });

/**
 * The fields of an `interval` (`DAY TO SECOND(p)`), as the modifiers `[range mask, precision]`;
 * none when no field follows. A typed constant writes them after its string.
 */
export const decodeIntervalFields = (
  cursor: Cursor,
): Effect.Effect<Read<readonly number[] | undefined>, ParseError> =>
  Effect.gen(function* () {
    const field = yield* attempt(word, cursor);
    const startMask = field === undefined ? undefined : intervalFieldMasks[field.value];
    if (field === undefined || startMask === undefined) {
      return read<readonly number[] | undefined>(undefined, cursor);
    }
    let mask = startMask;
    let last = field.value;
    let next = field.next;
    const to = yield* attempt(toKeyword, next);
    if (to !== undefined) {
      const end = yield* expect(word, to.next);
      if (!intervalEnds[field.value]?.includes(end.value)) {
        const at = yield* tokenStart(to.next);
        return yield* Effect.fail(parseError(at, "end of interval type", true));
      }
      // The range holds every field from the first to the last (`DAY TO MINUTE` has `HOUR`).
      const [from, until] = [fieldOrder.indexOf(field.value), fieldOrder.indexOf(end.value)];
      mask = fieldOrder
        .slice(from, until + 1)
        .reduce((all, name) => all | intervalFieldMasks[name]!, 0);
      last = end.value;
      next = end.next;
    }
    if (last !== "second") {
      return read<readonly number[] | undefined>([mask, intervalFullPrecision], next);
    }
    const seconds = yield* decodeModifiers(next, 1, "interval second");
    return read<readonly number[] | undefined>(
      [mask, seconds.value?.[0] ?? intervalFullPrecision],
      seconds.next,
    );
  });

/** `CHARACTER`, `CHAR`, `NATIONAL CHARACTER`, `NCHAR` after the words that spell them. */
const decodeCharacter = (cursor: Cursor): Effect.Effect<Read<Base>, ParseError> =>
  Effect.gen(function* () {
    const varying = yield* attempt(varyingKeyword, cursor);
    const name = varying === undefined ? "character" : "character varying";
    const modifiers = yield* decodeModifiers(varying?.next ?? cursor, 1, name);
    return read<Base>({ modifiers: modifiers.value, name }, modifiers.next);
  });

/**
 * A `pg_catalog` type by its `pg_type` name, as a quoted, qualified or generic spelling reads
 * it: the modifiers are the type's `typmodin` list, so `bit` without any has no length and
 * `bpchar` is the unbounded type.
 */
const decodeCatalogName = (
  start: Cursor,
  name: string,
  cursor: Cursor,
): Effect.Effect<Read<Base>, ParseError> =>
  Effect.gen(function* () {
    const found = catalogType(name);
    if (found === undefined) {
      return yield* Effect.fail(parseError(start, `type name (type ${name} does not exist)`, true));
    }
    const key = found.type;
    // `pg_catalog.interval(p)` passes `p` as the field range, which PostgreSQL refuses.
    const modifiers = yield* decodeModifiers(
      cursor,
      key === "interval" ? 0 : maxModifiers(key),
      key,
    );
    // `bit` without a length is the type with no length at all, written only this way.
    const base: Base =
      key === "bpchar" && modifiers.value !== undefined
        ? { modifiers: modifiers.value, name: "character" }
        : {
            modifiers: modifiers.value,
            name: key === "bit" && modifiers.value === undefined ? '"bit"' : key,
          };
    return read<Base>(found.array ? { ...base, array: true } : base, modifiers.next);
  });

/** The base type after its first word, with its modifiers. */
const decodeBase = (
  start: Cursor,
  first: string,
  cursor: Cursor,
): Effect.Effect<Read<Base>, ParseError> =>
  Effect.gen(function* () {
    if (Object.hasOwn(serialTypes, first)) {
      return yield* Effect.fail(
        parseError(
          start,
          `built-in type name (${first} is only supported as the type of a CREATE TABLE column)`,
          true,
        ),
      );
    }
    if (first === "interval") {
      return yield* decodeInterval(cursor);
    }
    if (first === "character" || first === "char" || first === "nchar") {
      return yield* decodeCharacter(cursor);
    }
    if (first === "national") {
      const kind = yield* expect(word, cursor);
      if (kind.value !== "character" && kind.value !== "char") {
        return yield* Effect.fail(parseError(yield* tokenStart(cursor), "CHARACTER or CHAR", true));
      }
      return yield* decodeCharacter(kind.next);
    }
    if (first === "bit") {
      const varying = yield* attempt(varyingKeyword, cursor);
      const modifiers = yield* decodeModifiers(varying?.next ?? cursor, 1, "bit");
      return read<Base>(
        varying === undefined
          ? { modifiers: modifiers.value, name: "bit" }
          : { modifiers: modifiers.value, name: "bit varying" },
        modifiers.next,
      );
    }
    if (first === "double") {
      const precision = yield* expect(precisionKeyword, cursor);
      return read({ modifiers: undefined, name: "double precision" }, precision.next);
    }
    if (first === "time" || first === "timestamp") {
      const modifiers = yield* decodeModifiers(cursor, 1, first);
      const zone = yield* decodeZone(modifiers.next);
      return read(
        {
          modifiers: modifiers.value,
          name: datetime(first, zone.value ?? false),
        },
        zone.next,
      );
    }
    const keyed = Object.hasOwn(keywordSpellings, first) ? keywordSpellings[first] : undefined;
    if (keyed !== undefined) {
      const modifiers = yield* decodeModifiers(cursor, maxModifiers(keyed), keyed);
      return read<Base>({ modifiers: modifiers.value, name: keyed }, modifiers.next);
    }
    return yield* decodeCatalogName(start, first, cursor);
  });

/** `[]`/`[n]` repeated, or one `ARRAY`/`ARRAY[n]`. */
export const decodeDimensions = (
  cursor: Cursor,
): Effect.Effect<Read<readonly ArrayDimension[]>, ParseError> =>
  Effect.gen(function* () {
    const dimensions: ArrayDimension[] = [];
    let next = cursor;
    while (true) {
      const open = yield* attempt(openBracket, next);
      if (open === undefined) {
        break;
      }
      const size = yield* attempt(integer, open.next);
      const close = yield* expect(closeBracket, size?.next ?? open.next);
      dimensions.push(size === undefined ? {} : { size: size.value });
      next = close.next;
    }
    if (dimensions.length > 0) {
      return read(dimensions, next);
    }
    const array = yield* attempt(arrayKeyword, cursor);
    if (array === undefined) {
      return read(dimensions, cursor);
    }
    const open = yield* attempt(openBracket, array.next);
    if (open === undefined) {
      return read([{}], array.next);
    }
    const size = yield* expect(integer, open.next);
    const close = yield* expect(closeBracket, size.next);
    return read([{ size: size.value }], close.next);
  });

/**
 * The modifiers of an extension type, by its catalog rule: none, or one positive integer. Bounds
 * are the model's check.
 */
const decodeExtensionModifiers = (
  type: ExtensionType,
  cursor: Cursor,
): Effect.Effect<Read<readonly number[] | undefined>, ParseError> =>
  Effect.gen(function* () {
    const open = yield* attempt(openParen, cursor);
    if (open === undefined) {
      return read(undefined, cursor);
    }
    const at = yield* tokenStart(cursor);
    if (type.modifier === "none") {
      return yield* Effect.fail(parseError(at, `${type.name} without type modifiers`, true));
    }
    const value = yield* Effect.result(integer.decode(open.next));
    const close =
      Result.isSuccess(value) && value.success.value >= 1
        ? yield* attempt(closeParen, value.success.next)
        : undefined;
    if (close === undefined || Result.isFailure(value)) {
      return yield* Effect.fail(
        parseError(at, `${type.name} with one positive integer modifier`, true),
      );
    }
    return read([value.success.value], close.next);
  });

/** An extension type after its name: modifiers, then array dimensions when the type has arrays. */
const decodeExtensionType = (
  schema: string | undefined,
  type: ExtensionType,
  cursor: Cursor,
): Effect.Effect<Read<TypeName>, ParseError> =>
  Effect.gen(function* () {
    const modifiers = yield* decodeExtensionModifiers(type, cursor);
    const extra = yield* attempt(openParen, modifiers.next);
    if (extra !== undefined) {
      const at = yield* tokenStart(modifiers.next);
      return yield* Effect.fail(
        parseError(at, `${type.name} with one positive integer modifier`, true),
      );
    }
    const dimensions = yield* decodeDimensions(modifiers.next);
    if (dimensions.value.length > 0 && !type.arrays) {
      const at = yield* tokenStart(modifiers.next);
      return yield* Effect.fail(
        parseError(at, `${type.name} is not accepted as an array element type`, true),
      );
    }
    return read<TypeName>(
      {
        name: type.name,
        ...(schema === undefined ? {} : { schema }),
        ...(modifiers.value === undefined ? {} : { modifiers: modifiers.value }),
        ...(dimensions.value.length === 0 ? {} : { dimensions: dimensions.value }),
      },
      dimensions.next,
    );
  });

/** Whether the unquoted word `first` starts a built-in spelling, supported or not. */
const isBuiltinWord = (first: string): boolean =>
  Object.hasOwn(keywordSpellings, first) ||
  Object.hasOwn(serialTypes, first) ||
  // `any` is a reserved word: only `"any"` is the pseudo-type.
  (first !== "any" && catalogType(first) !== undefined) ||
  ["char", "character", "double", "interval", "national", "nchar"].includes(first) ||
  ["bit", "time", "timestamp"].includes(first);

/** What follows a built-in base: no more modifiers, then array dimensions. */
const finishBase = (base: Read<Base>): Effect.Effect<Read<TypeName>, ParseError> =>
  Effect.gen(function* () {
    const extra = yield* attempt(openParen, base.next);
    if (extra !== undefined) {
      const at = yield* tokenStart(base.next);
      return yield* Effect.fail(parseError(at, `${base.value.name} without type modifiers`, true));
    }
    const written = yield* decodeDimensions(base.next);
    if (
      (base.value.array === true || written.value.length > 0) &&
      withoutArray.has(base.value.name)
    ) {
      const at = yield* tokenStart(base.next);
      return yield* Effect.fail(
        parseError(at, `type name (type "${base.value.name}[]" does not exist)`, true),
      );
    }
    if (base.value.array === true && written.value.length > 0) {
      const at = yield* tokenStart(base.next);
      return yield* Effect.fail(
        parseError(at, "type name (an array type name takes no array brackets)", true),
      );
    }
    const dimensions = base.value.array === true ? [{}] : written.value;
    return read(
      {
        name: base.value.name,
        ...(base.value.modifiers === undefined ? {} : { modifiers: base.value.modifiers }),
        ...(dimensions.length === 0 ? {} : { dimensions }),
      } as TypeName,
      written.next,
    );
  });

/** `%TYPE` and `%ROWTYPE` copy another object's type; they are not names. */
const copiedType = /^%[\s]*(?:row)?type\b/i;

/** A user type after its name: no modifiers, then array dimensions. */
const decodeUserType = (
  schema: string | undefined,
  name: string,
  cursor: Cursor,
): Effect.Effect<Read<TypeName>, ParseError> =>
  Effect.gen(function* () {
    const after = yield* tokenStart(cursor);
    const rest = after.source.slice(after.offset);
    const problem = rest.startsWith("(")
      ? "type name (user type names take no modifiers)"
      : rest.startsWith(".")
        ? "type name (a three-part type name is not supported yet)"
        : copiedType.test(rest)
          ? "type name (%TYPE is only read in CREATE FUNCTION parameter and result types)"
          : undefined;
    if (problem !== undefined) {
      return yield* Effect.fail(parseError(after, problem, true));
    }
    const dimensions = yield* decodeDimensions(cursor);
    return read<TypeName>(
      {
        name,
        ...(schema === undefined ? {} : { schema }),
        ...(dimensions.value.length === 0 ? {} : { dimensions: dimensions.value }),
        userDefined: true,
      },
      dimensions.next,
    );
  });

/** `schema.name` after the dot: a catalog extension's type or a user type. */
const decodeQualifiedType = (
  start: Cursor,
  schema: string,
  cursor: Cursor,
): Effect.Effect<Read<TypeName>, ParseError> =>
  Effect.gen(function* () {
    const at = yield* tokenStart(cursor);
    const found = yield* expect(names.columnLabel, cursor);
    const quoted = at.source[at.offset] === '"';
    const provided = extensionType(found.value);
    if (provided !== undefined && !quoted) {
      return yield* decodeExtensionType(schema, provided.value, found.next);
    }
    if (schema === "pg_catalog") {
      if (catalogType(found.value) === undefined) {
        return yield* Effect.fail(
          parseError(start, `type name (type pg_catalog.${found.value} does not exist)`, true),
        );
      }
      return yield* finishBase(yield* decodeCatalogName(start, found.value, found.next));
    }
    if (provided !== undefined) {
      return yield* Effect.fail(parseError(at, quotedBuiltin(found.value), true));
    }
    return yield* decodeUserType(schema, found.value, found.next);
  });

/** A quoted unqualified name: a user type, unless it is the name of a type that already exists. */
const decodeQuotedType = (
  start: Cursor,
  cursor: Cursor,
): Effect.Effect<Read<TypeName>, ParseError> =>
  Effect.gen(function* () {
    const found = yield* identifier.decode(cursor);
    // `pg_catalog` is searched first, so a quoted `pg_type` name (`"int4"`, `"char"`) is that type.
    if (catalogType(found.value) !== undefined) {
      return yield* finishBase(yield* decodeCatalogName(start, found.value, found.next));
    }
    // PostgreSQL reads a quoted `"serial"` as serial, so it is not a user type either.
    if (Object.hasOwn(serialTypes, found.value) || extensionType(found.value) !== undefined) {
      return yield* Effect.fail(parseError(start, quotedBuiltin(found.value), true));
    }
    return yield* decodeUserType(undefined, found.value, found.next);
  });

const decodeTypeName = (cursor: Cursor): Effect.Effect<Read<TypeName>, ParseError> =>
  Effect.gen(function* () {
    const start = yield* tokenStart(cursor);
    const qualifier = yield* attempt(identifier, cursor);
    const separator = qualifier && (yield* attempt(dot, qualifier.next));
    if (qualifier !== undefined && separator !== undefined) {
      return yield* decodeQualifiedType(start, qualifier.value, separator.next);
    }
    if (start.source[start.offset] === '"') {
      return yield* decodeQuotedType(start, cursor);
    }
    const first = yield* word.decode(cursor);
    const provided = extensionType(first.value);
    if (provided !== undefined) {
      return yield* decodeExtensionType(undefined, provided.value, first.next);
    }
    if (!isBuiltinWord(first.value)) {
      const name = yield* attempt(names.typeFunctionName, cursor);
      return name === undefined
        ? yield* Effect.fail(parseError(start, "type name"))
        : yield* decodeUserType(undefined, name.value, name.next);
    }
    return yield* finishBase(yield* decodeBase(start, first.value, first.next));
  });

const invalid = (message: string) =>
  Effect.fail(new EncodeError({ message: `Invalid PostgreSQL type name: ${message}` }));

/** The modifier list `(n, …)`, after checking it is non-empty and has at most `max` entries. */
const encodeModifiers = (
  modifiers: unknown,
  max: number,
  name: string,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (modifiers === undefined) {
      return "";
    }
    if (!Array.isArray(modifiers) || modifiers.length === 0) {
      return yield* invalid("modifiers must be a non-empty array");
    }
    if (modifiers.length > max) {
      return yield* invalid(`too many modifiers for ${name}`);
    }
    const parts: string[] = [];
    for (const [at, modifier] of (modifiers as unknown[]).entries()) {
      // The scale of `numeric` may be negative.
      parts.push(
        name === "numeric" && at === 1 && Number.isSafeInteger(modifier) && (modifier as number) < 0
          ? `-${yield* integer.encode(-(modifier as number))}`
          : yield* integer.encode(modifier as number),
      );
    }
    return `(${parts.join(", ")})`;
  });

/** `INTERVAL` with the modifiers `[range mask, precision]`, or `[precision]`, or none. */
const encodeInterval = (modifiers: unknown): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(modifiers) || modifiers.length !== 2) {
      return `INTERVAL${yield* encodeModifiers(modifiers, 1, "interval")}`;
    }
    return `INTERVAL ${yield* encodeIntervalFields(modifiers)}`;
  });

/** The fields `DAY TO SECOND(p)` of the modifiers `[range mask, precision]`. */
export const encodeIntervalFields = (modifiers: unknown): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const [mask, precision] = modifiers as [number, number];
    const range = Object.hasOwn(intervalRanges, mask) ? intervalRanges[mask] : undefined;
    if (range === undefined) {
      return yield* invalid(`${String(mask)} is not an interval field range`);
    }
    if (precision === intervalFullPrecision) {
      return range.toUpperCase();
    }
    if (!range.endsWith("second")) {
      return yield* invalid(`interval ${range} takes no precision`);
    }
    return `${range.toUpperCase()}${yield* encodeModifiers([precision], 1, "interval")}`;
  });

/** `[schema.]name(n)` of an extension type, with the qualifier as written. */
const encodeExtensionBase = (value: ExtensionTypeName): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const { modifiers, name, schema } = value;
    const provided = typeof name === "string" ? extensionType(name) : undefined;
    if (provided === undefined) {
      return yield* invalid(`unknown name ${String(name)}`);
    }
    if (schema !== undefined && (typeof schema !== "string" || schema === "")) {
      return yield* invalid("the schema of an extension type must be a non-empty name");
    }
    const rule = provided.value.modifier;
    const modifierText = yield* encodeModifiers(modifiers, rule === "none" ? 0 : 1, name);
    if (rule !== "none" && modifiers !== undefined && modifiers[0]! < 1) {
      return yield* invalid(`${name} takes one positive integer modifier`);
    }
    if (value.dimensions !== undefined && !provided.value.arrays) {
      return yield* invalid(`${name} has no array type`);
    }
    const qualifier = schema === undefined ? "" : `${yield* identifier.encode(schema)}.`;
    return `${qualifier}${name}${modifierText}`;
  });

/** `[schema.]name` of a user type; it is quoted where the bare word would read otherwise. */
const encodeUserBase = (value: UserTypeName): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const { modifiers, name, schema } = value as {
      readonly modifiers?: unknown;
      readonly name: unknown;
      readonly schema?: unknown;
    };
    if (typeof name !== "string" || name === "") {
      return yield* invalid("a user type needs a name");
    }
    if (modifiers !== undefined) {
      return yield* invalid("user type names take no modifiers");
    }
    if (schema === undefined) {
      if (
        catalogType(name) !== undefined ||
        Object.hasOwn(serialTypes, name) ||
        extensionType(name) !== undefined
      ) {
        return yield* invalid(`${name} names a built-in or extension type`);
      }
      const text = yield* names.typeFunctionName.encode(name);
      // Bare `double` would start `double precision`.
      return text === "double" ? `"${text}"` : text;
    }
    if (typeof schema !== "string" || schema === "") {
      return yield* invalid("the schema of a user type must be a non-empty name");
    }
    if (schema === "pg_catalog" || extensionType(name) !== undefined) {
      return yield* invalid(`${schema}.${name} names a built-in or extension type`);
    }
    return `${yield* identifier.encode(schema)}.${yield* names.columnLabel.encode(name)}`;
  });

/** The array dimensions `[]`/`[n]`, or nothing when there are none. */
export const encodeDimensions = (dimensions: unknown): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (dimensions === undefined) {
      return "";
    }
    if (!Array.isArray(dimensions) || dimensions.length === 0) {
      return yield* invalid("dimensions must be a non-empty array");
    }
    let text = "";
    for (const dimension of dimensions as unknown[]) {
      if (typeof dimension !== "object" || dimension === null) {
        return yield* invalid("a dimension must be an object");
      }
      const { size } = dimension as ArrayDimension;
      text += size === undefined ? "[]" : `[${yield* integer.encode(size)}]`;
    }
    return text;
  });

const encodeTypeName = (value: TypeName): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (typeof value !== "object" || value === null) {
      return yield* invalid("expected an object");
    }
    const { dimensions, name } = value;
    let typeText: string;
    if (isUserTypeName(value)) {
      typeText = yield* encodeUserBase(value);
    } else if (isPseudoTypeName(value) && value.schema === undefined) {
      if (value.modifiers !== undefined) {
        return yield* invalid(`${name} takes no modifiers`);
      }
      // `ANY` is reserved, so only the quoted spelling reads as the type.
      typeText = name === "any" ? '"any"' : name.toUpperCase();
    } else if (isBuiltinTypeName(value) && value.schema === undefined) {
      if (name === "interval") {
        typeText = yield* encodeInterval(value.modifiers);
      } else if (name === '"bit"') {
        // The word `bit` alone is `bit(1)`; a bit string without a length is only this spelling.
        typeText = yield* Effect.map(
          encodeModifiers(value.modifiers, 0, name),
          () => "pg_catalog.bit",
        );
      } else if (name === '"char"') {
        typeText = yield* Effect.map(encodeModifiers(value.modifiers, 0, name), () => name);
      } else {
        const modifierText = yield* encodeModifiers(value.modifiers, maxModifiers(name), name);
        // `WITHOUT TIME ZONE` is the default and is not written.
        const zone = / (with(?:out)?) time zone$/.exec(name);
        const base = zone ? name.slice(0, zone.index) : name;
        const suffix = zone?.[1] === "with" ? " WITH TIME ZONE" : "";
        typeText = `${base.toUpperCase()}${modifierText}${suffix}`;
      }
    } else {
      typeText = yield* encodeExtensionBase(value as ExtensionTypeName);
    }
    return `${typeText}${yield* encodeDimensions(dimensions)}`;
  });

/**
 * Builds the type-name codec of ADR 0003 Decision 3: a closed list of built-in spellings with
 * their modifiers, then array dimensions. Formatting writes the canonical name in upper case
 * (`TIME`/`TIMESTAMP` for the `without time zone` forms) and arrays with brackets.
 *
 * The extension catalog's types (ADR 0026 Decision 3) are accepted too, unqualified or qualified by
 * one schema, with the catalog's modifier rule. They are written in lower case with their
 * qualifier as given. Any other `[schema.]name` is a user type (ADR 0028 Decision 1), without
 * modifiers; the other `pg_catalog` types are rejected by name.
 */
export const typeName = (): Codec<TypeName> =>
  Object.freeze(
    located("TypeName", make<TypeName>({ decode: decodeTypeName, encode: encodeTypeName })),
  );

/**
 * The serial spellings and the integer type each expands to (ADR 0022 Decision 3). They are
 * only the type of a `CREATE TABLE` column, so they are not in `typeNames`.
 */
export const serialTypes = Object.freeze({
  bigserial: "bigint",
  serial: "integer",
  serial2: "smallint",
  serial4: "integer",
  serial8: "bigint",
  smallserial: "smallint",
} as const);

export type SerialSpelling = keyof typeof serialTypes;

/** A serial column type as written: the spelling is kept so that formatting preserves it. */
export interface SerialTypeName {
  readonly name: SerialSpelling;
}

/** The serial spelling of a type AST, or `undefined` for any other type. */
export const serialSpelling = (type: { readonly name: string }): SerialSpelling | undefined =>
  !isUserTypeName(type) && Object.hasOwn(serialTypes, type.name)
    ? (type.name as SerialSpelling)
    : undefined;

/**
 * `smallserial`, `serial` and `bigserial` with their `serial2`/`serial4`/`serial8` aliases,
 * unqualified. Any other word fails uncommitted; an array, modifiers or a qualified form after
 * it is a committed error naming the serial type.
 */
export const serialTypeName: Codec<SerialTypeName> = Object.freeze(
  located(
    "TypeName",
    make<SerialTypeName>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const start = yield* tokenStart(cursor);
          if (start.source[start.offset] === '"') {
            return yield* Effect.fail(parseError(start, "serial type"));
          }
          const found = yield* attempt(word, cursor);
          if (found === undefined || !Object.hasOwn(serialTypes, found.value)) {
            return yield* Effect.fail(parseError(start, "serial type"));
          }
          if ((yield* attempt(dot, found.next)) !== undefined) {
            return yield* Effect.fail(parseError(start, "serial type"));
          }
          const after = yield* tokenStart(found.next);
          const next = after.source[after.offset];
          if (next === "(") {
            return yield* Effect.fail(
              parseError(after, `${found.value} without type modifiers`, true),
            );
          }
          if (next === "[" || (yield* attempt(arrayKeyword, found.next)) !== undefined) {
            return yield* Effect.fail(
              parseError(after, `${found.value} is not accepted as an array element type`, true),
            );
          }
          return read<SerialTypeName>({ name: found.value as SerialSpelling }, found.next);
        }),
      encode: (value) =>
        typeof value === "object" && value !== null && serialSpelling(value) !== undefined
          ? Effect.succeed(value.name.toUpperCase())
          : invalid("not a serial type name"),
    }),
  ),
);

/**
 * The target of `::` and `CAST(… AS …)`: a type name, or `regclass` written bare. The caller
 * checks that the operand is a string literal. Any other use of `regclass` stays rejected by name.
 */
export const castTarget = (base: Codec<TypeName>): Codec<CastTypeName> =>
  Object.freeze(
    make<CastTypeName>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const start = yield* tokenStart(cursor);
          const found = yield* attempt(word, cursor);
          if (found?.value === regclassName && start.source[start.offset] !== '"') {
            const next = yield* tokenStart(found.next);
            if (!/[.([]/.test(next.source.slice(next.offset, next.offset + 1))) {
              return read<CastTypeName>({ name: regclassName }, found.next, [
                {
                  children: [],
                  end: found.next.offset,
                  kind: "TypeName",
                  start: cursor.offset,
                },
              ]);
            }
          }
          return yield* base.decode(cursor);
        }),
      encode: (value) =>
        isRegclass(value) ? Effect.succeed("regclass") : base.encode(value as TypeName),
    }),
  );
