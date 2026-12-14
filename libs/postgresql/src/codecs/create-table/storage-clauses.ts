import { Effect } from "effect";

import { encodeError, make } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { keyword, numberValue, operator, stringValue } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import {
  closeParen,
  comma,
  dot,
  finish,
  need,
  nonEmpty,
  openParen,
  phrase,
  reader,
  take,
} from "./clauses.ts";
import type { Reader } from "./clauses.ts";
import type { OnCommit, StorageParameter, StorageValue } from "./types.ts";

/*
 * `USING method`, `WITH (parameter [= value], …) | WITHOUT OIDS` and `TABLESPACE name`: the
 * storage clauses of CREATE TABLE and CREATE TABLE … AS, in PostgreSQL's order.
 */

const words = {
  equals: operator("="),
  minus: operator("-"),
  onCommit: phrase("ON COMMIT"),
  onCommitDelete: phrase("DELETE ROWS"),
  onCommitDrop: keyword("DROP"),
  onCommitPreserve: phrase("PRESERVE ROWS"),
  plus: operator("+"),
  tablespace: keyword("TABLESPACE"),
  using: keyword("USING"),
  withOptions: keyword("WITH"),
  withoutOids: phrase("WITHOUT OIDS"),
};

/** A word PostgreSQL reads as a name or a value without quoting it. */
const bareWord = /^[a-z_][a-z0-9_$]*$/;

/**
 * The value of a storage parameter: a string, a word or a number, which a sign may precede (`+` is
 * not kept).
 */
const storageValue = (names: PostgresNames): Codec<StorageValue> =>
  make<StorageValue>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const text = yield* take(state, stringValue);
        if (text !== undefined) {
          return finish(state, { _tag: "String" as const, value: text.value });
        }
        const negative = (yield* take(state, words.minus)) !== undefined;
        const signed = negative || (yield* take(state, words.plus)) !== undefined;
        const number = signed
          ? yield* need(state, numberValue)
          : (yield* take(state, numberValue))?.value;
        if (number !== undefined) {
          return finish(state, {
            _tag: "Number" as const,
            value: negative ? `-${number}` : number,
          });
        }
        return finish(state, {
          _tag: "Word" as const,
          value: yield* need(state, names.columnLabel),
        });
      }),
    encode: (value) =>
      value._tag === "String"
        ? stringValue.encode(value.value)
        : value._tag === "Number"
          ? Effect.succeed(value.value)
          : bareWord.test(value.value)
            ? Effect.succeed(value.value)
            : names.columnLabel.encode(value.value),
  });

/** What the storage clauses of one statement hold. */
export interface StorageClauses {
  readonly parameters?: readonly StorageParameter[];
  readonly tablespace?: string;
  readonly using?: string;
  readonly withoutOids?: true;
}

/** The readers and writers of the storage clauses of one lexicon. */
export interface StorageClauseCodecs {
  /** `USING method`, then `WITH (…)` or `WITHOUT OIDS`, as the parts of a statement. */
  readonly encode: (clauses: {
    readonly parameters?: readonly StorageParameter[] | undefined;
    readonly using?: string | undefined;
    readonly withoutOids?: true | undefined;
  }) => Effect.Effect<readonly string[], EncodeError>;
  /** `(name [= value], …)`, the list of `WITH`, `SET` and `RESET`. */
  readonly encodeParameters: (
    parameters: readonly StorageParameter[],
  ) => Effect.Effect<string, EncodeError>;
  readonly encodeTablespace: (name: string) => Effect.Effect<string, EncodeError>;
  /** `USING method`, then `WITH (…)` or `WITHOUT OIDS`. */
  readonly read: (state: Reader) => Effect.Effect<Omit<StorageClauses, "tablespace">, ParseError>;
  /** `ON COMMIT PRESERVE ROWS | DELETE ROWS | DROP`, when written. */
  readonly readOnCommit: (state: Reader) => Effect.Effect<OnCommit | undefined, ParseError>;
  /**
   * `(name [= value], …)` as a `reloption_list`; a `definition` of a constraint index
   * (`namespaced` false) takes no `namespace.`.
   */
  readonly readParameters: (
    state: Reader,
    namespaced?: boolean,
  ) => Effect.Effect<readonly StorageParameter[], ParseError>;
  readonly readTablespace: (state: Reader) => Effect.Effect<string | undefined, ParseError>;
}

