// The session and transaction statements of ADR 0036 Decision 1 and ADR 0053 Decision 4. They
// keep their optional words, so that formatting writes them back.
import { Effect, Result } from "effect";

import { EncodeError, make, read } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { keywordChoice } from "../operators/keyword-choice.ts";
import { keyword } from "../operators/keyword.ts";
import { punctuation } from "../operators/punctuation.ts";
import type { SqliteLexical } from "./lexical.ts";

/** `BEGIN [DEFERRED | IMMEDIATE | EXCLUSIVE] [TRANSACTION]`. */
export interface Begin {
  readonly _tag: "Begin";
  readonly mode?: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE";
  readonly transaction?: true;
}

/** `COMMIT [TRANSACTION]` or `END [TRANSACTION]`. */
export interface Commit {
  readonly _tag: "Commit";
  readonly keyword: "COMMIT" | "END";
  readonly transaction?: true;
}

/** `ROLLBACK [TRANSACTION] [TO [SAVEPOINT] name]`. */
export interface Rollback {
  readonly _tag: "Rollback";
  readonly to?: { readonly name: string; readonly savepoint?: true };
  readonly transaction?: true;
}

/** `SAVEPOINT name`. */
export interface Savepoint {
  readonly _tag: "Savepoint";
  readonly name: string;
}

/** `RELEASE [SAVEPOINT] name`. */
export interface Release {
  readonly _tag: "Release";
  readonly name: string;
  readonly savepoint?: true;
}

/** `PRAGMA foreign_keys=ON` or `OFF`. */
export interface PragmaForeignKeys {
  readonly _tag: "PragmaForeignKeys";
  readonly value: "ON" | "OFF";
}

export type SessionStatement = Begin | Commit | Rollback | Savepoint | Release | PragmaForeignKeys;

const beginKeyword = keyword("BEGIN");
const modes = keywordChoice(["DEFERRED", "IMMEDIATE", "EXCLUSIVE"]);
const commitKeywords = keywordChoice(["COMMIT", "END"]);
const rollbackKeyword = keyword("ROLLBACK");
const savepointKeyword = keyword("SAVEPOINT");
const releaseKeyword = keyword("RELEASE");
const transactionKeyword = keyword("TRANSACTION");
const toKeyword = keyword("TO");

/** Whether `word` is next, and the cursor after it when it is. */
const accept = <A>(word: Codec<A>, cursor: Cursor) =>
  Effect.map(Effect.result(word.decode(cursor)), (result) =>
    Result.isSuccess(result)
      ? { found: true, next: result.success.next }
      : { found: false, next: cursor },
  );

/** The words that are present, as the statement is written. */
const words = (...items: readonly (string | false | undefined)[]) =>
  items.filter(Boolean).join(" ");

/** `codec`, which fails to write a value of another statement. */
const statement = <A extends SessionStatement>(
  tag: A["_tag"],
  decode: Codec<A>["decode"],
  encode: (value: A) => Effect.Effect<string, EncodeError>,
): Codec<A> =>
  make<A>({
    decode,
    encode: (value) =>
      value._tag === tag
        ? encode(value)
        : Effect.fail(new EncodeError({ message: `Expected a ${tag} statement` })),
  });

export const beginStatement: Codec<Begin> = statement<Begin>(
  "Begin",
  (cursor) =>
    Effect.gen(function* () {
      const { next } = yield* beginKeyword.decode(cursor);
      const mode = yield* Effect.result(modes.decode(next));
      const transaction = yield* accept(
        transactionKeyword,
        Result.isSuccess(mode) ? mode.success.next : next,
      );
      return read<Begin>(
        {
          _tag: "Begin",
          ...(Result.isSuccess(mode) ? { mode: mode.success.value } : {}),
          ...(transaction.found ? { transaction: true } : {}),
        },
        transaction.next,
      );
    }),
  ({ mode, transaction }) => Effect.succeed(words("BEGIN", mode, transaction && "TRANSACTION")),
);

/** Reads `COMMIT` and `END`, so the statement members of both keywords share it. */
export const commitStatement: Codec<Commit> = statement<Commit>(
  "Commit",
  (cursor) =>
    Effect.gen(function* () {
      const written = yield* commitKeywords.decode(cursor);
      const transaction = yield* accept(transactionKeyword, written.next);
      return read<Commit>(
        {
          _tag: "Commit",
          keyword: written.value,
          ...(transaction.found ? { transaction: true } : {}),
        },
        transaction.next,
      );
    }),
  (value) => Effect.succeed(words(value.keyword, value.transaction && "TRANSACTION")),
);

/** Builds `ROLLBACK`, `SAVEPOINT` and `RELEASE`, over the names of `lexical`. */
export const savepointStatementRules = ({
  names: { nameIdentifier },
}: SqliteLexical): {
  readonly release: Codec<Release>;
  readonly rollback: Codec<Rollback>;
  readonly savepoint: Codec<Savepoint>;
} => ({
  release: statement<Release>(
    "Release",
    (cursor) =>
      Effect.gen(function* () {
        const savepoint = yield* accept(
          savepointKeyword,
          (yield* releaseKeyword.decode(cursor)).next,
        );
        const name = yield* nameIdentifier.decode(savepoint.next);
        return read<Release>(
          { _tag: "Release", name: name.value, ...(savepoint.found ? { savepoint: true } : {}) },
          name.next,
          name.nodes,
        );
      }),
    (value) =>
      Effect.map(nameIdentifier.encode(value.name), (name) =>
        words("RELEASE", value.savepoint && "SAVEPOINT", name),
      ),
  ),
  rollback: statement<Rollback>(
    "Rollback",
    (cursor) =>
      Effect.gen(function* () {
        const transaction = yield* accept(
          transactionKeyword,
          (yield* rollbackKeyword.decode(cursor)).next,
        );
        const base: Rollback = {
          _tag: "Rollback",
          ...(transaction.found ? { transaction: true } : {}),
        };
        const to = yield* accept(toKeyword, transaction.next);
        if (!to.found) {
          return read(base, to.next);
        }
        const savepoint = yield* accept(savepointKeyword, to.next);
        const name = yield* nameIdentifier.decode(savepoint.next);
        return read<Rollback>(
          {
            ...base,
            to: { name: name.value, ...(savepoint.found ? { savepoint: true } : {}) },
          },
          name.next,
          name.nodes,
        );
      }),
    ({ to, transaction }) => {
      const head = words("ROLLBACK", transaction && "TRANSACTION");
      return to === undefined
        ? Effect.succeed(head)
        : Effect.map(nameIdentifier.encode(to.name), (name) =>
            words(head, "TO", to.savepoint && "SAVEPOINT", name),
          );
    },
  ),
  savepoint: statement<Savepoint>(
    "Savepoint",
    (cursor) =>
      Effect.gen(function* () {
        const name = yield* nameIdentifier.decode((yield* savepointKeyword.decode(cursor)).next);
        return read<Savepoint>({ _tag: "Savepoint", name: name.value }, name.next, name.nodes);
      }),
    (value) => Effect.map(nameIdentifier.encode(value.name), (name) => `SAVEPOINT ${name}`),
  ),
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
