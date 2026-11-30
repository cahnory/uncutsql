import { Effect } from "effect";

import { make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";

import { attempt, encodeError, expect, rejectAt } from "../expression/members.ts";
import { keyword, operator, punctuation } from "../lexical.ts";
import type { MysqlNames } from "../lexical.ts";
import { charsetName, integer } from "../type-name.ts";

/*
 * Clauses shared by CREATE DATABASE, CREATE TABLE and its elements. Every codec here is built
 * once, by the assembly or at module load, and holds no mutable state: a `Reader` lives for one
 * decode call only.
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

/** The expected-text of a committed rejection of an out-of-scope form. */
export const unsupported = (what: string): string => `supported syntax (${what} is not supported)`;

/** An out-of-scope form: the codec that detects it and the text of its committed error. */
export type RejectedForm = readonly [Codec<void>, string];

/** `[codec, unsupported(what)]`. */
export const outOfScope = (codec: Codec<void>, what: string): RejectedForm => [
  codec,
  unsupported(what),
];

/** A committed rejection when one of `forms` starts at the reader. */
export const rejectForms = (
  state: Reader,
  forms: readonly RejectedForm[],
): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, expected] of forms) {
      if (yield* peek(state, codec)) {
        return yield* rejectAt(state.cursor, expected);
      }
    }
  });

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

/** Keywords read in sequence; a partial match fails uncommitted and reads nothing. */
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

export const openParen = punctuation("(");
export const closeParen = punctuation(")");
export const comma = punctuation(",");
export const dot = punctuation(".");
export const equals = operator("=");

/** Requires a value to be a nonempty array. */
export const nonEmpty = <A>(
  values: readonly A[] | undefined,
  what: string,
): Effect.Effect<readonly A[], EncodeError> =>
  Array.isArray(values) && values.length > 0
    ? Effect.succeed(values)
    : encodeError(`Expected at least one ${what}`);

/** `[database.]name`. */
export interface TableName {
  readonly database?: string;
  readonly name: string;
}

/** Reads `[database.]name`; a third part is a committed error. */
export const decodeTableName = (
  names: MysqlNames,
  state: Reader,
): Effect.Effect<TableName, ParseError> =>
  Effect.gen(function* () {
    const first = yield* need(state, names.identifier);
    if ((yield* take(state, dot)) === undefined) {
      return { name: first };
    }
    const second = yield* need(state, names.memberIdentifier);
    if (yield* peek(state, dot)) {
      return yield* rejectAt(state.cursor, "a one- or two-part table name");
    }
    return { database: first, name: second };
  });

export const encodeTableName = (
  names: MysqlNames,
  value: TableName,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const name = yield* names.identifier.encode(value.name);
    return value.database === undefined
      ? name
      : `${yield* names.identifier.encode(value.database)}.${name}`;
  });

/** `( name [, …] )`, at least one. */
export const nameList = (names: MysqlNames): Codec<readonly string[]> =>
  make<readonly string[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader((yield* openParen.decode(cursor)).next);
        const values: string[] = [];
        do {
          values.push(yield* need(state, names.identifier));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
        return finish(state, values);
      }),
    encode: (values) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        for (const value of yield* nonEmpty(values, "column")) {
          parts.push(yield* names.identifier.encode(value));
        }
        return `(${parts.join(", ")})`;
      }),
  });

/** A charset, collation or engine name: a word, a backticked name or a string, lower-cased. */
export const optionName: Codec<string> = make<string>({
  decode: charsetName,
  encode: (value) =>
    typeof value === "string" && /^[A-Za-z0-9_]+$/.test(value)
      ? Effect.succeed(value)
      : encodeError(`${String(value)} is not a plain charset or collation name`),
});

/** `[(fsp)]` after a `now` function, 0 to 6. */
const nowFunctions: readonly (readonly [Codec<void>, boolean])[] = [
  [keyword("CURRENT_TIMESTAMP"), false],
  [keyword("LOCALTIMESTAMP"), false],
  [keyword("LOCALTIME"), false],
  [keyword("NOW"), true],
];

/**
 * `now`: `CURRENT_TIMESTAMP`, `LOCALTIME` or `LOCALTIMESTAMP`, optionally with `([fsp])`, or
 * `NOW([fsp])`, as the precision 0 to 6. The four spellings and an empty or absent precision are
 * the same server state, so the value is the precision alone; it is written as
 * `CURRENT_TIMESTAMP[(fsp)]`.
 */
export const now: Codec<number> = make<number>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const state = reader(cursor);
      let parenthesized = false;
      let found = false;
      for (const [codec, requiresParentheses] of nowFunctions) {
        if ((yield* take(state, codec)) !== undefined) {
          found = true;
          parenthesized = requiresParentheses;
          break;
        }
      }
      if (!found) {
        return yield* Effect.fail(parseError(cursor, "CURRENT_TIMESTAMP"));
      }
      if (parenthesized) {
        yield* need(state, openParen);
      } else if ((yield* take(state, openParen)) === undefined) {
        return finish(state, 0);
      }
      const at = state.cursor;
      const fsp = (yield* take(state, integer))?.value ?? 0;
      if (fsp > 6) {
        return yield* rejectAt(at, "a fractional seconds precision from 0 to 6");
      }
      yield* need(state, closeParen);
      return finish(state, fsp);
    }),
  encode: (fsp) =>
    Number.isInteger(fsp) && fsp >= 0 && fsp <= 6
      ? Effect.succeed(fsp === 0 ? "CURRENT_TIMESTAMP" : `CURRENT_TIMESTAMP(${fsp})`)
      : encodeError(`Invalid fractional seconds precision: ${String(fsp)}`),
});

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
