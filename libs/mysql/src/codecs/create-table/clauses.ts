import { Effect } from "effect";

import { attempt, encodeError, expect, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";

import type { MysqlNames } from "../lexical.ts";

/*
 * Token-free clause helpers shared by CREATE DATABASE, CREATE TABLE, its elements and queries.
 * The clauses built from tokens are fields of the assembly's syntax record (`syntax.ts`). Nothing
 * here holds mutable state: a `Reader` lives for one decode call only.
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

/**
 * Replaces the nodes read since index `from` by one `kind` node around them, from `start` to the
 * reader. Leading trivia is never part of a read, so the reader ends at the last token. Source
 * maps only: values and encoded bytes are unchanged.
 */
export const wrapNodes = (state: Reader, from: number, kind: string, start: number): void => {
  const children = state.nodes.splice(from);
  state.nodes.push({ children, end: state.cursor.offset, kind, start });
};

/** The expected-text of a committed rejection of an out-of-scope form. */
export const unsupported = (what: string): string => `supported syntax (${what} is not supported)`;

/** An out-of-scope form: the codec that detects it and the text of its committed error. */
export type RejectedForm = readonly [Codec<void>, string];

/** `[codec, unsupported(what)]`. */
export const outOfScope = (codec: Codec<void>, what: string): RejectedForm => [
  codec,
  unsupported(what),
];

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
