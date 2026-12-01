import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { DuckdbNames } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import {
  anyOf,
  ddlMessages,
  finish,
  member,
  memberUnion,
  need,
  peek,
  phrase,
  reader,
  take,
} from "./clauses.ts";
import type { DdlSyntax, Reader, RejectedForm } from "./clauses.ts";
import type {
  CheckAttribute,
  ColumnAttribute,
  ColumnDefinition,
  DefaultAttribute,
  GeneratedAttribute,
  NotNullAttribute,
  NullAttribute,
  PrimaryKeyAttribute,
  ReferencesAttribute,
  UniqueAttribute,
} from "./types.ts";

/** The codecs the column attributes and table constraints read. */
export interface ElementLexical {
  /** The grammar's expression knot. */
  readonly expression: Codec<Expression>;
  readonly names: DuckdbNames;
  /** The assembly's clause syntax. */
  readonly syntax: DdlSyntax;
}

/** The DuckDB column attribute forms, each under the `_tag` it reads and writes. */
export interface DuckdbColumnAttributeMembers {
  readonly Check: Codec<CheckAttribute>;
  readonly Default: Codec<DefaultAttribute>;
  readonly Generated: Codec<GeneratedAttribute>;
  readonly NotNull: Codec<NotNullAttribute>;
  readonly Null: Codec<NullAttribute>;
  readonly PrimaryKey: Codec<PrimaryKeyAttribute>;
  readonly References: Codec<ReferencesAttribute>;
  readonly Unique: Codec<UniqueAttribute>;
}

/** `DEFERRABLE`, `NOT DEFERRABLE`, `INITIALLY …` and `DEFERRED`, after a key. */
export const rejectedDeferrable = (): readonly RejectedForm[] =>
  [keyword("DEFERRABLE"), phrase("NOT DEFERRABLE"), keyword("INITIALLY"), keyword("DEFERRED")].map(
    (codec) => [codec, ddlMessages.deferrable] as const,
  );

/** `ON DELETE` and `ON UPDATE`, after a foreign key. */
export const rejectedReferentialActions = (): readonly RejectedForm[] =>
  [phrase("ON DELETE"), phrase("ON UPDATE")].map(
    (codec) => [codec, ddlMessages.referentialAction] as const,
  );

/** `CONSTRAINT name`, before a column attribute or a table constraint. */
export const rejectedConstraintName = (): RejectedForm => [
  keyword("CONSTRAINT"),
  ddlMessages.constraintName,
];

/**
 * Expressions written bare after `DEFAULT`. DuckDB reads `DEFAULT` with a restricted expression
 * (it refuses `DEFAULT NOT TRUE` and `DEFAULT NULL IS NULL`), so every other node is written in
 * parentheses, which DuckDB does not keep.
 */
const bareDefaults: ReadonlySet<string> = new Set([
  "BinaryExpression",
  "BooleanLiteral",
  "CaseExpression",
  "CastExpression",
  "FunctionCall",
  "KeywordFunction",
  "ListConstructor",
  "MapConstructor",
  "NullLiteral",
  "NumericLiteral",
  "StringLiteral",
  "StructConstructor",
  "TypedLiteral",
  "UnaryExpression",
]);

/** `( expression )`. */
export const decodeParenthesized = (
  { closeParen, openParen }: DdlSyntax,
  expression: Codec<Expression>,
  state: Reader,
): Effect.Effect<Expression, ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const value = yield* need(state, expression);
    yield* need(state, closeParen);
    return value;
  });

/** `( expression )` written. */
export const encodeParenthesized = (
  expression: Codec<Expression>,
  value: Expression,
): Effect.Effect<string, EncodeError> =>
  Effect.map(expression.encode(value), (text) => `(${text})`);

const fixed = <A>(expected: string, leading: Codec<void>, value: A, text: string): Codec<A> =>
  member(
    expected,
    leading,
    () => Effect.succeed(value),
    () => Effect.succeed(text),
  );

