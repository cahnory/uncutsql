import { Effect } from "effect";

import { encodeError, expect, located, make, parseError, taggedUnion } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read } from "@uncutsql/codec";

import type { IndexTerm } from "../create-index.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import {
  closeParen,
  decodeAttributes,
  decodeDeferrability,
  decodeReferences,
  deferrabilityOf,
  encodeDeferrability,
  encodeEnforcement,
  encodeReferences,
  finish,
  identityOptions,
  need,
  openParen,
  peek,
  phrase,
  reader,
  rejectForms,
  take,
} from "./clauses.ts";
import type { Reader } from "./clauses.ts";
import { storageClauseCodecs } from "./storage-clauses.ts";
import type {
  CheckColumnConstraint,
  ColumnConstraint,
  ConstraintIndexParameters,
  DefaultColumnConstraint,
  GeneratedColumnConstraint,
  IdentityColumnConstraint,
  NotNullColumnConstraint,
  NullColumnConstraint,
  NullsTreatment,
  PrimaryKeyColumnConstraint,
  ReferencesColumnConstraint,
  UniqueColumnConstraint,
} from "./types.ts";

/**
 * The codecs a constraint record reads: names and one expression per position, each rejecting
 * subqueries with a message naming that position.
 */
export interface ConstraintLexical {
  /** The full expression of column and table `CHECK`. */
  readonly checkExpression: Codec<Expression>;
  /** The `b_expr` of `DEFAULT`. */
  readonly defaultExpression: Codec<Expression>;
  /** The full expression of `GENERATED ALWAYS AS (…)`. */
  readonly generatedExpression: Codec<Expression>;
  /** The expression of the `WHERE` predicate of `EXCLUDE`. */
  readonly indexPredicate: Codec<Expression>;
  /** One index term of `EXCLUDE`. */
  readonly indexTerm: Codec<IndexTerm>;
  readonly names: PostgresNames;
}

/** The PostgreSQL column constraint forms, each under the `_tag` it reads and writes. */
export interface PostgresqlColumnConstraintMembers {
  readonly Check: Codec<CheckColumnConstraint>;
  readonly Default: Codec<DefaultColumnConstraint>;
  readonly Generated: Codec<GeneratedColumnConstraint>;
  readonly Identity: Codec<IdentityColumnConstraint>;
  readonly NotNull: Codec<NotNullColumnConstraint>;
  readonly Null: Codec<NullColumnConstraint>;
  readonly PrimaryKey: Codec<PrimaryKeyColumnConstraint>;
  readonly References: Codec<ReferencesColumnConstraint>;
  readonly Unique: Codec<UniqueColumnConstraint>;
}

/**
 * A member: `leading` must match for the member to apply (an uncommitted failure otherwise);
 * after it, `rest` is committed.
 */
const member = <A>(
  expected: string,
  leading: Codec<void>,
  rest: (state: Reader) => Effect.Effect<A, ParseError>,
  encode: (value: A) => Effect.Effect<string, EncodeError>,
): Codec<A> =>
  make<A>({
    decode: (cursor: Cursor): Effect.Effect<Read<A>, ParseError> =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, leading)) === undefined) {
          return yield* Effect.fail(parseError(cursor, expected));
        }
        const value = yield* rest(state);
        return finish(state, value);
      }),
    encode,
  });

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

const nullsDistinct = phrase("NULLS DISTINCT");
const nullsNotDistinct = phrase("NULLS NOT DISTINCT");

export const decodeNulls = (state: Reader): Effect.Effect<NullsTreatment | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, nullsDistinct)) !== undefined) {
      return "DISTINCT";
    }
    return (yield* take(state, nullsNotDistinct)) === undefined ? undefined : "NOT DISTINCT";
  });

const indexWords = {
  tablespace: phrase("USING INDEX TABLESPACE"),
  with: keyword("WITH"),
};

/** `[WITH (…)] [USING INDEX TABLESPACE name]`, read and written after the key of UNIQUE and PRIMARY KEY. */
export const constraintIndexParameters = (names: PostgresNames) => {
  const storage = storageClauseCodecs(names);
  return {
    encode: (value: ConstraintIndexParameters): Effect.Effect<string, EncodeError> =>
      Effect.gen(function* () {
        const parameters =
          value.parameters === undefined
            ? ""
            : ` WITH ${yield* storage.encodeParameters(value.parameters)}`;
        const tablespace =
          value.tablespace === undefined
            ? ""
            : ` USING INDEX TABLESPACE ${yield* names.columnId.encode(value.tablespace)}`;
        return `${parameters}${tablespace}`;
      }),
    read: (state: Reader): Effect.Effect<ConstraintIndexParameters, ParseError> =>
      Effect.gen(function* () {
        const parameters =
          (yield* take(state, indexWords.with)) === undefined
            ? undefined
            : yield* storage.readParameters(state, false);
        const tablespace =
          (yield* take(state, indexWords.tablespace)) === undefined
            ? undefined
            : yield* need(state, names.columnId);
        return {
          ...(parameters === undefined ? {} : { parameters }),
          ...(tablespace === undefined ? {} : { tablespace }),
        };
      }),
  };
};

