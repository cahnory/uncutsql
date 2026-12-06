// `Dialect.editStatements` for PostgreSQL (ADR 0037 Decision 3): the edited statements are located
// by the document's source map and rewritten through the statement codec.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { statementEditor } from "@uncutsql/core";

import { identifier } from "./codecs/lexical.ts";
import { grammar } from "./grammar.ts";
import { skipPostgresTrivia } from "./lexer/trivia.ts";
import { retargetStatement } from "./model/retarget.ts";
import { trivia } from "./tokens.ts";

const schemaDocument = document(grammar.schema, trivia);

export const editStatements = statementEditor({
  dialect: "PostgreSQL",
  encode: grammar.statement.encode,
  name: (text) =>
    Effect.map(Effect.option(identifier.decode({ offset: 0, source: text })), (read) =>
      read._tag === "Some" && read.value.next.offset === text.length ? read.value.value : undefined,
    ),
  read: (source, start) =>
    Effect.map(grammar.statement.decode({ offset: start, source }), (read) => ({
      end: read.next.offset,
      value: read.value,
    })),
  retarget: retargetStatement,
  skipTrivia: skipPostgresTrivia,
  starts: (source) =>
    Effect.map(schemaDocument.decodeWithSourceMap(source), ({ sourceMap }) =>
      sourceMap.map(({ start }) => start),
    ),
});
