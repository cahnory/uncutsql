import { Effect } from "effect";

import { make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";

import { attempt, encodeError, expect } from "../expression/members.ts";
import type { TokenPositions } from "../expression/members.ts";
import { keyword, punctuation } from "../lexical.ts";
import type { DuckdbNames } from "../lexical.ts";

/*
 * Clause helpers shared by CREATE SCHEMA, CREATE TABLE and its elements. A `Reader` lives for one
 * decode call only; the syntax record is built once per assembly and holds no mutable state.
 */

/** The cursor and source nodes of one decode call. */
export interface Reader {
  cursor: Cursor;
  readonly nodes: SourceNode[];
}

export const reader = (cursor: Cursor): Reader => ({ cursor, nodes: [] });

const advance = <A>(state: Reader, found: Read<A>): Read<A> => {
  state.cursor = found.next;
  state.nodes.push(...found.nodes);
  return found;
};

/** Reads `codec` when it matches. An uncommitted failure gives `undefined` and reads nothing. */
export const take = <A>(
  state: Reader,
  codec: Codec<A>,
): Effect.Effect<Read<A> | undefined, ParseError> =>
  Effect.map(attempt(codec, state.cursor), (found) =>
    found === undefined ? undefined : advance(state, found),
  );

/** Reads `codec`, which must match: a failure is committed. */
export const need = <A>(state: Reader, codec: Codec<A>): Effect.Effect<A, ParseError> =>
  Effect.map(expect(codec, state.cursor), (found) => advance(state, found).value);

/** Whether `codec` matches at the reader, without reading it. */
export const peek = <A>(state: Reader, codec: Codec<A>): Effect.Effect<boolean, ParseError> =>
  Effect.map(attempt(codec, state.cursor), (found) => found !== undefined);

/** The read of `value` at the reader's position. */
export const finish = <A>(state: Reader, value: A): Read<A> =>
  read(value, state.cursor, state.nodes);

/** A form outside the subset: the codec that detects it and the message of its committed error. */
export type RejectedForm = readonly [Codec<void>, string];

/** Tokens read in sequence; a partial match fails uncommitted and reads nothing. */
export const sequence = (text: string, parts: readonly Codec<void>[]): Codec<void> =>
  make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let next = cursor;
        for (const part of parts) {
          next = (yield* Effect.mapError(part.decode(next), (error) =>
            error.with({ committed: false }),
          )).next;
        }
        return read(undefined, next);
      }),
    encode: () => Effect.succeed(text),
  });

/** Keywords read in sequence, written in upper case. */
export const phrase = (text: string): Codec<void> => sequence(text, text.split(" ").map(keyword));

/** Any of `codecs`, written as the first. */
export const anyOf = (...codecs: readonly Codec<void>[]): Codec<void> =>
  make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        for (const codec of codecs) {
          const found = yield* attempt(codec, cursor);
          if (found !== undefined) {
            return found;
          }
        }
        return yield* Effect.fail(parseError(cursor, "keyword"));
      }),
    encode: () => codecs[0]!.encode(undefined),
  });

/** Requires a value to be a non-empty array. */
export const nonEmpty = <A>(
  values: unknown,
  what: string,
): Effect.Effect<readonly A[], EncodeError> =>
  Array.isArray(values) && values.length > 0
    ? Effect.succeed(values as readonly A[])
    : encodeError(`Expected at least one ${what}`);

/**
 * A member record read as one codec: members are tried in record order, and a value is written
 * by the member under its `_tag`.
 */
export const memberUnion = <A extends { readonly _tag: string }>(
  members: Readonly<Record<string, Codec<never>>>,
  expected: string,
): Codec<A> => {
  const codecs = Object.values(members) as unknown as readonly Codec<A>[];
  return make<A>({
    decode: (cursor) =>
      Effect.gen(function* () {
        for (const codec of codecs) {
          const found = yield* attempt(codec, cursor);
          if (found !== undefined) {
            return found;
          }
        }
        return yield* Effect.fail(parseError(cursor, expected));
      }),
    encode: (value) => {
      const tag: unknown = (value as { readonly _tag?: unknown } | null)?._tag;
      return typeof tag === "string" && Object.hasOwn(members, tag)
        ? (members[tag] as unknown as Codec<A>).encode(value)
        : encodeError(`Unknown ${expected}: ${String(tag)}`);
    },
  });
};

/**
 * A member: `leading` must match for the member to apply (an uncommitted failure otherwise);
 * after it, `rest` is committed.
 */
export const member = <A>(
  expected: string,
  leading: Codec<void>,
  rest: (state: Reader) => Effect.Effect<A, ParseError>,
  encode: (value: A) => Effect.Effect<string, EncodeError>,
): Codec<A> =>
  make<A>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, leading)) === undefined) {
          return yield* Effect.fail(parseError(cursor, expected));
        }
        return finish(state, yield* rest(state));
      }),
    encode,
  });