const words = {
  always: keyword("ALWAYS"),
  as: keyword("AS"),
  byDefault: phrase("BY DEFAULT"),
  check: keyword("CHECK"),
  constraint: keyword("CONSTRAINT"),
  default: keyword("DEFAULT"),
  generated: keyword("GENERATED"),
  generatedAlwaysAs: phrase("GENERATED ALWAYS AS"),
  identity: keyword("IDENTITY"),
  noInherit: phrase("NO INHERIT"),
  notNull: phrase("NOT NULL"),
  null: keyword("NULL"),
  primaryKey: phrase("PRIMARY KEY"),
  references: keyword("REFERENCES"),
  stored: keyword("STORED"),
  unique: keyword("UNIQUE"),
  virtual: keyword("VIRTUAL"),
};

/** `( column )`: the one referenced column of a column constraint. */
const referencedColumn = (names: PostgresNames): Codec<string> =>
  make<string>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader((yield* openParen.decode(cursor)).next);
        const column = yield* need(state, names.columnId);
        yield* need(state, closeParen);
        return finish(state, column);
      }),
    encode: (column) => Effect.map(names.columnId.encode(column), (text) => `(${text})`),
  });

/**
 * Builds the PostgreSQL column constraint forms. CHECK and GENERATED read the full expression,
 * DEFAULT the `b_expr`, and REFERENCES the names. Forms are tried in record order.
 */
export const postgresqlColumnConstraintMembers = ({
  checkExpression,
  defaultExpression,
  generatedExpression,
  names,
}: ConstraintLexical): PostgresqlColumnConstraintMembers => {
  const column = referencedColumn(names);
  const indexParameters = constraintIndexParameters(names);
  const identityOptionList = identityOptions(names);
  const generatedLead = make<void>({
    // GENERATED ALWAYS AS ( : the expression form; GENERATED … AS IDENTITY is the next member.
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* words.generatedAlwaysAs.decode(cursor).pipe(
          Effect.map((found) => {
            state.cursor = found.next;
          }),
        );
        if (!(yield* peek(state, openParen))) {
          return yield* Effect.fail(parseError(cursor, "GENERATED ALWAYS AS (expression)"));
        }
        return finish(state, undefined);
      }),
    encode: () => Effect.succeed("GENERATED ALWAYS AS"),
  });
  return {
    // Forms are tried in record order. Keys are sorted within a group, so each blank line
    // below fixes a position: keep them.
    NotNull: member(
      "NOT NULL",
      words.notNull,
      (state) =>
        Effect.gen(function* () {
          const inherit = yield* take(state, words.noInherit);
          return {
            _tag: "NotNull" as const,
            ...(inherit === undefined ? {} : { noInherit: true }),
          };
        }),
      (value: NotNullColumnConstraint) =>
        Effect.succeed(`NOT NULL${value.noInherit === true ? " NO INHERIT" : ""}`),
    ),
    Null: member(
      "NULL",
      words.null,
      () => Effect.succeed({ _tag: "Null" as const }),
      () => Effect.succeed("NULL"),
    ),

    Check: member(
      "CHECK",
      words.check,
      (state) =>
        Effect.gen(function* () {
          const expression = yield* decodeParenthesized(checkExpression, state);
          const inherit = yield* take(state, words.noInherit);
          // After `NO INHERIT`, as PostgreSQL's grammar has it, only the enforcement follows.
          const { enforced } = yield* decodeAttributes(state, "CHECK", { enforced: true });
          return {
            _tag: "Check" as const,
            expression,
            ...(inherit === undefined ? {} : { noInherit: true as const }),
            ...(enforced === undefined ? {} : { enforced }),
          };
        }),
      (value: CheckColumnConstraint) =>
        Effect.map(
          checkExpression.encode(value.expression),
          (text) =>
            `CHECK (${text})${value.noInherit === true ? " NO INHERIT" : ""}${encodeEnforcement(value)}`,
        ),
    ),
    Default: member(
      "DEFAULT",
      words.default,
      (state) =>
        Effect.map(need(state, defaultExpression), (value) => ({
          _tag: "Default" as const,
          expression: value,
        })),
      (value: DefaultColumnConstraint) =>
        Effect.map(defaultExpression.encode(value.expression), (text) => `DEFAULT ${text}`),
    ),
    Generated: member(
      "GENERATED ALWAYS AS (expression)",
      generatedLead,
      (state) =>
        Effect.gen(function* () {
          const value = yield* decodeParenthesized(generatedExpression, state);
          const storage =
            (yield* take(state, words.stored)) !== undefined
              ? ("STORED" as const)
              : (yield* take(state, words.virtual), "VIRTUAL" as const);
          return { _tag: "Generated" as const, expression: value, storage };
        }),
      (value: GeneratedColumnConstraint) =>
        Effect.gen(function* () {
          if (value.storage !== "STORED" && value.storage !== "VIRTUAL") {
            return yield* encodeError(`Unknown generated column storage ${String(value.storage)}`);
          }
          return `GENERATED ALWAYS AS (${yield* generatedExpression.encode(value.expression)}) ${value.storage}`;
        }),
    ),
    Identity: member(
      "GENERATED ALWAYS | BY DEFAULT AS IDENTITY",
      words.generated,
      (state) =>
        Effect.gen(function* () {
          const generation =
            (yield* take(state, words.always)) !== undefined
              ? ("ALWAYS" as const)
              : (yield* need(state, words.byDefault), "BY DEFAULT" as const);
          yield* need(state, words.as);
          yield* need(state, words.identity);
          const options = yield* take(state, identityOptionList);
          return {
            _tag: "Identity" as const,
            generation,
            ...(options === undefined ? {} : { options: options.value }),
          };
        }),
      (value: IdentityColumnConstraint) =>
        Effect.gen(function* () {
          if (value.generation !== "ALWAYS" && value.generation !== "BY DEFAULT") {
            return yield* encodeError(`Unknown identity generation ${String(value.generation)}`);
          }
          const options =
            value.options === undefined
              ? ""
              : ` ${yield* identityOptionList.encode(value.options)}`;
          return `GENERATED ${value.generation} AS IDENTITY${options}`;
        }),
    ),
    Unique: member(
      "UNIQUE",
      words.unique,
      (state) =>
        Effect.gen(function* () {
          const nulls = yield* decodeNulls(state);
          const index = yield* indexParameters.read(state);
          const deferrability = yield* decodeDeferrability(state, "UNIQUE");
          return {
            _tag: "Unique" as const,
            ...(nulls === undefined ? {} : { nulls }),
            ...index,
            ...deferrability,
          };
        }),
      (value: UniqueColumnConstraint) =>
        Effect.map(
          indexParameters.encode(value),
          (index) =>
            `UNIQUE${value.nulls === undefined ? "" : ` NULLS ${value.nulls}`}${index}${encodeDeferrability(value)}`,
        ),
    ),

    PrimaryKey: member(
      "PRIMARY KEY",
      words.primaryKey,
      (state) =>
        Effect.gen(function* () {
          const index = yield* indexParameters.read(state);
          return {
            _tag: "PrimaryKey" as const,
            ...index,
            ...(yield* decodeDeferrability(state, "PRIMARY KEY")),
          };
        }),
      (value: PrimaryKeyColumnConstraint) =>
        Effect.map(
          indexParameters.encode(value),
          (index) => `PRIMARY KEY${index}${encodeDeferrability(value)}`,
        ),
    ),
    References: member(
      "REFERENCES",
      words.references,
      (state) =>
        Effect.gen(function* () {
          const { columns, ...clause } = yield* decodeReferences(names, state, column);
          const { enforced, ...deferrability } = yield* decodeAttributes(state, "REFERENCES", {
            deferrable: true,
            enforced: true,
          });
          return {
            _tag: "References" as const,
            ...clause,
            ...(columns === undefined ? {} : { column: columns }),
            ...deferrability,
            ...(enforced === undefined ? {} : { enforced }),
          };
        }),
      (value: ReferencesColumnConstraint) =>
        Effect.gen(function* () {
          const columnText = value.column === undefined ? "" : yield* column.encode(value.column);
          const clause = yield* encodeReferences(names, value, columnText);
          return `${clause}${encodeDeferrability(deferrabilityOf(value))}${encodeEnforcement(value)}`;
        }),
    ),
  };
};

