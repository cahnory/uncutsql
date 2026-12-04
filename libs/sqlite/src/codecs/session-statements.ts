// The session and transaction statements of ADR 0036 Decision 1. They have no structural effect.
import { Effect, Result } from "effect";

import { EncodeError, make, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../operators/keyword-choice.ts";
import { keyword } from "../operators/keyword.ts";
import { punctuation } from "../operators/punctuation.ts";

/** `BEGIN` or `BEGIN IMMEDIATE`. */
export interface Begin {
  readonly _tag: "Begin";
  readonly mode?: "IMMEDIATE";
}

/** `COMMIT`. */
export interface Commit {
  readonly _tag: "Commit";
}

/** `PRAGMA foreign_keys=ON` or `OFF`. */
export interface PragmaForeignKeys {
  readonly _tag: "PragmaForeignKeys";
  readonly value: "ON" | "OFF";
}

export type SessionStatement = Begin | Commit | PragmaForeignKeys;

const beginKeyword = keyword("BEGIN");
const immediate = keyword("IMMEDIATE");

export const beginStatement: Codec<Begin> = make<Begin>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const { next } = yield* beginKeyword.decode(cursor);
      const mode = yield* Effect.result(immediate.decode(next));
      return Result.isSuccess(mode)
        ? read<Begin>({ _tag: "Begin", mode: "IMMEDIATE" }, mode.success.next)
        : read<Begin>({ _tag: "Begin" }, next);
    }),
  encode: (value) =>
    value._tag === "Begin" && (value.mode === undefined || value.mode === "IMMEDIATE")
      ? Effect.succeed(value.mode === undefined ? "BEGIN" : "BEGIN IMMEDIATE")
      : Effect.fail(new EncodeError({ message: "Expected BEGIN or BEGIN IMMEDIATE" })),
});

const commitKeyword = keyword("COMMIT");

export const commitStatement: Codec<Commit> = make<Commit>({
  decode: (cursor) =>
    Effect.map(commitKeyword.decode(cursor), ({ next }) => read<Commit>({ _tag: "Commit" }, next)),
  encode: (value) =>
    value._tag === "Commit"
      ? Effect.succeed("COMMIT")
      : Effect.fail(new EncodeError({ message: "Expected COMMIT" })),
});

const pragmaKeyword = keyword("PRAGMA");
const foreignKeys = keyword("FOREIGN_KEYS");
const equals = punctuation("=");
const onOff = keywordChoice(["ON", "OFF"]);

export const pragmaForeignKeysStatement: Codec<PragmaForeignKeys> = make<PragmaForeignKeys>({
  decode: (cursor) =>
    Effect.gen(function* () {
      let { next } = yield* pragmaKeyword.decode(cursor);
      next = (yield* foreignKeys.decode(next)).next;
      next = (yield* equals.decode(next)).next;
      const value = yield* onOff.decode(next);
      return read<PragmaForeignKeys>({ _tag: "PragmaForeignKeys", value: value.value }, value.next);
    }),
  encode: (value) =>
    value._tag === "PragmaForeignKeys" && (value.value === "ON" || value.value === "OFF")
      ? Effect.succeed(`PRAGMA foreign_keys=${value.value}`)
      : Effect.fail(new EncodeError({ message: "Expected PRAGMA foreign_keys=ON or OFF" })),
});
