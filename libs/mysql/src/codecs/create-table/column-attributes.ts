import { Effect } from "effect";

import { located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import type { MysqlNames } from "../lexical.ts";
import type { MysqlSyntax } from "../syntax.ts";
import type { TypeName } from "../type-name.ts";
import {
  anyOf,
  finish,
  member,
  memberUnion,
  need,
  outOfScope,
  reader,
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
  /** The assembly's tokens and token-built clauses. */
  readonly syntax: MysqlSyntax;
}

/** The MySQL column attribute forms, each under the `_tag` it reads and writes. */
export interface MysqlColumnAttributeMembers {
  readonly AutoIncrement: Codec<AutoIncrementAttribute>;
  /** `CHECK (expr)`: a check without `constraint`. */
  readonly Check: Codec<CheckAttribute>;
  /** `CONSTRAINT [symbol] CHECK (expr)`; it writes every check with a `constraint`. */
  readonly ConstraintCheck: Codec<CheckAttribute>;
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
  "inline REFERENCES is not supported (servers ignore or apply it differently): use a FOREIGN KEY table constraint";

/** `[NOT] ENFORCED`, after any CHECK. */
export const rejectedEnforcement = ({ keyword, phrase }: MysqlSyntax): readonly RejectedForm[] => [
  outOfScope(keyword("ENFORCED"), "ENFORCED"),
  outOfScope(phrase("NOT ENFORCED"), "NOT ENFORCED"),
];

const ignored = <A>(codec: Codec<A>): Codec<void> =>
  make<void>({
    decode: (cursor) => Effect.map(codec.decode(cursor), (found) => read(undefined, found.next)),
    encode: () => Effect.succeed(""),
  });

/** The tokens and rejected forms of the column attributes, built once per syntax record. */
const attributeTokens = (syntax: MysqlSyntax) => {
  const { keyword, operator, phrase, stringValue } = syntax;
  const enforcement = rejectedEnforcement(syntax);
  return {
    enforcement,
    minus: operator("-"),
    plus: operator("+"),
    /** Column attributes outside the subset, rejected wherever an attribute can stand. */
    rejectedAttributes: [
      [keyword("REFERENCES"), inlineReferencesMessage],
      ...enforcement,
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
    ] satisfies readonly RejectedForm[] as readonly RejectedForm[],
    /** Typed literals after DEFAULT: MySQL accepts them, the subset writes the string. */
    rejectedDefaults: ["DATE", "TIME", "TIMESTAMP"].map((type) =>
      outOfScope(
        sequence(type, [keyword(type), ignored(stringValue)]),
        `a typed literal default (${type} '…')`,
      ),
    ),
    words: {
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
    },
  };
};

type AttributeTokens = ReturnType<typeof attributeTokens>;

const numberText = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** `( expression )`. */
export const decodeParenthesized = (
  { closeParen, openParen }: MysqlSyntax,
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
const decodeLiteral = (
  { numberValue, rejectAt, stringValue }: MysqlSyntax,
  { minus, plus, words }: AttributeTokens,
  state: Reader,
): Effect.Effect<DefaultLiteral | undefined, ParseError> =>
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

const encodeLiteral = (stringValue: Codec<string>, literal: DefaultLiteral) => {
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
  names,
  syntax,
}: ElementLexical): MysqlColumnAttributeMembers => {
  const { closeParen, now, openParen, rejectAt, rejectForms, stringValue } = syntax;
  const tokens = attributeTokens(syntax);
  const { enforcement, rejectedDefaults, words } = tokens;
  const check = member(
    "CHECK",
    words.check,
    (state) =>
      Effect.gen(function* () {
        const value = yield* decodeParenthesized(syntax, expression, state);
        yield* rejectForms(state, enforcement);
        return { _tag: "Check" as const, expression: value };
      }),
    (value: CheckAttribute) =>
      Effect.map(expression.encode(value.expression), (text) => `CHECK (${text})`),
  );
  return {
    AutoIncrement: fixed(
      "AUTO_INCREMENT",
      words.autoIncrement,
      { _tag: "AutoIncrement" as const },
      "AUTO_INCREMENT",
    ),
    Check: check,
    ConstraintCheck: member(
      "CONSTRAINT",
      words.constraint,
      (state) =>
        Effect.gen(function* () {
          const symbol = (yield* take(state, names.identifier))?.value;
          const value = yield* need(state, check);
          return symbol === undefined ? value : { ...value, constraint: symbol };
        }),
      (value: CheckAttribute) =>
        Effect.gen(function* () {
          const body = yield* check.encode(value);
          return value.constraint === undefined
            ? `CONSTRAINT ${body}`
            : `CONSTRAINT ${yield* names.identifier.encode(value.constraint)} ${body}`;
        }),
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
          const literal = yield* decodeLiteral(syntax, tokens, state);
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
            return `DEFAULT ${yield* encodeLiteral(stringValue, value.literal)}`;
          }
          return yield* encodeError("A default needs a literal, now or an expression");
        }),
    ),
    Generated: member(
      "GENERATED ALWAYS AS (expression)",
      words.generated,
      (state) =>
        Effect.gen(function* () {
          const value = yield* decodeParenthesized(syntax, expression, state);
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
      (value: OnUpdateAttribute) =>
        Effect.map(now.encode(value.now), (text) => `ON UPDATE ${text}`),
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
  };
};

/**
 * Builds the column attribute codec over a member record: the members, tried in record order
 * from the attribute's first token. A check with a `constraint` is written by `ConstraintCheck`,
 * any other value by the member under its `_tag`. The forms outside the subset are committed
 * errors where an attribute could start.
 */
export const columnAttributeRule = (
  members: MysqlColumnAttributeMembers,
  syntax: MysqlSyntax,
): Codec<ColumnAttribute> => {
  const { rejectForms, tokenStart } = syntax;
  const { rejectedAttributes } = attributeTokens(syntax);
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
          // Trivia has no source nodes: members start, and refuse, at the attribute's token.
          state.cursor = yield* tokenStart(state.cursor);
          const found = yield* take(state, union);
          return found === undefined
            ? yield* Effect.fail(parseError(cursor, "column attribute"))
            : finish(state, found.value);
        }),
      encode: (value) =>
        value?._tag === "Check" && value.constraint !== undefined
          ? members.ConstraintCheck.encode(value)
          : union.encode(value),
    }),
  );
};

