// The session and transaction statements of ADR 0036 Decision 1 and ADR 0053 Decision 4. They
// keep their optional words, so that formatting writes them back.
import { Effect, Result } from "effect";

import { EncodeError, make, read, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { keywordChoice } from "../operators/keyword-choice.ts";
import { keyword } from "../operators/keyword.ts";
import { punctuation } from "../operators/punctuation.ts";
import type { SqliteLexical } from "./lexical.ts";
import { numericLiteral } from "./numeric-literal.ts";
import type { NumericLiteral } from "./numeric-literal.ts";
import { signedNumber } from "./signed-number.ts";
import type { SignedNumber } from "./signed-number.ts";
import { stringLiteral } from "./string-literal.ts";
import type { StringLiteral } from "./string-literal.ts";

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

/** A name or keyword as a pragma value, such as `ON`, `WAL` or `DELETE`. */
export interface PragmaName {
  readonly _tag: "PragmaName";
  readonly value: string;
}

export type PragmaValue = NumericLiteral | SignedNumber | StringLiteral | PragmaName;

/** `PRAGMA [schema.]name`, `… = value` or `…(value)`. */
export interface Pragma {
  readonly _tag: "Pragma";
  readonly name: string;
  readonly schema?: string;
  readonly value?: { readonly form: "=" | "()"; readonly value: PragmaValue };
}

export type SessionStatement = Begin | Commit | Rollback | Savepoint | Release | Pragma;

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
const dot = punctuation(".");
// SQLite reads `==` as `=`; the longer token is tried first.
const doubleEquals = punctuation("==");
const equals = punctuation("=");
const open = punctuation("(");
const close = punctuation(")");

/** Builds `PRAGMA`, over the names of `lexical`. Any pragma name is read (ADR 0053 Decision 2). */
export const pragmaStatementRule = ({
  names: { bareName, pragmaValueName },
}: SqliteLexical): Codec<Pragma> => {
  const pragmaValue: Codec<PragmaValue> = taggedUnion({
    NumericLiteral: numericLiteral,
    UnaryExpression: signedNumber,
    // Before names, which also read string tokens.
    StringLiteral: stringLiteral,
    PragmaName: transform(pragmaValueName, {
      decode: (value): PragmaName => ({ _tag: "PragmaName", value }),
      encode: (name: PragmaName) => name.value,
    }),
  });
  return statement<Pragma>(
    "Pragma",
    (cursor) =>
      Effect.gen(function* () {
        let name = yield* bareName.decode((yield* pragmaKeyword.decode(cursor)).next);
        let schema: string | undefined;
        const nodes = [...name.nodes];
        const qualified = yield* accept(dot, name.next);
        if (qualified.found) {
          schema = name.value;
          name = yield* bareName.decode(qualified.next);
          nodes.push(...name.nodes);
        }
        const base: Pragma = {
          _tag: "Pragma",
          name: name.value,
          ...(schema === undefined ? {} : { schema }),
        };
        const doubled = yield* accept(doubleEquals, name.next);
        const assigned = doubled.found ? doubled : yield* accept(equals, name.next);
        const called = assigned.found ? assigned : yield* accept(open, name.next);
        if (!called.found) {
          return read(base, name.next, nodes);
        }
        const value = yield* pragmaValue.decode(called.next);
        const next = assigned.found ? value.next : (yield* close.decode(value.next)).next;
        nodes.push(...value.nodes);
        return read<Pragma>(
          { ...base, value: { form: assigned.found ? "=" : "()", value: value.value } },
          next,
          nodes,
        );
      }),
    ({ name, schema, value }) =>
      Effect.gen(function* () {
        const prefix = schema === undefined ? "" : `${yield* bareName.encode(schema)}.`;
        const head = `PRAGMA ${prefix}${yield* bareName.encode(name)}`;
        if (value === undefined) {
          return head;
        }
        const written = yield* pragmaValue.encode(value.value);
        return value.form === "=" ? `${head}=${written}` : `${head}(${written})`;
      }),
  );
};