/**
 * Builds the DuckDB column attribute forms. CHECK, DEFAULT and generated columns read the whole
 * expression. Forms are tried in record order.
 */
export const duckdbColumnAttributeMembers = ({
  expression,
  names,
  syntax,
}: ElementLexical): DuckdbColumnAttributeMembers => {
  const { closeParen, decodeQualifiedName, encodeQualifiedName, openParen, rejectAt } = syntax;
  const words = {
    check: keyword("CHECK"),
    default: keyword("DEFAULT"),
    generated: anyOf(phrase("GENERATED ALWAYS AS"), keyword("AS")),
    notNull: phrase("NOT NULL"),
    null: keyword("NULL"),
    primaryKey: phrase("PRIMARY KEY"),
    references: keyword("REFERENCES"),
    stored: keyword("STORED"),
    unique: keyword("UNIQUE"),
    virtual: keyword("VIRTUAL"),
  };
  return {
    Check: member(
      "CHECK",
      words.check,
      (state) =>
        Effect.map(decodeParenthesized(syntax, expression, state), (value) => ({
          _tag: "Check" as const,
          expression: value,
        })),
      (value: CheckAttribute) =>
        Effect.map(encodeParenthesized(expression, value.expression), (text) => `CHECK ${text}`),
    ),
    Default: member(
      "DEFAULT",
      words.default,
      (state) =>
        Effect.map(need(state, expression), (value) => ({
          _tag: "Default" as const,
          expression: value,
        })),
      (value: DefaultAttribute) =>
        Effect.gen(function* () {
          const tag: unknown = (value.expression as { readonly _tag?: unknown } | null)?._tag;
          const text = yield* expression.encode(value.expression);
          return typeof tag === "string" && bareDefaults.has(tag)
            ? `DEFAULT ${text}`
            : `DEFAULT (${text})`;
        }),
    ),
    Generated: member(
      "GENERATED ALWAYS AS (expression)",
      words.generated,
      (state) =>
        Effect.gen(function* () {
          const value = yield* decodeParenthesized(syntax, expression, state);
          if (yield* peek(state, words.stored)) {
            return yield* rejectAt(state.cursor, ddlMessages.storedGenerated);
          }
          yield* take(state, words.virtual);
          return { _tag: "Generated" as const, expression: value, storage: "VIRTUAL" as const };
        }),
      (value: GeneratedAttribute) =>
        value.storage === "VIRTUAL"
          ? Effect.map(
              encodeParenthesized(expression, value.expression),
              (text) => `GENERATED ALWAYS AS ${text} VIRTUAL`,
            )
          : encodeError(`Unknown generated column storage ${String(value.storage)}`),
    ),
    NotNull: fixed("NOT NULL", words.notNull, { _tag: "NotNull" as const }, "NOT NULL"),
    Null: fixed("NULL", words.null, { _tag: "Null" as const }, "NULL"),
    PrimaryKey: fixed(
      "PRIMARY KEY",
      words.primaryKey,
      { _tag: "PrimaryKey" as const },
      "PRIMARY KEY",
    ),
    References: member(
      "REFERENCES",
      words.references,
      (state) =>
        Effect.gen(function* () {
          const { name, schema } = yield* decodeQualifiedName(names, state);
          let column: string | undefined;
          if ((yield* take(state, openParen)) !== undefined) {
            column = yield* need(state, names.columnId);
            yield* need(state, closeParen);
          }
          return {
            _tag: "References" as const,
            ...(column === undefined ? {} : { column }),
            ...(schema === undefined ? {} : { schema }),
            table: name,
          };
        }),
      (value: ReferencesAttribute) =>
        Effect.gen(function* () {
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          return value.column === undefined
            ? `REFERENCES ${target}`
            : `REFERENCES ${target} (${yield* names.columnId.encode(value.column)})`;
        }),
    ),
    Unique: fixed("UNIQUE", words.unique, { _tag: "Unique" as const }, "UNIQUE"),
  };
};

