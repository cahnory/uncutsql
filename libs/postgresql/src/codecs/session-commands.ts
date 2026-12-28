// `DISCARD`, `LOAD`, `LISTEN`, `UNLISTEN` and `NOTIFY` (ADR 0075 Decision 11), as PostgreSQL 18's
// `DiscardStmt`, `LoadStmt`, `ListenStmt`, `UnlistenStmt` and `NotifyStmt`.
import { Effect } from "effect";

import { encodeError, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { comma, need, statementCodec, take } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

export type DiscardTarget = "ALL" | "PLANS" | "SEQUENCES" | "TEMP";

/** `DISCARD ALL | PLANS | SEQUENCES | TEMP`; `TEMPORARY` is `TEMP`. */
export interface Discard {
  readonly _tag: "Discard";
  readonly target: DiscardTarget;
}

/** `LOAD 'file'`. */
export interface Load {
  readonly _tag: "Load";
  readonly file: string;
}

/** `LISTEN channel`. */
export interface Listen {
  readonly _tag: "Listen";
  /** The channel, folded as an identifier. */
  readonly channel: string;
}

/** `UNLISTEN channel | *`. */
export interface Unlisten {
  readonly _tag: "Unlisten";
  /** Absent for `*`. */
  readonly channel?: string;
}

/** `NOTIFY channel [, 'payload']`, a statement and an action of a rule. */
export interface Notify {
  readonly _tag: "Notify";
  /** The channel, folded as an identifier. */
  readonly channel: string;
  readonly payload?: string;
}

const words = {
  discard: keyword("DISCARD"),
  listen: keyword("LISTEN"),
  load: keyword("LOAD"),
  notify: keyword("NOTIFY"),
  unlisten: keyword("UNLISTEN"),
};

const discardWords = (
  [
    ["ALL", "ALL"],
    ["PLANS", "PLANS"],
    ["SEQUENCES", "SEQUENCES"],
    ["TEMP", "TEMP"],
    ["TEMPORARY", "TEMP"],
  ] as const
).map(([written, target]) => [keyword(written), target] as const);

const star = operator("*");

export const discardRule = (): Codec<Discard> =>
  statementCodec<Discard>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.discard)) === undefined) {
          return yield* Effect.fail(parseError(start, "DISCARD"));
        }
        for (const [word, target] of discardWords) {
          if ((yield* take(state, word)) !== undefined) {
            return { _tag: "Discard" as const, target };
          }
        }
        return yield* rejectAt(state.cursor, "ALL, PLANS, SEQUENCES, TEMPORARY or TEMP");
      }),
    (value) =>
      discardWords.some(([, target]) => target === value.target)
        ? Effect.succeed(`DISCARD ${value.target}`)
        : encodeError("DISCARD takes ALL, PLANS, SEQUENCES or TEMP"),
  );

export const loadRule = (): Codec<Load> =>
  statementCodec<Load>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.load)) === undefined) {
          return yield* Effect.fail(parseError(start, "LOAD"));
        }
        return { _tag: "Load" as const, file: yield* need(state, stringValue) };
      }),
    (value) => Effect.map(stringValue.encode(value.file), (file) => `LOAD ${file}`),
  );

export const listenRule = (names: PostgresNames): Codec<Listen> =>
  statementCodec<Listen>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.listen)) === undefined) {
          return yield* Effect.fail(parseError(start, "LISTEN"));
        }
        return { _tag: "Listen" as const, channel: yield* need(state, names.columnId) };
      }),
    (value) => Effect.map(names.columnId.encode(value.channel), (channel) => `LISTEN ${channel}`),
  );

export const unlistenRule = (names: PostgresNames): Codec<Unlisten> =>
  statementCodec<Unlisten>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.unlisten)) === undefined) {
          return yield* Effect.fail(parseError(start, "UNLISTEN"));
        }
        return (yield* take(state, star)) === undefined
          ? { _tag: "Unlisten" as const, channel: yield* need(state, names.columnId) }
          : { _tag: "Unlisten" as const };
      }),
    (value) =>
      value.channel === undefined
        ? Effect.succeed("UNLISTEN *")
        : Effect.map(names.columnId.encode(value.channel), (channel) => `UNLISTEN ${channel}`),
  );

export const notifyRule = (names: PostgresNames): Codec<Notify> =>
  statementCodec<Notify>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.notify)) === undefined) {
          return yield* Effect.fail(parseError(start, "NOTIFY"));
        }
        const channel = yield* need(state, names.columnId);
        const payload =
          (yield* take(state, comma)) === undefined ? undefined : yield* need(state, stringValue);
        return {
          _tag: "Notify" as const,
          channel,
          ...(payload === undefined ? {} : { payload }),
        };
      }),
    (value) =>
      Effect.gen(function* () {
        const channel = yield* names.columnId.encode(value.channel);
        return value.payload === undefined
          ? `NOTIFY ${channel}`
          : `NOTIFY ${channel}, ${yield* stringValue.encode(value.payload)}`;
      }),
  );
