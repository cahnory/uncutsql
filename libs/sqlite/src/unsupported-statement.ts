import { ParseError } from "@uncutsql/codec";
import type { Cursor } from "@uncutsql/codec";

type Fields = ConstructorParameters<typeof ParseError>[0];

/** The parse error of a statement that the grammar does not read (ADR 0036 Decision 1). */
class UnsupportedStatementError extends ParseError {
  readonly #fields: Fields;
  readonly #subject: string;

  constructor(fields: Fields, subject: string) {
    super(fields);
    this.#fields = fields;
    this.#subject = subject;
  }

  override get message(): string {
    return `${this.#subject} at ${this.line}:${this.column} is not supported yet`;
  }

  override with(fields: Partial<Omit<Fields, "source">>): ParseError {
    return new UnsupportedStatementError({ ...this.#fields, ...fields }, this.#subject);
  }
}

/** A committed error at the statement that starts at `cursor`, whose first word is `word`. */
export const unsupportedStatement = (
  cursor: Cursor,
  word: string,
  expected: readonly string[],
): ParseError =>
  new UnsupportedStatementError(
    { committed: true, expected, offset: cursor.offset, source: cursor.source },
    `The ${word} statement`,
  );