/**
 * A column-definition combination rule: given the attributes read so far and the next one, the
 * expected-text of a committed error at the next attribute, or `undefined` to accept it. Encoding
 * applies the same rules and fails with `Expected <text>`.
 */
export type MysqlColumnCombination = (
  preceding: readonly ColumnAttribute[],
  next: ColumnAttribute,
) => string | undefined;

/** The combination rules of a column definition, all applied to every attribute. */
export type MysqlColumnCombinations = readonly MysqlColumnCombination[];

const generatedPosition = "GENERATED ALWAYS AS directly after the type";

/**
 * MySQL's combination rules: a generated column's `AS (…)` must follow the type, as MySQL's
 * grammar requires.
 */
export const mysqlColumnCombinations = (): MysqlColumnCombinations => [
  (preceding, next) =>
    next._tag === "Generated" && preceding.length > 0 ? generatedPosition : undefined,
];

/** The codecs and rules a column definition is built from. */
export interface ColumnDefinitionRules {
  readonly columnAttribute: Codec<ColumnAttribute>;
  readonly combinations: MysqlColumnCombinations;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
  readonly typeName: Codec<TypeName>;
}

const refusal = (
  combinations: MysqlColumnCombinations,
  preceding: readonly ColumnAttribute[],
  next: ColumnAttribute,
): string | undefined => {
  for (const combination of combinations) {
    const message = combination(preceding, next);
    if (message !== undefined) {
      return message;
    }
  }
  return undefined;
};

/**
 * `name type [attribute …]`. Each attribute is checked against the combination rules: a
 * refusal is a committed error at the attribute.
 */
export const columnDefinitionRule = ({
  columnAttribute,
  combinations,
  names,
  syntax: { rejectAt },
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
            const message = refusal(combinations, attributes, attribute.value);
            if (message !== undefined) {
              return yield* rejectAt(at, message);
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
          const attributes = value.attributes as readonly ColumnAttribute[];
          for (const [index, attribute] of attributes.entries()) {
            const message =
              typeof attribute === "object" && attribute !== null
                ? refusal(combinations, attributes.slice(0, index), attribute)
                : undefined;
            if (message !== undefined) {
              return yield* encodeError(`Expected ${message}`);
            }
            parts.push(yield* columnAttribute.encode(attribute));
          }
          return parts.join(" ");
        }),
    }),
  );
