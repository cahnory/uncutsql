import { Effect } from "effect";

import { attempt, document, make } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";
import type {
  DatabaseSchema,
  DataStatementUse,
  SchemaDiffError,
  StatementFlow,
} from "@uncutsql/core";

import { deleteRule, insertRule, truncateRule } from "./codecs/data-statements.ts";
import type { DataStatement } from "./codecs/data-statements.ts";
import { mysqlNames, mysqlTokens } from "./codecs/lexical.ts";
import { schemaRule } from "./codecs/schema.ts";
import type { Statement } from "./codecs/schema.ts";
import { mysqlSyntax } from "./codecs/syntax.ts";
import { replayDataSchema } from "./database.ts";
import type { MysqlDataHandler, ReplayOptions } from "./database.ts";
import { combineDocuments, statementLocation } from "./documents.ts";
import { grammar } from "./grammar.ts";
import { copyLexicon, mysqlLexicon } from "./lexer/lexicon.ts";
import { copyTrivia, mysqlTrivia } from "./lexer/trivia.ts";
import {
  refuseUnknownTag,
  resolveDelete,
  resolveInsert,
  resolveTruncate,
} from "./model/data-resolution.ts";
import type { DataStatementFacts } from "./model/data-resolution.ts";

/**
 * Internal (MYF-05 restricted slice), not re-exported by the package index: the direct-source
 * composition root of the internal data replay. It builds the default lexical codecs exactly as
 * `assembleMysqlGrammar` does, attempts the internal TRUNCATE, DELETE and INSERT codecs in that
 * order and delegates every other statement from the original cursor to the unchanged public
 * grammar, so a document without data statements parses exactly as the public grammar parses it.
 * The walk of `database.ts` resolves each data statement through the walk's own target check;
 * flows and uses are buffered and returned only when the whole replay succeeds, so a later
 * failure discards all of them. This is partial data-flows-only output, not the ADR 0048 public
 * one-flow-per-statement contract; a later public integration must move the factory into
 * `assembleMysqlGrammar`, not done here.
 */

const tokens = mysqlTokens(copyTrivia(mysqlTrivia));
const syntax = mysqlSyntax(tokens);
const names = mysqlNames(copyLexicon(mysqlLexicon), tokens);
const truncate = truncateRule({ names, syntax });
const remove = deleteRule({ names, syntax });
const insert = insertRule({ names, syntax });

/**
 * The internal statement codec: TRUNCATE, then DELETE, then INSERT, then the public statement
 * from the original cursor on an uncommitted non-match; a committed data error propagates and
 * never falls back, so a filtered delete or an unsupported insert never parses as a prefix. The
 * encoder writes a data statement canonically and delegates every old tag to the public encoder.
 */
export const dataStatement: Codec<Statement | DataStatement> = make<Statement | DataStatement>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const truncated = yield* attempt(truncate, cursor);
      if (truncated !== undefined) {
        return truncated;
      }
      const deleted = yield* attempt(remove, cursor);
      if (deleted !== undefined) {
        return deleted;
      }
      const inserted = yield* attempt(insert, cursor);
      if (inserted !== undefined) {
        return inserted;
      }
      return yield* grammar.statement.decode(cursor);
    }),
  encode: (value) => {
    if (value._tag === "Truncate") {
      return truncate.encode(value);
    }
    if (value._tag === "Delete") {
      return remove.encode(value);
    }
    if (value._tag === "Insert") {
      return insert.encode(value);
    }
    return grammar.statement.encode(value);
  },
});

/** The internal schema document codec, shared by the replay and its tests. */
export const dataSchema: Codec<readonly (Statement | DataStatement)[]> = schemaRule(
  dataStatement,
  tokens.trivia,
);

/** One buffered data statement, before its canonical print is encoded on success. */
interface Buffered {
  readonly facts: DataStatementFacts;
  readonly statement: DataStatement;
}

/** The result of one successful internal replay: the proven schema and the buffered data output. */
export interface MysqlDataReplay {
  readonly flows: readonly StatementFlow[];
  readonly schema: DatabaseSchema;
  readonly uses: readonly DataStatementUse[];
}

/**
 * Replays one combined statement array through the internal data replay. Each data statement is
 * resolved by the walk's own resolution (`model/data-resolution.ts`); a tag outside the old union
 * and the data tags fails closed through the same handler. The buffered flows and uses are
 * returned only when the whole walk succeeds and every canonical print encodes, so any failure —
 * a later DDL statement included — discards all of them atomically. No flow or use is emitted for
 * a failed replay. Exported module-internally so a hand-built statement array, an unknown tag
 * included, is driven through the same handler dispatch the source replay uses; not re-exported
 * by the package index. The options are narrowed to the external seed, and `replayDataSchema`
 * copies a fresh externals-only object before the walk, so a full `ReplayOptions` variable —
 * structurally assignable to the narrowed type — cannot make a public callback fire at runtime.
 */
export const replayDataStatements = (
  statements: readonly (Statement | DataStatement)[],
  options: Pick<ReplayOptions, "externals"> = {},
): Effect.Effect<MysqlDataReplay, SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    const buffered: Buffered[] = [];
    const handler: MysqlDataHandler = (statement, at, context) => {
      const location = statementLocation(statements, at);
      if (statement._tag === "Truncate") {
        const facts = resolveTruncate(statement, location, context);
        if (facts !== undefined) {
          buffered.push({ facts, statement });
        }
        return;
      }
      if (statement._tag === "Delete") {
        const facts = resolveDelete(statement, location, context);
        if (facts !== undefined) {
          buffered.push({ facts, statement });
        }
        return;
      }
      if (statement._tag === "Insert") {
        const facts = resolveInsert(statement, location, context);
        if (facts !== undefined) {
          buffered.push({ facts, statement });
        }
        return;
      }
      // The walk calls the handler for a data statement and for any tag outside the old union and
      // the internal data tags.
      refuseUnknownTag(statement._tag, context);
    };
    const schema = yield* replayDataSchema(statements, handler, "after", options);
    const uses = yield* Effect.forEach(buffered, (item) =>
      Effect.map(dataStatement.encode(item.statement), (print) => ({ ...item.facts.use, print })),
    );
    return {
      flows: buffered.map((item) => item.facts.flow),
      schema,
      uses,
    };
  });

/**
 * Replays one or more source documents, combined in order, through the internal data replay: each
 * source is decoded with the internal schema codec and the combined statements are replayed by
 * `replayDataStatements`, in source order.
 */
export const replayData = (
  sources: readonly string[],
  options: Pick<ReplayOptions, "externals"> = {},
): Effect.Effect<MysqlDataReplay, ParseError | SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    const schemaDocument = document(dataSchema, tokens.trivia);
    const parts = yield* Effect.forEach(sources, (source) => schemaDocument.decode(source));
    return yield* replayDataStatements(combineDocuments(parts), options);
  });