/** The committed error of a name with three or more parts (ADR 0013 Decision 4). */
export const qualifiedNameMessage = "catalog-qualified and nested-schema names are not supported";

/**
 * The committed errors of the statement forms outside the subset (ADR 0013 Decision 4). Forms
 * that DuckDB accepts name themselves with "is not supported"; the others say what is wrong.
 */
export const ddlMessages = Object.freeze({
  authorization: "AUTHORIZATION is not supported",
  collate: "COLLATE is not supported",
  compression: "USING COMPRESSION is not supported",
  constraintName: "CONSTRAINT name is not supported: DuckDB derives constraint names",
  createTableAs: "CREATE TABLE … AS query is not supported",
  deferrable: "DEFERRABLE and INITIALLY DEFERRED keys are not supported",
  generatedAlone: "a generated column takes no other attribute",
  oneDefault: "one DEFAULT per column",
  onePrimaryKey: "one PRIMARY KEY per column",
  orReplace: "OR REPLACE is not supported",
  qualifiedName: qualifiedNameMessage,
  referentialAction:
    "ON DELETE and ON UPDATE are not supported: DuckDB foreign keys take no referential action",
  storedGenerated: "STORED generated columns are not supported",
  temporary: "TEMPORARY tables are not supported",
  trailingComma: "a trailing comma is not supported",
  untypedGenerated:
    "an untyped generated column is not supported: declare the generated column's type",
} as const);

/** `[schema.]name`, with absent fields omitted. */
export interface QualifiedName {
  readonly name: string;
  readonly schema?: string;
}

/** The token-built clauses of one assembly, built once and passed to every statement factory. */
export interface DdlSyntax extends TokenPositions {
  readonly closeParen: Codec<void>;
  readonly comma: Codec<void>;
  /** Reads `[schema.]name`; a third part is a committed error. */
  readonly decodeQualifiedName: (
    names: DuckdbNames,
    state: Reader,
  ) => Effect.Effect<QualifiedName, ParseError>;
  readonly dot: Codec<void>;
  /** Writes `[schema.]name`. */
  readonly encodeQualifiedName: (
    names: DuckdbNames,
    value: QualifiedName,
  ) => Effect.Effect<string, EncodeError>;
  /** `( name [, …] )`, at least one. */
  readonly nameList: (names: DuckdbNames) => Codec<readonly string[]>;
  readonly openParen: Codec<void>;
  /** A committed rejection when one of `forms` starts at the reader. */
  readonly rejectForms: (
    state: Reader,
    forms: readonly RejectedForm[],
  ) => Effect.Effect<void, ParseError>;
}

/** Builds the clause syntax of one assembly's token positions. Reading and writing build nothing. */
export const ddlSyntax = (tokens: TokenPositions): DdlSyntax => {
  const { rejectAt } = tokens;
  const openParen = punctuation("(");
  const closeParen = punctuation(")");
  const comma = punctuation(",");
  const dot = punctuation(".");

  const rejectForms = (
    state: Reader,
    forms: readonly RejectedForm[],
  ): Effect.Effect<void, ParseError> =>
    Effect.gen(function* () {
      for (const [codec, message] of forms) {
        if (yield* peek(state, codec)) {
          return yield* rejectAt(state.cursor, message);
        }
      }
    });

  const decodeQualifiedName = (
    names: DuckdbNames,
    state: Reader,
  ): Effect.Effect<QualifiedName, ParseError> =>
    Effect.gen(function* () {
      const first = yield* need(state, names.columnId);
      if ((yield* take(state, dot)) === undefined) {
        return { name: first };
      }
      // Keywords after a dot are names (ADR 0013 Decision 3).
      const second = yield* need(state, names.columnLabel);
      if (yield* peek(state, dot)) {
        return yield* rejectAt(state.cursor, qualifiedNameMessage);
      }
      return { name: second, schema: first };
    });

  const encodeQualifiedName = (
    names: DuckdbNames,
    value: QualifiedName,
  ): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const name = yield* names.columnId.encode(value.name);
      return value.schema === undefined
        ? name
        : `${yield* names.columnId.encode(value.schema)}.${name}`;
    });

  const nameList = (names: DuckdbNames): Codec<readonly string[]> =>
    make<readonly string[]>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader((yield* openParen.decode(cursor)).next);
          const values: string[] = [];
          do {
            values.push(yield* need(state, names.columnId));
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          return finish(state, values);
        }),
      encode: (values) =>
        Effect.gen(function* () {
          const parts: string[] = [];
          for (const value of yield* nonEmpty<string>(values, "column")) {
            parts.push(yield* names.columnId.encode(value));
          }
          return `(${parts.join(", ")})`;
        }),
    });

  return Object.freeze({
    ...tokens,
    closeParen,
    comma,
    decodeQualifiedName,
    dot,
    encodeQualifiedName,
    nameList,
    openParen,
    rejectForms,
  });
};
