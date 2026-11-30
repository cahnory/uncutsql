import { Effect } from "effect";

import { located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeError, rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword, numberValue, operator, stringValue } from "../lexical.ts";
import type { MysqlNames } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import {
  anyOf,
  closeParen,
  finish,
  member,
  memberUnion,
  need,
  now,
  openParen,
  outOfScope,
  phrase,
  reader,
  rejectForms,
  sequence,
  take,
} from "./clauses.ts";
import type { Reader, RejectedForm } from "./clauses.ts";
import type {
  AutoIncrementAttribute,
  CheckAttribute,
  ColumnAttribute,
  ColumnDefinition,
  DefaultAttribute,
  DefaultLiteral,
  GeneratedAttribute,
  NotNullAttribute,
  NullAttribute,
  OnUpdateAttribute,
  PrimaryKeyAttribute,
  UniqueAttribute,
} from "./types.ts";

/** The codecs the element records read. */
export interface ElementLexical {
  readonly expression: Codec<Expression>;
  readonly names: MysqlNames;
}

/** The MySQL column attribute forms, each under the `_tag` it reads and writes. */
export interface MysqlColumnAttributeMembers {
  readonly AutoIncrement: Codec<AutoIncrementAttribute>;
  readonly Check: Codec<CheckAttribute>;
  readonly Default: Codec<DefaultAttribute>;
  readonly Generated: Codec<GeneratedAttribute>;
  readonly NotNull: Codec<NotNullAttribute>;
  readonly Null: Codec<NullAttribute>;
  readonly OnUpdate: Codec<OnUpdateAttribute>;
  readonly PrimaryKey: Codec<PrimaryKeyAttribute>;
  readonly Unique: Codec<UniqueAttribute>;
}

/** The committed error of an inline `REFERENCES`, which MySQL 8.4 parses and ignores. */
export const inlineReferencesMessage =
  "MySQL 8.4 parses and ignores inline REFERENCES; use a FOREIGN KEY table constraint";

/** `[NOT] ENFORCED`, after any CHECK. */
export const rejectedEnforcement: readonly RejectedForm[] = [
  outOfScope(keyword("ENFORCED"), "ENFORCED"),
  outOfScope(phrase("NOT ENFORCED"), "NOT ENFORCED"),
];

/** Column attributes outside the subset, rejected wherever an attribute can stand. */
const rejectedAttributes: readonly RejectedForm[] = [
  [keyword("REFERENCES"), inlineReferencesMessage],
  ...rejectedEnforcement,
  outOfScope(keyword("VISIBLE"), "VISIBLE"),
  outOfScope(keyword("INVISIBLE"), "INVISIBLE"),
  outOfScope(keyword("COMMENT"), "COMMENT"),
  outOfScope(keyword("COLUMN_FORMAT"), "COLUMN_FORMAT"),
  outOfScope(keyword("STORAGE"), "STORAGE"),
  outOfScope(keyword("SRID"), "SRID"),
  outOfScope(keyword("ENGINE_ATTRIBUTE"), "ENGINE_ATTRIBUTE"),
  outOfScope(keyword("SECONDARY_ENGINE_ATTRIBUTE"), "SECONDARY_ENGINE_ATTRIBUTE"),
  outOfScope(phrase("SERIAL DEFAULT VALUE"), "SERIAL DEFAULT VALUE"),
  outOfScope(keyword("COLLATE"), "COLLATE after a column attribute (write it after the type)"),
];

const ignored = <A>(codec: Codec<A>): Codec<void> =>
  make<void>({
    decode: (cursor) => Effect.map(codec.decode(cursor), (found) => read(undefined, found.next)),
    encode: () => Effect.succeed(""),
  });

/** Typed literals after DEFAULT: MySQL accepts them, the subset writes the string. */
const rejectedDefaults: readonly RejectedForm[] = ["DATE", "TIME", "TIMESTAMP"].map((type) =>
  outOfScope(
    sequence(type, [keyword(type), ignored(stringValue)]),
    `a typed literal default (${type} '…')`,
  ),
);

const words = {
  autoIncrement: keyword("AUTO_INCREMENT"),
  check: keyword("CHECK"),
  constraint: keyword("CONSTRAINT"),
  default: keyword("DEFAULT"),
  false: keyword("FALSE"),
  generated: anyOf(phrase("GENERATED ALWAYS AS"), keyword("AS")),
  notNull: phrase("NOT NULL"),
  null: keyword("NULL"),
  onUpdate: phrase("ON UPDATE"),
  primaryKey: anyOf(phrase("PRIMARY KEY"), keyword("KEY")),
  stored: keyword("STORED"),
  true: keyword("TRUE"),
  unique: keyword("UNIQUE"),
  uniqueKey: keyword("KEY"),
  virtual: keyword("VIRTUAL"),
};