/** Constraint record codecs of any member type: the bound of `columnConstraintRule`. */
type AnyMembers = Readonly<
  Record<string, Codec<{ readonly _tag: string; readonly name?: string }>>
>;

/**
 * Builds a constraint codec from a member record: an optional `CONSTRAINT name`, then one of
 * the members, tried in record order and written by `_tag`. A form in `rejected` is refused where
 * a constraint could start.
 */
export const namedConstraintRule = <A extends { readonly _tag: string; readonly name?: string }>(
  kind: string,
  members: AnyMembers,
  names: PostgresNames,
  rejected: readonly (readonly [Codec<void>, string])[] = [],
): Codec<A> => {
  const union = taggedUnion(members as Readonly<Record<string, Codec<{ readonly _tag: string }>>>);
  return located(
    kind,
    make<A>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, rejected);
          if ((yield* take(state, words.constraint)) === undefined) {
            const value = yield* union.decode(cursor);
            state.cursor = value.next;
            state.nodes.push(...value.nodes);
            return finish(state, value.value as A);
          }
          const name = yield* need(state, names.columnId);
          yield* rejectForms(state, rejected);
          const value = yield* expect(union, state.cursor);
          state.cursor = value.next;
          state.nodes.push(...value.nodes);
          return finish(state, { ...value.value, name } as unknown as A);
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const body = yield* union.encode(value);
          return value.name === undefined
            ? body
            : `CONSTRAINT ${yield* names.columnId.encode(value.name)} ${body}`;
        }),
    }),
  );
};

/** Builds the column constraint codec over a member record. */
export const columnConstraintRule = (
  members: PostgresqlColumnConstraintMembers,
  names: PostgresNames,
): Codec<ColumnConstraint> =>
  namedConstraintRule<ColumnConstraint>(
    "ColumnConstraint",
    members as unknown as AnyMembers,
    names,
  );
