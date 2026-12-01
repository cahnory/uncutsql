import { Effect, Result } from "effect";

import { EncodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import { defaultSyntax } from "./syntax.ts";
import type { MysqlSyntax } from "./syntax.ts";

/** The canonical type names of ADR 0009 Decision 4. Aliases decode to these. */
export const typeNames = Object.freeze([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "bigint",
  "boolean",
  "decimal",
  "float",
  "double",
  "date",
  "year",
  "time",
  "datetime",
  "timestamp",
  "char",
  "varchar",
  "binary",
  "varbinary",
  "tinytext",
  "text",
  "mediumtext",
  "longtext",
  "tinyblob",
  "blob",
  "mediumblob",
  "longblob",
  "enum",
  "set",
  "json",
] as const);

export type TypeNameKey = (typeof typeNames)[number];

/**
 * A type name as declared, with its canonical name. Absent parameters are omitted: defaults
 * (`decimal` → 10, 0; bare `char` → 1; `fsp` → 0) are filled by the model, not the AST.
 * `charset` and `collation` are lower-cased; the model maps aliases and fills defaults.
 */
export interface TypeName {
  readonly charset?: string;
  readonly collation?: string;
  readonly fsp?: number;
  readonly length?: number;
  readonly name: TypeNameKey;
  readonly precision?: number;
  readonly scale?: number;
  readonly unsigned?: true;
  readonly values?: readonly string[];
}

type Parameter = "fsp" | "length" | "precision" | "scale" | "unsigned" | "values";

const integerNames: ReadonlySet<TypeNameKey> = new Set([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "bigint",
]);

/** The types that have a charset and collation. */
export const charsetTypes: ReadonlySet<TypeNameKey> = new Set([
  "char",
  "varchar",
  "tinytext",
  "text",
  "mediumtext",
  "longtext",
  "enum",
  "set",
]);

/** The parameters each name accepts, besides `charset` and `collation`. */
export const typeParameters = (name: TypeNameKey): readonly Parameter[] => {
  if (integerNames.has(name)) {
    return ["unsigned"];
  }
  switch (name) {
    case "decimal":
      return ["precision", "scale"];
    case "time":
    case "datetime":
    case "timestamp":
      return ["fsp"];
    case "char":
    case "varchar":
    case "binary":
    case "varbinary":
      return ["length"];
    case "enum":
    case "set":
      return ["values"];
    default:
      return [];
  }
};

/** The names that require their parameter. */
const required: Partial<Record<TypeNameKey, Parameter>> = {
  enum: "values",
  set: "values",
  varbinary: "length",
  varchar: "length",
};

/**
 * One first word of a type name: the canonical type it reads as, or a committed rejection with
 * its message.
 */
export type TypeNameMember =
  | { readonly _tag: "Rejected"; readonly message: string }
  | { readonly _tag: "Type"; readonly name: TypeNameKey };

/**
 * The type-name member record: each lower-case first word with its member. A word that is not a
 * key is not a type name. The parameters a type reads follow from its canonical name.
 */
export type MysqlTypeNameMembers = Readonly<Record<string, TypeNameMember>>;

/** The first word of each spelling, with its canonical name. */
const spellings: Readonly<Record<string, TypeNameKey>> = {
  bigint: "bigint",
  binary: "binary",
  blob: "blob",
  bool: "boolean",
  boolean: "boolean",
  char: "char",
  character: "char",
  date: "date",
  datetime: "datetime",
  dec: "decimal",
  decimal: "decimal",
  double: "double",
  enum: "enum",
  fixed: "decimal",
  float: "float",
  int: "int",
  integer: "int",
  json: "json",
  longblob: "longblob",
  longtext: "longtext",
  mediumblob: "mediumblob",
  mediumint: "mediumint",
  mediumtext: "mediumtext",
  numeric: "decimal",
  real: "double",
  set: "set",
  smallint: "smallint",
  text: "text",
  time: "time",
  timestamp: "timestamp",
  tinyblob: "tinyblob",
  tinyint: "tinyint",
  tinytext: "tinytext",
  varbinary: "varbinary",
  varchar: "varchar",
  year: "year",
};

const spatialMessage = "spatial types are not supported";
const nationalMessage =
  "NATIONAL, NCHAR and NVARCHAR are not supported: write CHAR or VARCHAR with a CHARACTER SET";

/** First words of forms MySQL accepts and the subset leaves out, with their committed errors. */
const outOfScope: Readonly<Record<string, string>> = {
  bit: "the bit type is not supported",
  float4: "FLOAT4 is not supported: write FLOAT",
  float8: "FLOAT8 is not supported: write DOUBLE",
  geomcollection: spatialMessage,
  geometry: spatialMessage,
  geometrycollection: spatialMessage,
  int1: "INT1 is not supported: write TINYINT",
  int2: "INT2 is not supported: write SMALLINT",
  int3: "INT3 is not supported: write MEDIUMINT",
  int4: "INT4 is not supported: write INT",
  int8: "INT8 is not supported: write BIGINT",
  linestring: spatialMessage,
  long: "LONG and LONG VARCHAR are not supported: write MEDIUMTEXT or MEDIUMBLOB",
  middleint: "MIDDLEINT is not supported: write MEDIUMINT",
  multilinestring: spatialMessage,
  multipoint: spatialMessage,
  multipolygon: spatialMessage,
  national: nationalMessage,
  nchar: nationalMessage,
  nvarchar: nationalMessage,
  point: spatialMessage,
  polygon: spatialMessage,
  serial: "SERIAL is not supported: write BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE",
  varcharacter: "VARCHARACTER is not supported: write VARCHAR",
};

/** MySQL 8.4's type names: a fresh record, its spellings then its rejected first words. */
export const mysqlTypeNameMembers = (): Record<string, TypeNameMember> => ({
  ...Object.fromEntries(
    Object.entries(spellings).map(([word, name]) => [word, { _tag: "Type" as const, name }]),
  ),
  ...Object.fromEntries(
    Object.entries(outOfScope).map(([word, message]) => [
      word,
      { _tag: "Rejected" as const, message },
    ]),
  ),
});

/** A frozen copy of `members` with lower-case keys, so later changes to it have no effect. */
export const copyTypeNameMembers = (members: MysqlTypeNameMembers): MysqlTypeNameMembers =>
  Object.freeze(
    Object.fromEntries(
      Object.entries(members).map(([word, member]) => [
        word.toLowerCase(),
        Object.freeze(
          member._tag === "Type"
            ? { _tag: member._tag, name: member.name }
            : { _tag: member._tag, message: member.message },
        ),
      ]),
    ),
  );

const defaultTypeNameMembers = copyTypeNameMembers(mysqlTypeNameMembers());

export const displayWidthMessage = (name: string): string =>
  `integer display widths are deprecated: write ${name.toUpperCase()} without (n)`;
export const zerofillMessage = "ZEROFILL is deprecated: format numbers in queries";
export const unsignedMessage = (name: string): string =>
  `UNSIGNED is deprecated on ${name.toUpperCase()}: use a CHECK constraint`;
export const floatScaleMessage = (name: string): string =>
  `${name.toUpperCase()}(M,D) is deprecated: write ${name.toUpperCase()}, or DECIMAL(M,D)`;
export const yearWidthMessage = "year(4) display width is deprecated: write YEAR";
export const sizedLobMessage = (name: string): string =>
  `${name}(n) picks a type by size: write TINY${name.toUpperCase()}, ${name.toUpperCase()}, MEDIUM${name.toUpperCase()} or LONG${name.toUpperCase()}`;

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

interface Collation {
  readonly charset?: string;
  readonly collation?: string;
}

type Base = Omit<TypeName, "charset" | "collation">;

const charsetWord = /^[A-Za-z0-9_]+$/;

const invalid = (message: string) =>
  Effect.fail(new EncodeError({ message: `Invalid type name: ${message}` }));

/**
 * Builds the type-name codec of ADR 0009 Decision 4 over a type-name member record and a syntax
 * record (MySQL's by default): the record's spellings, their parameters, `[UN]SIGNED` and
 * `[CHARACTER SET …] [COLLATE …]`. Formatting writes the canonical name in upper case and drops
 * `SIGNED`. Only the canonical names of the record's `Type` members are read and written: a form
 * that reads as another name (`FLOAT(30)` as `double`, `CHAR VARYING` as `varchar`) is a committed
 * error when the record has no member of that name.
 */
export const typeName = (
  members: MysqlTypeNameMembers = defaultTypeNameMembers,
  syntax: MysqlSyntax = defaultSyntax,
): Codec<TypeName> => {
  const supported: ReadonlySet<TypeNameKey> = new Set(
    Object.values(members).flatMap((member) => (member._tag === "Type" ? [member.name] : [])),
  );
  const {
    charsetName,
    closeParen,
    comma,
    integer,
    keyword,
    openParen,
    rejectAt,
    stringValue,
    tokenStart,
    word,
  } = syntax;
  const characterKeyword = keyword("CHARACTER");
  const charsetKeyword = keyword("CHARSET");
  const collateKeyword = keyword("COLLATE");
  const precisionKeyword = keyword("PRECISION");
  const setKeyword = keyword("SET");
  const signedKeyword = keyword("SIGNED");
  const unsignedKeyword = keyword("UNSIGNED");
  const varyingKeyword = keyword("VARYING");
  const zerofillKeyword = keyword("ZEROFILL");

  /** String-type attributes outside the subset, with their committed errors. */
  const stringAttributes: ReadonlyArray<readonly [Codec<void>, string]> = [
    [keyword("BINARY"), "the BINARY attribute is deprecated: write COLLATE with a _bin collation"],
    [keyword("ASCII"), "the ASCII attribute is deprecated: write CHARACTER SET latin1"],
    [keyword("UNICODE"), "the UNICODE attribute (CHARACTER SET ucs2) is not supported"],
    [keyword("BYTE"), "the BYTE attribute is not supported: use BINARY or VARBINARY"],
  ];

  /** `( n )` or nothing. A `,` after `n` is a committed error with `pairMessage`. */
  const decodeSingle = (
    cursor: Cursor,
    pairMessage: string,
  ): Effect.Effect<Read<number | undefined>, ParseError> =>
    Effect.gen(function* () {
      const open = yield* attempt(openParen, cursor);
      if (open === undefined) {
        return read(undefined, cursor);
      }
      const value = yield* expect(integer, open.next);
      if ((yield* attempt(comma, value.next)) !== undefined) {
        return yield* rejectAt(value.next, pairMessage);
      }
      const close = yield* expect(closeParen, value.next);
      return read(value.value, close.next);
    });

  /** A committed error when `(` follows: the type takes no parameters. */
  const noParameters = (cursor: Cursor, message: string): Effect.Effect<void, ParseError> =>
    Effect.flatMap(attempt(openParen, cursor), (open) =>
      open === undefined ? Effect.void : rejectAt(cursor, message),
    );

  /** `[SIGNED | UNSIGNED]`, with `ZEROFILL` and disallowed `UNSIGNED` as committed errors. */
  const decodeSign = (
    cursor: Cursor,
    name: TypeNameKey,
  ): Effect.Effect<Read<boolean>, ParseError> =>
    Effect.gen(function* () {
      let next = cursor;
      let unsigned: boolean | undefined;
      while (true) {
        if ((yield* attempt(zerofillKeyword, next)) !== undefined) {
          return yield* rejectAt(next, zerofillMessage);
        }
        const isUnsigned = yield* attempt(unsignedKeyword, next);
        if (isUnsigned !== undefined && !integerNames.has(name)) {
          return yield* rejectAt(next, unsignedMessage(name));
        }
        const sign = isUnsigned ?? (yield* attempt(signedKeyword, next));
        if (sign === undefined) {
          return read(unsigned === true, next);
        }
        if (unsigned !== undefined) {
          return yield* rejectAt(next, "a single SIGNED or UNSIGNED");
        }
        unsigned = isUnsigned !== undefined;
        next = sign.next;
      }
    });

  /** A committed error when a string-type attribute (`BINARY`, `ASCII`, …) follows. */
  const rejectAttributes = (cursor: Cursor): Effect.Effect<void, ParseError> =>
    Effect.gen(function* () {
      for (const [attribute, message] of stringAttributes) {
        if ((yield* attempt(attribute, cursor)) !== undefined) {
          return yield* rejectAt(cursor, message);
        }
      }
    });

  /** `[CHARACTER SET name | CHARSET name] [COLLATE name]` after any type; the model checks them. */
  const decodeCharset = (
    cursor: Cursor,
    name: TypeNameKey,
  ): Effect.Effect<Read<Collation>, ParseError> =>
    Effect.gen(function* () {
      const stringType = charsetTypes.has(name);
      if (stringType) {
        yield* rejectAttributes(cursor);
      }
      let next = cursor;
      let charset: string | undefined;
      const character = yield* attempt(characterKeyword, next);
      const introducer =
        character === undefined
          ? yield* attempt(charsetKeyword, next)
          : yield* expect(setKeyword, character.next);
      if (introducer !== undefined) {
        const value = yield* charsetName(introducer.next);
        charset = value.value;
        next = value.next;
        if (stringType) {
          yield* rejectAttributes(next);
        }
      }
      let collation: string | undefined;
      const collate = yield* attempt(collateKeyword, next);
      if (collate !== undefined) {
        const value = yield* charsetName(collate.next);
        collation = value.value;
        next = value.next;
      }
      return read(
        {
          ...(charset === undefined ? {} : { charset }),
          ...(collation === undefined ? {} : { collation }),
        },
        next,
      );
    });

  /** `( 'a' [, 'b' …] )`, required. */
  const decodeValues = (
    cursor: Cursor,
    name: string,
  ): Effect.Effect<Read<readonly string[]>, ParseError> =>
    Effect.gen(function* () {
      const open = yield* attempt(openParen, cursor);
      if (open === undefined) {
        return yield* rejectAt(cursor, `${name} value list ('…', …)`);
      }
      const values: string[] = [];
      let next = open.next;
      while (true) {
        const value = yield* expect(stringValue, next);
        values.push(value.value);
        const separator = yield* attempt(comma, value.next);
        if (separator === undefined) {
          const close = yield* expect(closeParen, value.next);
          return read(values, close.next);
        }
        next = separator.next;
      }
    });

  /** The type after its first word, with its parameters and sign. */
  const decodeBase = (
    start: Cursor,
    first: string,
    cursor: Cursor,
  ): Effect.Effect<Read<Base>, ParseError> =>
    Effect.gen(function* () {
      const member = Object.hasOwn(members, first) ? members[first] : undefined;
      if (member === undefined) {
        return yield* Effect.fail(parseError(start, "type name"));
      }
      if (member._tag === "Rejected") {
        return yield* Effect.fail(parseError(start, member.message, true));
      }
      const base = yield* decodeMember(first, member.name, cursor, start);
      return supported.has(base.value.name)
        ? base
        : yield* Effect.fail(
            parseError(start, `${base.value.name.toUpperCase()} is not supported`, true),
          );
    });

  /** The type after a first word that reads as `canonical`. */
  const decodeMember = (
    first: string,
    canonical: TypeNameKey,
    cursor: Cursor,
    start: Cursor,
  ): Effect.Effect<Read<Base>, ParseError> =>
    Effect.gen(function* () {
      if (canonical === "float") {
        const precision = yield* decodeSingle(cursor, floatScaleMessage("float"));
        const p = precision.value;
        if (p !== undefined && p > 53) {
          return yield* Effect.fail(
            parseError(start, `float precision ${p} is out of range: 0 to 53`, true),
          );
        }
        const name = p !== undefined && p > 24 ? "double" : "float";
        const sign = yield* decodeSign(precision.next, "float");
        return read({ name }, sign.next);
      }
      if (canonical === "double") {
        const precision = first === "double" ? yield* attempt(precisionKeyword, cursor) : undefined;
        const after = precision?.next ?? cursor;
        yield* noParameters(after, floatScaleMessage(first));
        const sign = yield* decodeSign(after, "double");
        return read({ name: "double" }, sign.next);
      }
      if (canonical === "char") {
        const varying = yield* attempt(varyingKeyword, cursor);
        const name = varying === undefined ? "char" : "varchar";
        const length = yield* decodeSingle(varying?.next ?? cursor, `${name} length (n)`);
        if (name === "varchar" && length.value === undefined) {
          return yield* rejectAt(length.next, "varchar length (n)");
        }
        return read(
          { name, ...(length.value === undefined ? {} : { length: length.value }) },
          length.next,
        );
      }
      const name = canonical;
      if (integerNames.has(name)) {
        yield* noParameters(cursor, displayWidthMessage(name));
        const sign = yield* decodeSign(cursor, name);
        return read({ name, ...(sign.value ? { unsigned: true as const } : {}) }, sign.next);
      }
      switch (name) {
        case "decimal": {
          const open = yield* attempt(openParen, cursor);
          if (open === undefined) {
            const sign = yield* decodeSign(cursor, name);
            return read({ name }, sign.next);
          }
          const precision = yield* expect(integer, open.next);
          const separator = yield* attempt(comma, precision.next);
          const scale =
            separator === undefined ? undefined : yield* expect(integer, separator.next);
          const close = yield* expect(closeParen, scale?.next ?? precision.next);
          const sign = yield* decodeSign(close.next, name);
          return read(
            {
              name,
              precision: precision.value,
              ...(scale === undefined ? {} : { scale: scale.value }),
            },
            sign.next,
          );
        }
        case "year":
          yield* noParameters(cursor, yearWidthMessage);
          return read({ name }, cursor);
        case "text":
        case "blob":
          yield* noParameters(cursor, sizedLobMessage(name));
          return read({ name }, cursor);
        case "time":
        case "datetime":
        case "timestamp":
        case "binary":
        case "varbinary":
        case "varchar": {
          const isLength = name.endsWith("binary") || name === "varchar";
          const value = yield* decodeSingle(cursor, `${name} ${isLength ? "length" : "fsp"} (n)`);
          if (value.value === undefined) {
            return required[name] === undefined
              ? read({ name }, value.next)
              : yield* rejectAt(cursor, `${name} length (n)`);
          }
          return read(
            isLength ? { length: value.value, name } : { fsp: value.value, name },
            value.next,
          );
        }
        case "enum":
        case "set": {
          const values = yield* decodeValues(cursor, name);
          return read({ name, values: values.value }, values.next);
        }
        default:
          yield* noParameters(cursor, `${name} without parameters`);
          return read({ name }, cursor);
      }
    });

  const decodeTypeName = (cursor: Cursor): Effect.Effect<Read<TypeName>, ParseError> =>
    Effect.gen(function* () {
      const start = yield* tokenStart(cursor);
      if (start.source[start.offset] === "`") {
        return yield* Effect.fail(
          parseError(start, "built-in type name (quoted type names are not supported)", true),
        );
      }
      const first = yield* word.decode(cursor);
      const base = yield* decodeBase(start, first.value, first.next);
      const charset = yield* decodeCharset(base.next, base.value.name);
      return read({ ...base.value, ...charset.value }, charset.next);
    });

  const encodeTypeName = (value: TypeName): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (typeof value !== "object" || value === null) {
        return yield* invalid("expected an object");
      }
      const { name } = value;
      if (!(supported as ReadonlySet<unknown>).has(name)) {
        return yield* invalid(`unknown name ${String(name)}`);
      }
      const allowed: readonly string[] = [...typeParameters(name), "charset", "collation", "name"];
      const extra = Object.keys(value).find((key) => !allowed.includes(key));
      if (extra !== undefined) {
        return yield* invalid(`${name} has no ${extra}`);
      }
      const requirement = required[name];
      if (requirement !== undefined && value[requirement] === undefined) {
        return yield* invalid(`${name} requires ${requirement}`);
      }
      let text = name.toUpperCase();
      if (value.precision !== undefined) {
        text += `(${yield* integer.encode(value.precision)}`;
        if (value.scale !== undefined) {
          text += `, ${yield* integer.encode(value.scale)}`;
        }
        text += ")";
      } else if (value.scale !== undefined) {
        return yield* invalid("scale without precision");
      }
      const single = value.length ?? value.fsp;
      if (single !== undefined) {
        text += `(${yield* integer.encode(single)})`;
      }
      if (value.values !== undefined) {
        if (!Array.isArray(value.values) || value.values.length === 0) {
          return yield* invalid("values must be a non-empty array");
        }
        const parts: string[] = [];
        for (const item of value.values) {
          parts.push(yield* stringValue.encode(item));
        }
        text += `(${parts.join(", ")})`;
      }
      if (value.unsigned !== undefined) {
        if (value.unsigned !== true) {
          return yield* invalid("unsigned must be true or absent");
        }
        text += " UNSIGNED";
      }
      for (const [key, clause] of [
        ["charset", "CHARACTER SET"],
        ["collation", "COLLATE"],
      ] as const) {
        const item = value[key];
        if (item !== undefined) {
          if (typeof item !== "string" || !charsetWord.test(item)) {
            return yield* invalid(`${key} must be a plain word`);
          }
          text += ` ${clause} ${item}`;
        }
      }
      return text;
    });

  return Object.freeze(
    located("TypeName", make<TypeName>({ decode: decodeTypeName, encode: encodeTypeName })),
  );
};
