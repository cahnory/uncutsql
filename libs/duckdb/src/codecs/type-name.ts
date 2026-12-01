import { Effect, Result } from "effect";

import { EncodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import { lowercaseAscii, uppercaseAscii } from "../lexer/characters.ts";
import { nameToken, scanWord } from "../lexer/identifier.ts";
import type { DuckdbLexicon } from "../lexer/lexicon.ts";
import { trivia } from "../lexer/trivia.ts";
import { keyword, lexeme, numberValue, punctuation, stringValue } from "./lexical.ts";

/** The parameterless types of ADR 0013 Decision 4, by their lower-case canonical name. */
export const primitiveTypeNames = Object.freeze([
  "boolean",
  "tinyint",
  "smallint",
  "integer",
  "bigint",
  "hugeint",
  "utinyint",
  "usmallint",
  "uinteger",
  "ubigint",
  "uhugeint",
  "float",
  "double",
  "varchar",
  "blob",
  "date",
  "time",
  "timestamp",
  "timestamptz",
  "interval",
  "uuid",
] as const);

export type PrimitiveTypeName = (typeof primitiveTypeNames)[number];

// The AST is stated as interfaces rather than inferred (ADR 0013 Decision 8). Names are the
// lower-case canonical names of Decision 5; an alias never reaches the AST.

/** A parameterless type. */
export interface PrimitiveType {
  readonly name: PrimitiveTypeName;
}

/** `DECIMAL(p,s)`, with the defaults filled in: bare is (18,3) and `(p)` is (p,0). */
export interface DecimalType {
  readonly name: "decimal";
  readonly precision: number;
  readonly scale: number;
}

/** `ENUM('a', …)`: ordered, distinct values, at least one. */
export interface EnumType {
  readonly name: "enum";
  readonly values: readonly string[];
}

/** `T[]`. */
export interface ListType {
  readonly element: TypeName;
  readonly name: "list";
}

/** `T[n]`, with 1 ≤ n ≤ 100000. */
export interface ArrayType {
  readonly element: TypeName;
  readonly length: number;
  readonly name: "array";
}

/** A struct field or a union member, with its declared spelling. */
export interface TypeField {
  readonly name: string;
  readonly type: TypeName;
}

/** `STRUCT(name T, …)`: ordered fields, at least one, distinct under ASCII folding. */
export interface StructType {
  readonly fields: readonly TypeField[];
  readonly name: "struct";
}

/** `MAP(K, V)`. */
export interface MapType {
  readonly key: TypeName;
  readonly name: "map";
  readonly value: TypeName;
}

/** `UNION(tag T, …)`: 1–255 ordered members, distinct under ASCII folding. */
export interface UnionType {
  readonly members: readonly TypeField[];
  readonly name: "union";
}

/** A DuckDB column type of the subset. */
export type TypeName =
  | ArrayType
  | DecimalType
  | EnumType
  | ListType
  | MapType
  | PrimitiveType
  | StructType
  | UnionType;

export const varcharLengthMessage =
  "DuckDB ignores VARCHAR lengths; use CHECK (length(column) <= n)";
export const decimalMissingScaleMessage = "DECIMAL(p,) is not supported: write the scale";
export const listCallMessage = (name: string): string => `${name}(T) is not supported: write T[]`;
export const emptyStructMessage = "the empty STRUCT is not supported";
export const unsupportedTypeMessage = (name: string): string => `${name} is not supported`;
export const unknownTypeMessage = (name: string): string => `unknown type ${name}`;
export const duplicateFieldMessage = (kind: "STRUCT" | "UNION", name: string): string =>
  `duplicate ${kind} ${kind === "STRUCT" ? "field" : "tag"} name "${name}" (names compare case-insensitively)`;

const maxDecimalWidth = 38;
const maxArrayLength = 100_000;
const maxUnionMembers = 255;

/** Lower-case spellings of the parameterless types. `time`, `timestamp` and `double` read more. */
const primitiveSpellings: Readonly<Record<string, PrimitiveTypeName>> = {
  bigint: "bigint",
  binary: "blob",
  blob: "blob",
  bool: "boolean",
  boolean: "boolean",
  bpchar: "varchar",
  bytea: "blob",
  char: "varchar",
  date: "date",
  datetime: "timestamp",
  double: "double",
  float: "float",
  float4: "float",
  float8: "double",
  hugeint: "hugeint",
  int: "integer",
  int1: "tinyint",
  int2: "smallint",
  int4: "integer",
  int8: "bigint",
  integer: "integer",
  interval: "interval",
  logical: "boolean",
  long: "bigint",
  real: "float",
  short: "smallint",
  signed: "integer",
  smallint: "smallint",
  string: "varchar",
  text: "varchar",
  time: "time",
  timestamp: "timestamp",
  timestamptz: "timestamptz",
  tinyint: "tinyint",
  ubigint: "ubigint",
  uhugeint: "uhugeint",
  uinteger: "uinteger",
  usmallint: "usmallint",
  utinyint: "utinyint",
  uuid: "uuid",
  varbinary: "blob",
  varchar: "varchar",
};

/** Types DuckDB has that the subset leaves out, by lower-case spelling, with the name to report. */
const outOfScope: Readonly<Record<string, string>> = {
  bignum: "BIGNUM",
  bit: "BIT",
  bitstring: "BITSTRING",
  geometry: "GEOMETRY",
  json: "JSON",
  timestamp_ms: "TIMESTAMP_MS",
  timestamp_ns: "TIMESTAMP_NS",
  timestamp_s: "TIMESTAMP_S",
  timetz: "TIMETZ",
  tuple: "TUPLE",
  variant: "VARIANT",
};

const canonicalText = (name: PrimitiveTypeName): string =>
  name === "timestamptz" ? "TIMESTAMP WITH TIME ZONE" : uppercaseAscii(name);

const has = <V>(record: Readonly<Record<string, V>>, key: string): V | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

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

/** An unsigned decimal integer. Other numbers are committed errors. */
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
      : Effect.fail(new EncodeError({ message: `Invalid integer: ${String(value)}` })),
});

