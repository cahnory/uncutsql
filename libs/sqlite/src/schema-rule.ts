import { Effect } from "effect";

import { followedBy, make, optional, parseError, read, repeat } from "@uncutsql/codec";
import type { Codec, SourceNode } from "@uncutsql/codec";

import { createIndexBodyRule } from "./codecs/create-index/create-index-rule.ts";
import type { CreateIndex } from "./codecs/create-index/create-index-rule.ts";
import { createTableAsRule } from "./codecs/create-table-as/create-table-as-rule.ts";
import type { CreateTableAsDefinition } from "./codecs/create-table-as/create-table-as-rule.ts";
import type { CreateTableStatement } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import { createTriggerBodyRule } from "./codecs/create-trigger/create-trigger-rule.ts";
import type { CreateTrigger } from "./codecs/create-trigger/create-trigger-rule.ts";
import { triggerActionRule } from "./codecs/create-trigger/trigger-action-rule.ts";
import { createViewBodyRule } from "./codecs/create-view/create-view-rule.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type { ResultColumnContext } from "./codecs/query/result-column.ts";
import type { Query } from "./codecs/query/types.ts";
import { keywordChoice } from "./operators/keyword-choice.ts";
import { keyword } from "./operators/keyword.ts";
import { terminator } from "./operators/terminator.ts";
import { trivia } from "./operators/trivia.ts";

/**
 * Supported schema statements, in source order. `CreateTableBody` is the
 * statement read after `CREATE TABLE`. Extend this union with further DDL.
 */
export type Statement<CreateTableBody = CreateTableStatement> =
  | CreateTableBody
  | CreateIndex
  | CreateView
  | CreateTrigger;

/**
 * The SQLite statements that a grammar does not yet derive: CREATE TABLE AS,
 * INDEX, VIEW and TRIGGER read SQLite expressions and queries.
 */
export interface SqliteSchemaStatements {
  readonly createIndexBody: Codec<CreateIndex>;
  readonly createTableAs: Codec<CreateTableAsDefinition>;
  readonly createTriggerBody: Codec<CreateTrigger>;
  readonly createViewBody: Codec<CreateView>;
}

/** The SQLite expression and queries that {@link sqliteSchemaStatements} reads. */
export interface SqliteStatementSources {
  readonly expression: Codec<Expression>;
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query>>>;
}

/** Builds the SQLite statements over a SQLite expression and its queries. */
export const sqliteSchemaStatements = ({
  expression,
  queries,
}: SqliteStatementSources): SqliteSchemaStatements => ({
  createIndexBody: createIndexBodyRule(expression),
  createTableAs: createTableAsRule(queries.schema),
  createTriggerBody: createTriggerBodyRule(
    expression,
    triggerActionRule({ expression, select: queries.result }),
  ),
  createViewBody: createViewBodyRule(queries.schema),
});

/** The rules a schema statement is built from. */
export interface StatementRules<CreateTableBody, E = never, R = never> {
  readonly createTable: Codec<CreateTableBody, E, R>;
  readonly statements: SqliteSchemaStatements;
}

/** A schema statement: tagged. */
type AnyStatement = { readonly _tag: string };

const isTagged =
  <const Tag extends string, A extends AnyStatement & { readonly _tag: Tag }>(tag: Tag) =>
  (value: AnyStatement): value is A =>
    value._tag === tag;
const isIndex = isTagged<"CreateIndex", CreateIndex>("CreateIndex");
const isTrigger = isTagged<"CreateTrigger", CreateTrigger>("CreateTrigger");
const isView = isTagged<"CreateView", CreateView>("CreateView");

/**
 * Builds a schema statement without terminator. The CREATE TABLE body must not
 * read the tags of the other statements.
 */
export const statementBodyRule = <CreateTableBody extends AnyStatement, E = never, R = never>({
  createTable,
  statements,
}: StatementRules<CreateTableBody, E, R>): Codec<Statement<CreateTableBody>, E, R> =>
  make<Statement<CreateTableBody>, E, R>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = yield* keyword("CREATE").decode(cursor);
        const modifier = yield* optional(keywordChoice(["UNIQUE", "TEMP", "TEMPORARY"])).decode(
          start.next,
        );
        const kind = yield* keywordChoice(["TABLE", "INDEX", "VIEW", "TRIGGER"]).decode(
          modifier.next,
        );
        if (kind.value === "TRIGGER") {
          return yield* statements.createTriggerBody.decode(cursor);
        }
        if (kind.value === "VIEW") {
          return yield* statements.createViewBody.decode(cursor);
        }
        if (kind.value === "INDEX") {
          return yield* statements.createIndexBody.decode(cursor);
        }
        return yield* createTable.decode(cursor);
      }),
    encode: (value) => {
      if (isIndex(value)) {
        return statements.createIndexBody.encode(value);
      }
      if (isTrigger(value)) {
        return statements.createTriggerBody.encode(value);
      }
      if (isView(value)) {
        return statements.createViewBody.encode(value);
      }
      return createTable.encode(value);
    },
  });

/**
 * Builds a schema file: statements separated by semicolons. SQLite permits
 * empty statements and a final statement without a semicolon.
 */
export const schemaGrammarRule = <A extends AnyStatement, E = never, R = never>(
  statementBody: Codec<A, E, R>,
): Codec<readonly A[], E, R> => {
  const statementList = repeat(followedBy(statementBody, terminator), { join: "\n" });
  return make<readonly A[], E, R>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let next = (yield* trivia.decode(cursor)).next;
        const statements: A[] = [];
        const nodes: SourceNode[] = [];
        while (next.offset < next.source.length) {
          if (next.source[next.offset] === ";") {
            next = (yield* trivia.decode({ ...next, offset: next.offset + 1 })).next;
            continue;
          }
          const start = next.offset;
          const statement = yield* statementBody.decode(next);
          next = (yield* trivia.decode(statement.next)).next;
          statements.push(statement.value);
          if (next.offset < next.source.length) {
            if (next.source[next.offset] !== ";") {
              return yield* Effect.fail(parseError(next, '";" between statements', true));
            }
            next = { ...next, offset: next.offset + 1 };
          }
          nodes.push({
            children: statement.nodes,
            end: next.offset,
            kind: statement.value._tag,
            start,
          });
          next = (yield* trivia.decode(next)).next;
        }
        return read(statements, next, nodes);
      }),
    encode: statementList.encode,
  });
};
