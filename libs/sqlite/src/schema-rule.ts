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
import type { Expression, ExpressionNode } from "./codecs/expression/types.ts";
import type { SqliteLexical } from "./codecs/lexical.ts";
import type { ResultColumnContext } from "./codecs/query/result-column.ts";
import type { Query } from "./codecs/query/types.ts";
import { keywordChoice } from "./operators/keyword-choice.ts";
import { keyword } from "./operators/keyword.ts";
import { terminator } from "./operators/terminator.ts";
import { trivia } from "./operators/trivia.ts";

/**
 * Supported schema statements, in source order. `CreateTableBody` is the
 * statement read after `CREATE TABLE`, and `Self` the expression type of the
 * other statements. Extend this union with further DDL.
 */
export type Statement<
  CreateTableBody = CreateTableStatement,
  Self extends ExpressionNode = Expression,
> = CreateTableBody | CreateIndex<Self> | CreateView<Self> | CreateTrigger<Self>;

/**
 * The SQLite statements other than CREATE TABLE with explicit columns: CREATE
 * TABLE AS, INDEX, VIEW and TRIGGER, over the expression type `Self`.
 */
export interface SqliteSchemaStatements<Self extends ExpressionNode = Expression> {
  readonly createIndexBody: Codec<CreateIndex<Self>>;
  readonly createTableAs: Codec<CreateTableAsDefinition<Self>>;
  readonly createTriggerBody: Codec<CreateTrigger<Self>>;
  readonly createViewBody: Codec<CreateView<Self>>;
}

/**
 * The expression, queries and lexical record that
 * {@link sqliteSchemaStatements} reads. A grammar is one.
 */
export interface SqliteStatementSources<Self extends ExpressionNode = Expression> {
  readonly expression: Codec<Self>;
  /** The names, table references and CREATE headers of the statements. */
  readonly lexical: SqliteLexical;
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query<Self>>>>;
}

/** Builds the SQLite statements over a grammar's expression, queries and lexical record. */
export const sqliteSchemaStatements = <Self extends ExpressionNode>({
  expression,
  lexical,
  queries,
}: SqliteStatementSources<Self>): SqliteSchemaStatements<Self> => ({
  createIndexBody: createIndexBodyRule(expression, lexical),
  createTableAs: createTableAsRule(queries.schema),
  createTriggerBody: createTriggerBodyRule(
    expression,
    triggerActionRule({ expression, lexical, select: queries.result }),
    lexical,
  ),
  createViewBody: createViewBodyRule(queries.schema, lexical),
});

/** The rules a schema statement is built from. */
export interface StatementRules<
  CreateTableBody,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
> {
  readonly createTable: Codec<CreateTableBody, E, R>;
  readonly statements: SqliteSchemaStatements<Self>;
}

/** A schema statement: tagged. */
type AnyStatement = { readonly _tag: string };

const isIndex = <Body extends AnyStatement, Self extends ExpressionNode>(
  value: Statement<Body, Self>,
): value is CreateIndex<Self> => value._tag === "CreateIndex";
const isTrigger = <Body extends AnyStatement, Self extends ExpressionNode>(
  value: Statement<Body, Self>,
): value is CreateTrigger<Self> => value._tag === "CreateTrigger";
const isView = <Body extends AnyStatement, Self extends ExpressionNode>(
  value: Statement<Body, Self>,
): value is CreateView<Self> => value._tag === "CreateView";

/**
 * Builds a schema statement without terminator. The CREATE TABLE body must not
 * read the tags of the other statements.
 */
export const statementBodyRule = <
  CreateTableBody extends AnyStatement,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
>({
  createTable,
  statements,
}: StatementRules<CreateTableBody, E, R, Self>): Codec<Statement<CreateTableBody, Self>, E, R> =>
  make<Statement<CreateTableBody, Self>, E, R>({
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
