import { Effect } from "effect";

import { located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import { defaultSyntax } from "../syntax.ts";
import type { MysqlSyntax } from "../syntax.ts";
import { attempt, encodeError, expect } from "./members.ts";

/** The cast types of ADR 0009 Decision 4 (`cast-functions.html`), distinct from column types. */
export const castTypeNames = Object.freeze([
  "binary",
  "char",
  "date",
  "datetime",
  "decimal",
  "double",
  "float",
  "json",
  "real",
  "signed",
  "time",
  "unsigned",
  "year",
] as const);

export type CastTypeName = (typeof castTypeNames)[number];

/**
 * A cast type with its canonical lower-case name and only the declared parameter. `SIGNED
 * INTEGER` and `UNSIGNED INTEGER` decode as `signed` and `unsigned`.
 */
export interface CastType {
  /** `DATETIME(fsp)`, `TIME(fsp)`. */
  readonly fsp?: number;
  /** `BINARY(n)`, `CHAR(n)`. */
  readonly length?: number;
  readonly name: CastTypeName;
  /** `DECIMAL(p[, s])`, `FLOAT(p)`. */
  readonly precision?: number;
  /** `DECIMAL(p, s)`. */
  readonly scale?: number;
}

/** What follows a cast type's name. */
export type CastParameters = "fsp" | "integer" | "length" | "none" | "precision" | "precisionScale";

/** The cast-type member record: the parameters of each name. A name that is not a key is refused. */
export type MysqlCastTypes = { readonly [Name in CastTypeName]?: CastParameters };

/** A frozen copy of `castTypes`, so later changes to it have no effect. */
export const copyCastTypes = (castTypes: MysqlCastTypes): MysqlCastTypes =>
  Object.freeze({ ...castTypes });

/** MySQL 8.4's cast types. `integer` is the optional `INTEGER` (or `INT`) word of `SIGNED`. */
export const mysqlCastTypes = (): Record<CastTypeName, CastParameters> => ({
  binary: "length",
  char: "length",
  date: "none",
  datetime: "fsp",
  decimal: "precisionScale",
  double: "none",
  float: "precision",
  json: "none",
  real: "none",
  signed: "integer",
  time: "fsp",
  unsigned: "integer",
  year: "none",
});

const parameterKeys: Readonly<Record<CastParameters, readonly string[]>> = {
  fsp: ["fsp"],
  integer: [],
  length: ["length"],
  none: [],
  precision: ["precision"],
  precisionScale: ["precision", "scale"],
};

/** `( n )`, `( p [, s] )` when `pair`, or nothing. */
const decodeParameters = (
  { closeParen, comma, integer, openParen }: MysqlSyntax,
  cursor: Cursor,
  pair: boolean,
): Effect.Effect<Read<readonly number[]>, ParseError> =>
  Effect.gen(function* () {
    const open = yield* attempt(openParen, cursor);
    if (open === undefined) {
      return read([], cursor);
    }
    const first = yield* expect(integer, open.next);
    const separator = pair ? yield* attempt(comma, first.next) : undefined;
    const second = separator && (yield* expect(integer, separator.next));
    const close = yield* expect(closeParen, (second ?? first).next);
    return read(second === undefined ? [first.value] : [first.value, second.value], close.next);
  });

/**
 * Builds the cast-type codec over a cast-type record: one of its names, then the parameters the
 * record gives it, read with the tokens of `syntax` (MySQL's by default). Formatting writes the
 * name in upper case and drops `INTEGER`.
 */
export const castTypeRule = (
  castTypes: MysqlCastTypes,
  syntax: MysqlSyntax = defaultSyntax,
): Codec<CastType> => {
  const { integer, keyword, tokenStart } = syntax;
  const integerWords = [keyword("INTEGER"), keyword("INT")];
  const entries = (
    Object.entries(castTypes) as [CastTypeName, CastParameters | undefined][]
  ).filter((entry): entry is [CastTypeName, CastParameters] => entry[1] !== undefined);
  const names = entries.map(([name]) => name);
  const words = entries.map(
    ([name, parameters]) => [keyword(name.toUpperCase()), name, parameters] as const,
  );
  const expected = `cast type (${names.map((name) => name.toUpperCase()).join(", ")})`;
  return located(
    "CastType",
    make<CastType>({
      decode: (cursor) =>
        Effect.gen(function* () {
          for (const [word, name, parameters] of words) {
            const found = yield* attempt(word, cursor);
            if (found === undefined) {
              continue;
            }
            if (parameters === "integer") {
              for (const integerWord of integerWords) {
                const suffix = yield* attempt(integerWord, found.next);
                if (suffix !== undefined) {
                  return read({ name }, suffix.next);
                }
              }
              return read({ name }, found.next);
            }
            if (parameters === "none") {
              return read({ name }, found.next);
            }
            const values = yield* decodeParameters(
              syntax,
              found.next,
              parameters === "precisionScale",
            );
            const [first, second] = values.value;
            const keys = parameterKeys[parameters];
            return read(
              {
                name,
                ...(first === undefined ? {} : { [keys[0]!]: first }),
                ...(second === undefined ? {} : { scale: second }),
              },
              values.next,
            );
          }
          return yield* Effect.fail(parseError(yield* tokenStart(cursor), expected));
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const name = value?.name;
          const parameters =
            typeof name === "string" && Object.hasOwn(castTypes, name)
              ? castTypes[name]
              : undefined;
          if (parameters === undefined) {
            return yield* encodeError(`Unknown cast type: ${String(name)}`);
          }
          const allowed = ["name", ...parameterKeys[parameters]];
          const extra = Object.keys(value).find((key) => !allowed.includes(key));
          if (extra !== undefined) {
            return yield* encodeError(`Cast type ${name} has no ${extra}`);
          }
          const single = value.length ?? value.fsp ?? value.precision;
          if (single === undefined) {
            return value.scale === undefined
              ? name.toUpperCase()
              : yield* encodeError("A cast type scale needs a precision");
          }
          const scale = value.scale === undefined ? "" : `, ${yield* integer.encode(value.scale)}`;
          return `${name.toUpperCase()}(${yield* integer.encode(single)}${scale})`;
        }),
    }),
  );
};
