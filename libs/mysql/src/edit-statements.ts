// `Dialect.editStatements` for MySQL (ADR 0037 Decision 3): the edited statements are located by
// the document's source map and rewritten through the statement codec. `carryStatements` (ADR
// 0050 Decision 1) delimits them the same way. MySQL generates no temporary table in this slice,
// so `intoTargetOf` stays undefined.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";
import { fillPoint, statementCarrier, statementEditor } from "@uncutsql/core";
import type { StatementEditing } from "@uncutsql/core";

import type { Statement } from "./codecs/schema.ts";
import { grammar, schema } from "./grammar.ts";
import { retargetStatement } from "./model/retarget.ts";
import { skipMysqlTrivia, trivia } from "./tokens.ts";

/** The schema document with trivia: the source map locates each statement's first token. */
const schemaDocument = document(schema, trivia);

const editing: StatementEditing<Statement, ParseError, EncodeError> = {
  dialect: "MySQL",
  encode: grammar.statement.encode,
  name: (text) =>
    Effect.map(Effect.option(grammar.identifier.decode({ offset: 0, source: text })), (read) =>
      read._tag === "Some" && read.value.next.offset === text.length ? read.value.value : undefined,
    ),
  read: (source, start) =>
    Effect.map(grammar.statement.decode({ offset: start, source }), (read) => ({
      end: read.next.offset,
      value: read.value,
    })),
  retarget: retargetStatement,
  skipTrivia: skipMysqlTrivia,
  starts: (source) =>
    Effect.map(schemaDocument.decodeWithSourceMap(source), ({ sourceMap }) =>
      sourceMap.map(({ start }) => start),
    ),
};

export const editStatements = statementEditor(editing);

export const carryStatements = statementCarrier(editing, fillPoint);
