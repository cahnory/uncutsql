// `Dialect.editStatements` for PostgreSQL (ADR 0037 Decision 3): the edited statements are located
// by the document's source map and rewritten through the statement codec. `carryStatements` (ADR
// 0050 Decision 1) delimits them the same way.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import { statementCarrier, statementEditor } from "@uncutsql/core";
import type { StatementEditing } from "@uncutsql/core";

import { identifier } from "./codecs/lexical.ts";
import type { Statement } from "./codecs/schema.ts";
import { grammar } from "./grammar.ts";
import { skipPostgresTrivia } from "./lexer/trivia.ts";
import { fillPoint } from "./migration/phases.ts";
import { retargetStatement } from "./model/retarget.ts";
import { trivia } from "./tokens.ts";

const schemaDocument = document(grammar.schema, trivia);

const editing: StatementEditing<Statement, ParseError | EncodeError, EncodeError> = {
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
};

export const editStatements = statementEditor(editing);

export const carryStatements = statementCarrier(editing, fillPoint);
