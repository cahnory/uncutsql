import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import type { Cursor, ParseError, Read, Refusal } from "@uncutsql/codec";

/** A form of a choice: its decoder and, when it has one, its refusal. */
export interface RefusingForm {
  readonly decode?: ((cursor: Cursor) => Effect.Effect<Read<unknown>, unknown>) | undefined;
  readonly refuse?: Refusal;
}

const failure = (error: unknown) =>
  error instanceof Object && "offset" in error && "committed" in error && "message" in error
    ? { committed: error.committed, message: error.message, offset: error.offset }
    : error;

/** What `source` is tried behind: nothing, spaces, and a comment, as a choice meets it. */
const prefixes = ["", "  ", "/* c */ "];

/**
 * Checks the refusals of a dialect's `forms` (see `Codec.refuse`). Every form with a decoder has a
 * refusal unless `unrefused` names it, every refusal refuses at least one of `sources`, and where
 * a refusal refuses, decoding fails with the same offset, message and commitment.
 */
export const refusalConformance = (
  forms: Readonly<Record<string, RefusingForm>>,
  sources: readonly string[],
  unrefused: readonly string[] = [],
): void => {
  for (const [name, form] of Object.entries(forms)) {
    const { decode, refuse } = form;
    if (decode === undefined) {
      continue;
    }
    assert.equal(refuse !== undefined, !unrefused.includes(name), `${name} has a refusal`);
    if (refuse === undefined) {
      continue;
    }
    let refusals = 0;
    for (const source of sources) {
      for (const prefix of prefixes) {
        const cursor: Cursor = { offset: 0, source: prefix + source };
        const refused: ParseError | undefined = refuse(cursor);
        if (refused === undefined) {
          continue;
        }
        refusals++;
        const decoded: Result.Result<Read<unknown>, unknown> = Effect.runSync(
          Effect.result(decode(cursor)),
        );
        const shown = `${name} at ${JSON.stringify(cursor.source)}`;
        assert.ok(Result.isFailure(decoded), `${shown}: refused, but decoding reads it`);
        assert.deepEqual(failure(decoded.failure), failure(refused), shown);
      }
    }
    assert.ok(refusals > 0, `${name} refuses none of the sources`);
  }
};
