// `Dialect.editStatements` over a SQLite grammar (ADR 0037 Decision 3): the edited statements are
// located by the document's source map and rewritten through the statement codec.
import { Effect } from "effect";

import type { Codec, EncodeError, Parsed, ParseError } from "@uncutsql/codec";
import { StatementEditError } from "@uncutsql/core";
import type { StatementEdit } from "@uncutsql/core";

import { skipSqliteTrivia } from "./operators/trivia.ts";
import { retargetStatement } from "./retarget.ts";
import { statementBodyRule } from "./schema-rule.ts";
import type { Statement, StatementMembers } from "./schema-rule.ts";

/** The parts of a SQLite grammar that editing reads. */
export interface EditableGrammar {
  readonly lexical: { readonly names: { readonly nameIdentifier: Codec<string> } };
  readonly schema: {
    readonly decodeWithSourceMap: (
      source: string,
    ) => Effect.Effect<Parsed<readonly unknown[]>, ParseError>;
  };
  readonly statements: object;
}

/** `editStatements` for the statements of `grammar`. */
export const sqliteStatementEditor = (grammar: EditableGrammar) => {
  const statement = statementBodyRule(grammar.statements as StatementMembers) as unknown as Codec<
    Statement,
    EncodeError
  >;
  const { nameIdentifier } = grammar.lexical.names;

  return (
    source: string,
    edits: readonly StatementEdit[],
  ): Effect.Effect<string, EncodeError | ParseError | StatementEditError> =>
    Effect.gen(function* () {
      const { sourceMap } = yield* grammar.schema.decodeWithSourceMap(source);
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
          const next = skipSqliteTrivia(source, end);
          end = source[next] === ";" ? next + 1 : end;
          result = result.slice(0, start) + result.slice(end);
          continue;
        }
        const refuse = (reason: StatementEditError["reason"], message: string) =>
          Effect.fail(new StatementEditError({ message, reason, statement: edit.statement }));
        const target = yield* Effect.option(
          nameIdentifier.decode({ offset: 0, source: edit.target }),
        );
        if (target._tag === "None" || target.value.next.offset !== edit.target.length) {
          return yield* refuse(
            "InvalidTarget",
            `${JSON.stringify(edit.target)} is not one unqualified SQLite name`,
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
};
