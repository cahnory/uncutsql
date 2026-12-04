import { Effect } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { peek } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import type { MysqlSyntax } from "./syntax.ts";

type ParseErrorFields = ConstructorParameters<typeof ParseError>[0];

/** The parse error of a statement or form that the grammar does not read (ADR 0036 Decision 1). */
class UnsupportedStatementError extends ParseError {
  readonly #fields: ParseErrorFields;
  readonly #subject: string;

  constructor(fields: ParseErrorFields, subject: string) {
    super(fields);
    this.#fields = fields;
    this.#subject = subject;
  }

  override get message(): string {
    return `${this.#subject} at ${this.line}:${this.column} is not supported yet`;
  }

  override with(fields: Partial<Omit<ParseErrorFields, "source">>): ParseError {
    return new UnsupportedStatementError({ ...this.#fields, ...fields }, this.#subject);
  }
}

/** A committed error at `cursor`: `<subject> at <line>:<column> is not supported yet`. */
export const notSupportedYet = (cursor: Cursor, subject: string): ParseError =>
  new UnsupportedStatementError(
    {
      committed: true,
      expected: ["supported syntax"],
      offset: cursor.offset,
      source: cursor.source,
    },
    subject,
  );

/** A form that is refused, by the codec that detects it and its name in the message. */
export type Unread = readonly [Codec<void>, string];

/** Fails with `notSupportedYet` when one of `forms` starts at the reader. */
export const refuseUnread = (
  syntax: MysqlSyntax,
  state: Reader,
  forms: readonly Unread[],
): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, what] of forms) {
      if (yield* peek(state, codec)) {
        const { next } = yield* syntax.trivia.decode(state.cursor);
        return yield* Effect.fail(notSupportedYet(next, what));
      }
    }
  });
