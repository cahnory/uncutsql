// `Dialect.editStatements` for PostgreSQL (ADR 0037 Decision 3): the edited statements are located
// by the document's source map and rewritten through the statement codec.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import { StatementEditError } from "@uncutsql/core";
import type { StatementEdit } from "@uncutsql/core";

import { identifier } from "./codecs/lexical.ts";
import { grammar } from "./grammar.ts";
import { skipPostgresTrivia } from "./lexer/trivia.ts";
import { retargetStatement } from "./model/retarget.ts";
import { trivia } from "./tokens.ts";

const schemaDocument = document(grammar.schema, trivia);

export const editStatements = (
  source: string,
  edits: readonly StatementEdit[],
): Effect.Effect<string, EncodeError | ParseError | StatementEditError> =>
  Effect.gen(function* () {
    const { statement } = grammar;
    const { sourceMap } = yield* schemaDocument.decodeWithSourceMap(source);
    const seen = new Set<number>();
    for (const { statement: index } of edits) {
      const refuse = (reason: StatementEditError["reason"], message: string) =>
        Effect.fail(new StatementEditError({ message, reason, statement: index }));
      if (!Number.isInteger(index) || index < 0 || index >= sourceMap.length) {
        return yield* refuse(
          "OutOfRange",
          `There is no statement at index ${index}: the source has ${sourceMap.length}`,
        );
      }
      if (seen.has(index)) {
        return yield* refuse("DuplicateEdit", `Statement ${index + 1} is edited twice`);
      }
      seen.add(index);
    }
    let result = source;
    // From the end, so that the offsets of the earlier statements stay valid.
    for (const edit of edits.toSorted((a, b) => b.statement - a.statement)) {
      const { start } = sourceMap[edit.statement]!;
      const read = yield* statement.decode({ offset: start, source });
      let end = read.next.offset;
      if (edit.action === "skip") {
        const next = skipPostgresTrivia(source, end);
        end = source[next] === ";" ? next + 1 : end;
        result = result.slice(0, start) + result.slice(end);
        continue;
      }
      const refuse = (reason: StatementEditError["reason"], message: string) =>
        Effect.fail(new StatementEditError({ message, reason, statement: edit.statement }));
      const target = yield* Effect.option(identifier.decode({ offset: 0, source: edit.target }));
      if (target._tag === "None" || target.value.next.offset !== edit.target.length) {
        return yield* refuse(
          "InvalidTarget",
          `${JSON.stringify(edit.target)} is not one unqualified PostgreSQL name`,
        );
      }
      const next = retargetStatement(read.value, edit.diagnostic, target.value.value);
      if (next === undefined || JSON.stringify(next) === JSON.stringify(read.value)) {
        return yield* refuse(
          "UnsupportedRetarget",
          `Retargeting statement ${edit.statement + 1} for ${edit.diagnostic.code} is not supported yet`,
        );
      }
      const text = yield* statement.encode(next);
      result = result.slice(0, start) + text + result.slice(end);
    }
    return result;
  });