const openParen = punctuation("(");
const closeParen = punctuation(")");
const comma = punctuation(",");
const openBracket = punctuation("[");
const closeBracket = punctuation("]");
const dot = punctuation(".");
const precisionKeyword = keyword("PRECISION");
const timeKeyword = keyword("TIME");
const varyingKeyword = keyword("VARYING");
const withKeyword = keyword("WITH");
const withoutKeyword = keyword("WITHOUT");
const zoneKeyword = keyword("ZONE");

/** Runs `codec`; an uncommitted failure gives `undefined`, a committed one propagates. */
const attempt = <A>(
  codec: Codec<A>,
  cursor: Cursor,
): Effect.Effect<Read<A> | undefined, ParseError> =>
  Effect.flatMap(Effect.result(codec.decode(cursor)), (result) =>
    Result.isSuccess(result)
      ? Effect.succeed(result.success)
      : result.failure.committed
        ? Effect.fail(result.failure)
        : Effect.succeed(undefined),
  );

/** `codec` that must match: a failure is committed. */
const expect = <A>(codec: Codec<A>, cursor: Cursor): Effect.Effect<Read<A>, ParseError> =>
  Effect.mapError(codec.decode(cursor), (error) => error.with({ committed: true }));

/** The cursor at the next token, after trivia. */
const tokenStart = (cursor: Cursor): Effect.Effect<Cursor, ParseError> =>
  Effect.map(trivia.decode(cursor), (result) => result.next);

/** A committed error at the next token after `cursor`. */
const failAt = (cursor: Cursor, message: string): Effect.Effect<never, ParseError> =>
  Effect.flatMap(tokenStart(cursor), (at) => Effect.fail(parseError(at, message, true)));

/** `WITH TIME ZONE` (true), `WITHOUT TIME ZONE` (false) or nothing (undefined). */
const decodeZone = (cursor: Cursor): Effect.Effect<Read<boolean | undefined>, ParseError> =>
  Effect.gen(function* () {
    const without = yield* attempt(withoutKeyword, cursor);
    const withWord = without ?? (yield* attempt(withKeyword, cursor));
    if (withWord === undefined) {
      return read(undefined, cursor);
    }
    const time = yield* expect(timeKeyword, withWord.next);
    const zone = yield* expect(zoneKeyword, time.next);
    return read(without === undefined, zone.next);
  });

/** A struct field or union member name, and the codecs a type-name rule reads. */
export interface TypeNameRuleInput {
  /** The grammar's keywords. Field names quote every keyword when written, as DuckDB does. */
  readonly lexicon: DuckdbLexicon;
  /** The type-name knot, tied with `lazy` by the assembly: nested types read it. */
  readonly typeName: Codec<TypeName>;
}

