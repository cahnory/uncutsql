// `Dialect.editStatements` over a SQLite grammar (ADR 0037 Decision 3): the edited statements are
// located by the document's source map and rewritten through the statement codec.
import { Effect } from "effect";

import type { Codec, EncodeError, Parsed, ParseError } from "@uncutsql/codec";
import { statementEditor } from "@uncutsql/core";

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

  return statementEditor({
    dialect: "SQLite",
    encode: statement.encode,
    name: (text) =>
      Effect.map(Effect.option(nameIdentifier.decode({ offset: 0, source: text })), (read) =>
        read._tag === "Some" && read.value.next.offset === text.length
          ? read.value.value
          : undefined,
      ),
    read: (source, start) =>
      Effect.map(statement.decode({ offset: start, source }), (read) => ({
        end: read.next.offset,
        value: read.value,
      })),
    retarget: retargetStatement,
    skipTrivia: skipSqliteTrivia,
    starts: (source) =>
      Effect.map(grammar.schema.decodeWithSourceMap(source), ({ sourceMap }) =>
        sourceMap.map(({ start }) => start),
      ),
  });
};