/**
 * Builds the column attribute codec over a member record: the members, tried in record order
 * from the attribute's first token, each value written by the member under its `_tag`. The forms
 * outside the subset are committed errors where an attribute could start.
 */
export const columnAttributeRule = (
  members: DuckdbColumnAttributeMembers,
  syntax: DdlSyntax,
): Codec<ColumnAttribute> => {
  const { rejectForms, tokenStart } = syntax;
  const rejectedAttributes: readonly RejectedForm[] = [
    rejectedConstraintName(),
    [keyword("COLLATE"), ddlMessages.collate],
    [phrase("USING COMPRESSION"), ddlMessages.compression],
    ...rejectedReferentialActions(),
    ...rejectedDeferrable(),
  ];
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
      encode: (value) => union.encode(value),
    }),
  );
};

/**
 * Why `next` cannot follow `preceding` in one column definition, or `undefined`. DuckDB refuses
 * constraints and defaults on generated columns, a second DEFAULT and a second PRIMARY KEY.
 */
export const columnCombinationProblem = (
  preceding: readonly ColumnAttribute[],
  next: ColumnAttribute,
): string | undefined => {
  if (
    (next._tag === "Generated" && preceding.length > 0) ||
    preceding.some((attribute) => attribute._tag === "Generated")
  ) {
    return ddlMessages.generatedAlone;
  }
  if (next._tag === "Default" && preceding.some((attribute) => attribute._tag === "Default")) {
    return ddlMessages.oneDefault;
  }
  if (
    next._tag === "PrimaryKey" &&
    preceding.some((attribute) => attribute._tag === "PrimaryKey")
  ) {
    return ddlMessages.onePrimaryKey;
  }
  return undefined;
};

/** The codecs a column definition is built from. */
export interface ColumnDefinitionRules {
  readonly columnAttribute: Codec<ColumnAttribute>;
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
  readonly typeName: Codec<TypeName>;
}

/**
 * `name type [attribute …]`. A generated column without a type is a committed error, and each
 * attribute is checked by `columnCombinationProblem`: a refusal is a committed error at the
 * attribute, and the same refusal fails encoding.
 */
export const columnDefinitionRule = ({
  columnAttribute,
  names,
  syntax: { rejectAt },
  typeName,
}: ColumnDefinitionRules): Codec<ColumnDefinition> => {
  const untyped = anyOf(keyword("GENERATED"), keyword("AS"));
  return located(
    "ColumnDefinition",
    make<ColumnDefinition>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const name = (yield* take(state, names.columnId))?.value;
          if (name === undefined) {
            return yield* Effect.fail(parseError(cursor, "column definition"));
          }
          if (yield* peek(state, untyped)) {
            return yield* rejectAt(state.cursor, ddlMessages.untypedGenerated);
          }
          const type = yield* need(state, typeName);
          const attributes: ColumnAttribute[] = [];
          while (true) {
            const at = state.cursor;
            const attribute = yield* take(state, columnAttribute);
            if (attribute === undefined) {
              break;
            }
            const problem = columnCombinationProblem(attributes, attribute.value);
            if (problem !== undefined) {
              return yield* rejectAt(at, problem);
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
            yield* names.columnId.encode(value.name),
            yield* typeName.encode(value.type),
          ];
          const attributes = value.attributes as readonly ColumnAttribute[];
          for (const [index, attribute] of attributes.entries()) {
            const problem =
              typeof attribute === "object" && attribute !== null
                ? columnCombinationProblem(attributes.slice(0, index), attribute)
                : undefined;
            if (problem !== undefined) {
              return yield* encodeError(`Expected ${problem}`);
            }
            parts.push(yield* columnAttribute.encode(attribute));
          }
          return parts.join(" ");
        }),
    }),
  );
};