/** Why a type-name node is invalid, ignoring its nested types, or `undefined`. */
export const typeNameProblem = (value: TypeName): string | undefined => {
  if (typeof value !== "object" || value === null) {
    return "expected an object";
  }
  const isCount = (count: unknown, min: number, max: number): boolean =>
    Number.isSafeInteger(count) && (count as number) >= min && (count as number) <= max;
  const fieldsProblem = (
    kind: "STRUCT" | "UNION",
    fields: readonly TypeField[],
    max: number,
  ): string | undefined => {
    if (!Array.isArray(fields) || fields.length === 0 || fields.length > max) {
      return `${kind} needs 1 to ${max} ${kind === "STRUCT" ? "fields" : "members"}`;
    }
    const seen = new Set<string>();
    for (const field of fields) {
      if (typeof field !== "object" || field === null || typeof field.name !== "string") {
        return `${kind} entries must be { name, type } objects`;
      }
      if (field.name === "" || field.name.includes("\0")) {
        return `${kind} names must be non-empty strings without NUL`;
      }
      const key = lowercaseAscii(field.name);
      if (seen.has(key)) {
        return duplicateFieldMessage(kind, field.name);
      }
      seen.add(key);
    }
    return undefined;
  };
  switch (value.name) {
    case "decimal":
      return isCount(value.precision, 1, maxDecimalWidth) &&
        isCount(value.scale, 0, value.precision)
        ? undefined
        : `DECIMAL needs 1 <= precision <= ${maxDecimalWidth} and 0 <= scale <= precision`;
    case "enum": {
      const values: unknown = value.values;
      return Array.isArray(values) &&
        values.length > 0 &&
        values.every((item) => typeof item === "string" && !item.includes("\0")) &&
        new Set(values).size === values.length
        ? undefined
        : "ENUM needs distinct string values, at least one";
    }
    case "array":
      return isCount(value.length, 1, maxArrayLength)
        ? undefined
        : `ARRAY length must be between 1 and ${maxArrayLength}`;
    case "struct":
      return fieldsProblem("STRUCT", value.fields, Number.MAX_SAFE_INTEGER);
    case "union":
      return fieldsProblem("UNION", value.members, maxUnionMembers);
    case "list":
    case "map":
      return undefined;
    default:
      return (primitiveTypeNames as readonly string[]).includes(value.name)
        ? undefined
        : `unknown name ${String((value as { name: unknown }).name)}`;
  }
};

/**
 * Builds the type-name codec of ADR 0013 Decision 4 over `typeName`, the knot the nested types
 * read: the closed list of types and aliases, `DECIMAL` with its defaults, `ENUM`, `STRUCT`,
 * `MAP` and `UNION`, then `[]` and `[n]` suffixes applied left to right. Every out-of-scope form
 * is a committed error naming it. Formatting writes the canonical upper-case spelling, which is
 * the text of `duckdb_columns().data_type` (P8).
 */