/** The storage clause codecs of a lexicon, built once. */
export const storageClauseCodecs = (names: PostgresNames): StorageClauseCodecs => {
  const value = storageValue(names);
  const readParameters = (
    state: Reader,
    namespaced = true,
  ): Effect.Effect<readonly StorageParameter[], ParseError> =>
    Effect.gen(function* () {
      yield* need(state, openParen);
      const parameters: StorageParameter[] = [];
      do {
        const first = yield* need(state, names.columnLabel);
        const second =
          !namespaced || (yield* take(state, dot)) === undefined
            ? undefined
            : yield* need(state, names.columnLabel);
        const assigned =
          (yield* take(state, words.equals)) === undefined ? undefined : yield* need(state, value);
        parameters.push({
          name: second ?? first,
          ...(second === undefined ? {} : { namespace: first }),
          ...(assigned === undefined ? {} : { value: assigned }),
        });
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
      return parameters;
    });
  const encodeParameters = (parameters: readonly StorageParameter[]) =>
    Effect.gen(function* () {
      const written: string[] = [];
      for (const parameter of yield* nonEmpty(parameters, "storage parameter")) {
        const name = yield* names.columnLabel.encode(parameter.name);
        const qualified =
          parameter.namespace === undefined
            ? name
            : `${yield* names.columnLabel.encode(parameter.namespace)}.${name}`;
        written.push(
          parameter.value === undefined
            ? qualified
            : `${qualified} = ${yield* value.encode(parameter.value)}`,
        );
      }
      return `(${written.join(", ")})`;
    });
  return {
    encode: (clauses) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        if (clauses.using !== undefined) {
          parts.push(`USING ${yield* names.columnId.encode(clauses.using)}`);
        }
        if (clauses.parameters !== undefined) {
          if (clauses.withoutOids === true) {
            return yield* encodeError("WITH (…) and WITHOUT OIDS are alternatives");
          }
          parts.push(`WITH ${yield* encodeParameters(clauses.parameters)}`);
        } else if (clauses.withoutOids === true) {
          parts.push("WITHOUT OIDS");
        }
        return parts;
      }),
    encodeParameters,
    encodeTablespace: (name) =>
      Effect.map(names.columnId.encode(name), (written) => `TABLESPACE ${written}`),
    read: (state) =>
      Effect.gen(function* () {
        const using =
          (yield* take(state, words.using)) === undefined
            ? undefined
            : yield* need(state, names.columnId);
        let parameters: readonly StorageParameter[] | undefined;
        let withoutOids = false;
        if ((yield* take(state, words.withOptions)) !== undefined) {
          parameters = yield* readParameters(state);
        } else {
          withoutOids = (yield* take(state, words.withoutOids)) !== undefined;
        }
        return {
          ...(parameters === undefined ? {} : { parameters }),
          ...(using === undefined ? {} : { using }),
          ...(withoutOids ? { withoutOids: true as const } : {}),
        };
      }),
    readOnCommit: (state) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.onCommit)) === undefined) {
          return undefined;
        }
        return (yield* take(state, words.onCommitDrop)) !== undefined
          ? "DROP"
          : (yield* take(state, words.onCommitDelete)) !== undefined
            ? "DELETE ROWS"
            : (yield* need(state, words.onCommitPreserve), "PRESERVE ROWS");
      }),
    readParameters,
    readTablespace: (state) =>
      Effect.gen(function* () {
        return (yield* take(state, words.tablespace)) === undefined
          ? undefined
          : yield* need(state, names.columnId);
      }),
  };
};