const minus = operator("-");
const plus = operator("+");
const numberText = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** `( expression )`. */
export const decodeParenthesized = (
  expression: Codec<Expression>,
  state: Reader,
): Effect.Effect<Expression, ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const value = yield* need(state, expression);
    yield* need(state, closeParen);
    return value;
  });

/** A literal default: a signed number, a string, `TRUE`, `FALSE` or `NULL`. */
const decodeLiteral = (state: Reader): Effect.Effect<DefaultLiteral | undefined, ParseError> =>
  Effect.gen(function* () {
    const negative = (yield* take(state, minus)) !== undefined;
    const signed = negative || (yield* take(state, plus)) !== undefined;
    const number = yield* take(state, numberValue);
    if (number !== undefined) {
      return { _tag: "NumericLiteral", value: negative ? `-${number.value}` : number.value };
    }
    if (signed) {
      return yield* rejectAt(state.cursor, "a number after the sign");
    }
    const text = yield* take(state, stringValue);
    if (text !== undefined) {
      return { _tag: "StringLiteral", value: text.value };
    }
    if ((yield* take(state, words.true)) !== undefined) {
      return { _tag: "BooleanLiteral", value: true };
    }
    if ((yield* take(state, words.false)) !== undefined) {
      return { _tag: "BooleanLiteral", value: false };
    }
    if ((yield* take(state, words.null)) !== undefined) {
      return { _tag: "NullLiteral" };
    }
    return undefined;
  });

const encodeLiteral = (literal: DefaultLiteral) => {
  switch (literal?._tag) {
    case "NumericLiteral":
      return typeof literal.value === "string" && numberText.test(literal.value)
        ? Effect.succeed(literal.value)
        : encodeError(`Invalid default number: ${String(literal.value)}`);
    case "StringLiteral":
      return stringValue.encode(literal.value);
    case "BooleanLiteral":
      return Effect.succeed(literal.value === true ? "TRUE" : "FALSE");
    case "NullLiteral":
      return Effect.succeed("NULL");
    default:
      return encodeError("Invalid default literal");
  }
};

const fixed = <A>(expected: string, leading: Codec<void>, value: A, text: string): Codec<A> =>
  member(
    expected,
    leading,
    () => Effect.succeed(value),
    () => Effect.succeed(text),
  );

/**
 * Builds the MySQL column attribute forms. CHECK, `DEFAULT (expr)` and generated columns read
 * the full expression. Forms are tried in record order.
 */
export const mysqlColumnAttributeMembers = ({
  expression,
}: ElementLexical): MysqlColumnAttributeMembers => ({
  AutoIncrement: fixed(
    "AUTO_INCREMENT",
    words.autoIncrement,
    { _tag: "AutoIncrement" as const },
    "AUTO_INCREMENT",
  ),
  Check: member(
    "CHECK",
    words.check,
    (state) =>
      Effect.gen(function* () {
        const value = yield* decodeParenthesized(expression, state);
        yield* rejectForms(state, rejectedEnforcement);
        return { _tag: "Check" as const, expression: value };
      }),
    (value: CheckAttribute) =>
      Effect.map(expression.encode(value.expression), (text) => `CHECK (${text})`),
  ),
  Default: member(
    "DEFAULT",
    words.default,
    (state) =>
      Effect.gen(function* () {
        if ((yield* take(state, openParen)) !== undefined) {
          const value = yield* need(state, expression);
          yield* need(state, closeParen);
          return { _tag: "Default" as const, expression: value };
        }
        const fsp = yield* take(state, now);
        if (fsp !== undefined) {
          return { _tag: "Default" as const, now: fsp.value };
        }
        yield* rejectForms(state, rejectedDefaults);
        const literal = yield* decodeLiteral(state);
        if (literal === undefined) {
          return yield* rejectAt(state.cursor, "a literal, CURRENT_TIMESTAMP or (expression)");
        }
        return { _tag: "Default" as const, literal };
      }),
    (value: DefaultAttribute) =>
      Effect.gen(function* () {
        if ("expression" in value) {
          return `DEFAULT (${yield* expression.encode(value.expression)})`;
        }
        if ("now" in value) {
          return `DEFAULT ${yield* now.encode(value.now)}`;
        }
        if ("literal" in value) {
          return `DEFAULT ${yield* encodeLiteral(value.literal)}`;
        }
        return yield* encodeError("A default needs a literal, now or an expression");
      }),
  ),
  Generated: member(
    "GENERATED ALWAYS AS (expression)",
    words.generated,
    (state) =>
      Effect.gen(function* () {
        const value = yield* decodeParenthesized(expression, state);
        const storage =
          (yield* take(state, words.stored)) !== undefined
            ? ("STORED" as const)
            : (yield* take(state, words.virtual), "VIRTUAL" as const);
        return { _tag: "Generated" as const, expression: value, storage };
      }),
    (value: GeneratedAttribute) =>
      Effect.gen(function* () {
        if (value.storage !== "STORED" && value.storage !== "VIRTUAL") {
          return yield* encodeError(`Unknown generated column storage ${String(value.storage)}`);
        }
        return `GENERATED ALWAYS AS (${yield* expression.encode(value.expression)}) ${value.storage}`;
      }),
  ),
  NotNull: fixed("NOT NULL", words.notNull, { _tag: "NotNull" as const }, "NOT NULL"),
  Null: fixed("NULL", words.null, { _tag: "Null" as const }, "NULL"),
  OnUpdate: member(
    "ON UPDATE",
    words.onUpdate,
    (state) => Effect.map(need(state, now), (fsp) => ({ _tag: "OnUpdate" as const, now: fsp })),
    (value: OnUpdateAttribute) => Effect.map(now.encode(value.now), (text) => `ON UPDATE ${text}`),
  ),
  PrimaryKey: fixed(
    "PRIMARY KEY",
    words.primaryKey,
    { _tag: "PrimaryKey" as const },
    "PRIMARY KEY",
  ),
  Unique: member(
    "UNIQUE",
    words.unique,
    (state) => Effect.as(take(state, words.uniqueKey), { _tag: "Unique" as const }),
    () => Effect.succeed("UNIQUE"),
  ),
});