export const typeNameRule = ({ lexicon, typeName }: TypeNameRuleInput): Codec<TypeName> => {
  // DuckDB reads a bare field name unless it is reserved, and quotes every keyword when writing.
  const keywords = new Set([
    ...lexicon.reserved,
    ...lexicon.unreserved,
    ...lexicon.columnName,
    ...lexicon.typeFunction,
  ]);
  const fieldName = lexeme(nameToken(new Set(lexicon.reserved), keywords));

  /** `( name T [, …] )` after STRUCT or UNION, with folded duplicates rejected. */
  const decodeFields = (
    kind: "STRUCT" | "UNION",
    cursor: Cursor,
  ): Effect.Effect<Read<readonly TypeField[]>, ParseError> =>
    Effect.gen(function* () {
      const open = yield* expect(openParen, cursor);
      if ((yield* attempt(closeParen, open.next)) !== undefined) {
        return yield* failAt(
          open.next,
          kind === "STRUCT" ? emptyStructMessage : "UNION needs at least one member",
        );
      }
      const fields: TypeField[] = [];
      const seen = new Set<string>();
      let next = open.next;
      while (true) {
        const at = yield* tokenStart(next);
        const name = yield* expect(fieldName, next);
        const key = lowercaseAscii(name.value);
        if (seen.has(key)) {
          return yield* Effect.fail(parseError(at, duplicateFieldMessage(kind, name.value), true));
        }
        seen.add(key);
        const type = yield* expect(typeName, name.next);
        fields.push({ name: name.value, type: type.value });
        next = type.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          break;
        }
        if ((yield* attempt(closeParen, separator.next)) !== undefined) {
          return yield* failAt(separator.next, "a trailing comma is not supported");
        }
        if (kind === "UNION" && fields.length === maxUnionMembers) {
          return yield* failAt(separator.next, `UNION has at most ${maxUnionMembers} members`);
        }
        next = separator.next;
      }
      const close = yield* expect(closeParen, next);
      return read(fields, close.next);
    });

  /** `( 'a' [, …] )` after ENUM. */
  const decodeEnum = (cursor: Cursor): Effect.Effect<Read<EnumType>, ParseError> =>
    Effect.gen(function* () {
      const open = yield* expect(openParen, cursor);
      if ((yield* attempt(closeParen, open.next)) !== undefined) {
        return yield* failAt(open.next, "ENUM needs at least one value");
      }
      const values: string[] = [];
      let next = open.next;
      while (true) {
        const at = yield* tokenStart(next);
        const value = yield* expect(stringValue, next);
        if (values.includes(value.value)) {
          return yield* Effect.fail(
            parseError(at, `duplicate ENUM value '${value.value.replaceAll("'", "''")}'`, true),
          );
        }
        values.push(value.value);
        next = value.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          break;
        }
        next = separator.next;
      }
      const close = yield* expect(closeParen, next);
      return read<EnumType>({ name: "enum", values }, close.next);
    });

  /** `[(p[,s])]` after DECIMAL or NUMERIC. */
  const decodeDecimal = (cursor: Cursor): Effect.Effect<Read<DecimalType>, ParseError> =>
    Effect.gen(function* () {
      const open = yield* attempt(openParen, cursor);
      if (open === undefined) {
        return read<DecimalType>({ name: "decimal", precision: 18, scale: 3 }, cursor);
      }
      const precisionAt = yield* tokenStart(open.next);
      const precision = yield* expect(integer, open.next);
      if (precision.value < 1 || precision.value > maxDecimalWidth) {
        return yield* Effect.fail(
          parseError(precisionAt, `DECIMAL width must be between 1 and ${maxDecimalWidth}`, true),
        );
      }
      const separator = yield* attempt(comma, precision.next);
      let scale = 0;
      let next = precision.next;
      if (separator !== undefined) {
        if ((yield* attempt(closeParen, separator.next)) !== undefined) {
          return yield* failAt(separator.next, decimalMissingScaleMessage);
        }
        const scaleAt = yield* tokenStart(separator.next);
        const scaleRead = yield* expect(integer, separator.next);
        if (scaleRead.value > precision.value) {
          return yield* Effect.fail(
            parseError(scaleAt, "DECIMAL scale cannot be greater than width", true),
          );
        }
        scale = scaleRead.value;
        next = scaleRead.next;
      }
      const close = yield* expect(closeParen, next);
      return read<DecimalType>({ name: "decimal", precision: precision.value, scale }, close.next);
    });

  /** The type after its first word, before suffixes. */
  const decodeBase = (
    start: Cursor,
    first: string,
    cursor: Cursor,
  ): Effect.Effect<Read<TypeName>, ParseError> =>
    Effect.gen(function* () {
      switch (first) {
        case "decimal":
        case "numeric":
          return yield* decodeDecimal(cursor);
        case "enum":
          return yield* decodeEnum(cursor);
        case "struct": {
          const fields = yield* decodeFields("STRUCT", cursor);
          return read<TypeName>({ fields: fields.value, name: "struct" }, fields.next);
        }
        case "union": {
          const members = yield* decodeFields("UNION", cursor);
          return read<TypeName>({ members: members.value, name: "union" }, members.next);
        }
        case "map": {
          const open = yield* expect(openParen, cursor);
          const key = yield* expect(typeName, open.next);
          const separator = yield* expect(comma, key.next);
          const value = yield* expect(typeName, separator.next);
          const close = yield* expect(closeParen, value.next);
          return read<TypeName>({ key: key.value, name: "map", value: value.value }, close.next);
        }
        case "list":
        case "array":
          if ((yield* attempt(openParen, cursor)) !== undefined) {
            return yield* Effect.fail(
              parseError(start, listCallMessage(uppercaseAscii(first)), true),
            );
          }
          break;
        case "double":
          if ((yield* attempt(precisionKeyword, cursor)) !== undefined) {
            return yield* Effect.fail(
              parseError(start, "DOUBLE PRECISION is not supported: write DOUBLE", true),
            );
          }
          break;
        case "char":
          if ((yield* attempt(varyingKeyword, cursor)) !== undefined) {
            return yield* Effect.fail(
              parseError(start, "CHAR VARYING is not supported: write VARCHAR", true),
            );
          }
          break;
        case "time":
        case "timestamp": {
          const zone = yield* decodeZone(cursor);
          if (zone.value === false) {
            return yield* Effect.fail(
              parseError(
                start,
                `${uppercaseAscii(first)} WITHOUT TIME ZONE is not supported: write ${uppercaseAscii(first)}`,
                true,
              ),
            );
          }
          if (zone.value === true) {
            if (first === "time") {
              return yield* Effect.fail(
                parseError(start, unsupportedTypeMessage("TIME WITH TIME ZONE"), true),
              );
            }
            return read<TypeName>({ name: "timestamptz" }, zone.next);
          }
          break;
        }
      }
      const unsupported = has(outOfScope, first);
      if (unsupported !== undefined) {
        return yield* Effect.fail(parseError(start, unsupportedTypeMessage(unsupported), true));
      }
      const name = has(primitiveSpellings, first);
      if (name === undefined) {
        return yield* Effect.fail(parseError(start, unknownTypeMessage(first), true));
      }
      if ((yield* attempt(openParen, cursor)) !== undefined) {
        return yield* failAt(
          cursor,
          name === "varchar" ? varcharLengthMessage : `${canonicalText(name)} takes no parameters`,
        );
      }
      return read<TypeName>({ name }, cursor);
    });

  /** `[]` and `[n]` suffixes, each wrapping the type read so far. */
  const decodeSuffixes = (read0: Read<TypeName>): Effect.Effect<Read<TypeName>, ParseError> =>
    Effect.gen(function* () {
      let element = read0.value;
      let next = read0.next;
      while (true) {
        const open = yield* attempt(openBracket, next);
        if (open === undefined) {
          return read(element, next);
        }
        const lengthAt = yield* tokenStart(open.next);
        const length = yield* attempt(integer, open.next);
        if (length !== undefined && (length.value < 1 || length.value > maxArrayLength)) {
          return yield* Effect.fail(
            parseError(lengthAt, `ARRAY length must be between 1 and ${maxArrayLength}`, true),
          );
        }
        const close = yield* expect(closeBracket, length?.next ?? open.next);
        element =
          length === undefined
            ? { element, name: "list" }
            : { element, length: length.value, name: "array" };
        next = close.next;
      }
    });

  const decodeTypeName = (cursor: Cursor): Effect.Effect<Read<TypeName>, ParseError> =>
    Effect.gen(function* () {
      const start = yield* tokenStart(cursor);
      const char = start.source[start.offset];
      if (char === '"' || char === "`") {
        return yield* Effect.fail(parseError(start, "quoted type names are not supported", true));
      }
      const first = yield* word.decode(cursor);
      if ((yield* attempt(dot, first.next)) !== undefined) {
        return yield* Effect.fail(
          parseError(start, "schema-qualified type names are not supported", true),
        );
      }
      return yield* decodeSuffixes(yield* decodeBase(start, first.value, first.next));
    });

  const invalid = (message: string) =>
    Effect.fail(new EncodeError({ message: `Invalid DuckDB type name: ${message}` }));

  const encodeFields = (
    kind: string,
    fields: readonly TypeField[],
  ): Effect.Effect<string, EncodeError> =>
    Effect.map(
      Effect.forEach(fields, (field) =>
        Effect.gen(function* () {
          const name = yield* fieldName.encode(field.name);
          const type = yield* typeName.encode(field.type);
          return `${name} ${type}`;
        }),
      ),
      (parts) => `${kind}(${parts.join(", ")})`,
    );

  const encodeTypeName = (value: TypeName): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const problem = typeNameProblem(value);
      if (problem !== undefined) {
        return yield* invalid(problem);
      }
      switch (value.name) {
        case "decimal":
          return `DECIMAL(${value.precision},${value.scale})`;
        case "enum": {
          const values = yield* Effect.forEach(value.values, (item) => stringValue.encode(item));
          return `ENUM(${values.join(", ")})`;
        }
        case "list":
          return `${yield* typeName.encode(value.element)}[]`;
        case "array":
          return `${yield* typeName.encode(value.element)}[${value.length}]`;
        case "struct":
          return yield* encodeFields("STRUCT", value.fields);
        case "union":
          return yield* encodeFields("UNION", value.members);
        case "map":
          return `MAP(${yield* typeName.encode(value.key)}, ${yield* typeName.encode(value.value)})`;
        default:
          return canonicalText(value.name);
      }
    });

  return Object.freeze(
    located("TypeName", make<TypeName>({ decode: decodeTypeName, encode: encodeTypeName })),
  );
};