/**
 * Builds the column attribute codec over a member record: `CONSTRAINT [symbol]` before CHECK,
 * or one of the members, tried in record order and written by `_tag`. The forms outside the
 * subset are committed errors where an attribute could start.
 */
export const columnAttributeRule = (
  members: MysqlColumnAttributeMembers,
  names: MysqlNames,
): Codec<ColumnAttribute> => {
  const union = memberUnion<ColumnAttribute>(
    members as unknown as Readonly<Record<string, Codec<never>>>,
    "column attribute",
  );
  return located(
    "ColumnAttribute",
    make<ColumnAttribute>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, rejectedAttributes);
          if ((yield* take(state, words.constraint)) === undefined) {
            const found = yield* take(state, union);
            return found === undefined
              ? yield* Effect.fail(parseError(cursor, "column attribute"))
              : finish(state, found.value);
          }
          const symbol = (yield* take(state, names.identifier))?.value;
          const check = yield* need(state, members.Check);
          return finish(state, symbol === undefined ? check : { ...check, constraint: symbol });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const body = yield* union.encode(value);
          return value._tag === "Check" && value.constraint !== undefined
            ? `CONSTRAINT ${yield* names.identifier.encode(value.constraint)} ${body}`
            : body;
        }),
    }),
  );
};

/** The codecs a column definition is built from. */
export interface ColumnDefinitionRules {
  readonly columnAttribute: Codec<ColumnAttribute>;
  readonly names: MysqlNames;
  readonly typeName: Codec<TypeName>;
}

const generatedPosition = "GENERATED ALWAYS AS directly after the type";

/**
 * `name type [attribute …]`. A generated column's `AS (…)` must follow the type, as MySQL's
 * grammar requires; elsewhere it is a committed error.
 */
export const columnDefinitionRule = ({
  columnAttribute,
  names,
  typeName,
}: ColumnDefinitionRules): Codec<ColumnDefinition> =>
  located(
    "ColumnDefinition",
    make<ColumnDefinition>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const name = (yield* take(state, names.identifier))?.value;
          if (name === undefined) {
            return yield* Effect.fail(parseError(cursor, "column definition"));
          }
          const type = yield* need(state, typeName);
          const attributes: ColumnAttribute[] = [];
          while (true) {
            const at = state.cursor;
            const attribute = yield* take(state, columnAttribute);
            if (attribute === undefined) {
              break;
            }
            if (attribute.value._tag === "Generated" && attributes.length > 0) {
              return yield* rejectAt(at, generatedPosition);
            }
            attributes.push(attribute.value);
          }
          return finish(state, { _tag: "ColumnDefinition" as const, attributes, name, type });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.attributes)) {
            return yield* encodeError("A column definition needs an attribute list");
          }
          const parts = [
            yield* names.identifier.encode(value.name),
            yield* typeName.encode(value.type),
          ];
          for (const [index, attribute] of value.attributes.entries()) {
            if (attribute?._tag === "Generated" && index > 0) {
              return yield* encodeError(`Expected ${generatedPosition}`);
            }
            parts.push(yield* columnAttribute.encode(attribute));
          }
          return parts.join(" ");
        }),
    }),
  );
