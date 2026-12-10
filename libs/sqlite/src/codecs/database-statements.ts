// The maintenance, ATTACH, DETACH and EXPLAIN statements (ADR 0053 Decision 2).
import { Effect } from "effect";

import { optional, read } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { keyword } from "../operators/keyword.ts";
import { accept, statement, words } from "../operators/statement-words.ts";
import { trivia } from "../operators/trivia.ts";
import type { Expression, ExpressionNode } from "./expression/types.ts";
import type { SqliteLexical } from "./lexical.ts";
import type { TableReference } from "./table-reference.ts";

/** `ANALYZE [schema | [schema.]table-or-index]`. */
export interface Analyze {
  readonly _tag: "Analyze";
  readonly target?: TableReference;
}

/** `REINDEX [collation | EXPRESSIONS | [schema.]table-or-index]`. */
export interface Reindex {
  readonly _tag: "Reindex";
  readonly target?: TableReference;
}

/** `VACUUM [schema] [INTO file]`. */
export interface Vacuum<Self extends ExpressionNode = Expression> {
  readonly _tag: "Vacuum";
  readonly into?: Self;
  readonly schema?: string;
}

/** `ATTACH [DATABASE] expression AS name`. */
export interface Attach<Self extends ExpressionNode = Expression> {
  readonly _tag: "Attach";
  readonly database?: true;
  readonly expression: Self;
  readonly name: string;
}

/** `DETACH [DATABASE] name`. */
export interface Detach {
  readonly _tag: "Detach";
  readonly database?: true;
  readonly name: string;
}

/** `EXPLAIN [QUERY PLAN] statement`; the statement is not another EXPLAIN. */
export interface Explain<Statement> {
  readonly _tag: "Explain";
  readonly queryPlan?: true;
  readonly statement: Statement;
}

export type DatabaseStatement<Self extends ExpressionNode = Expression> =
  | Analyze
  | Reindex
  | Vacuum<Self>
  | Attach<Self>
  | Detach;

const analyzeKeyword = keyword("ANALYZE");
const reindexKeyword = keyword("REINDEX");
const vacuumKeyword = keyword("VACUUM");
const intoKeyword = keyword("INTO");
const attachKeyword = keyword("ATTACH");
const detachKeyword = keyword("DETACH");
const databaseKeyword = keyword("DATABASE");
const asKeyword = keyword("AS");
const explainKeyword = keyword("EXPLAIN");
const queryKeyword = keyword("QUERY");
const planKeyword = keyword("PLAN");

/** `ANALYZE` or `REINDEX`, with the name it may take. */
const targetedRule = <A extends Analyze | Reindex>(
  tag: A["_tag"],
  head: Codec<void>,
  text: string,
  tableReference: Codec<TableReference>,
): Codec<A> => {
  const target = optional(tableReference);
  return statement<A>(
    tag,
    (cursor) =>
      Effect.gen(function* () {
        const name = yield* target.decode((yield* head.decode(cursor)).next);
        return read(
          { _tag: tag, ...(name.value === undefined ? {} : { target: name.value }) } as A,
          name.next,
          name.nodes,
        );
      }),
    (value) =>
      value.target === undefined
        ? Effect.succeed(text)
        : Effect.map(tableReference.encode(value.target), (name) => `${text} ${name}`),
  );
};

/** Builds the statements, over the expression and the names of `lexical`. */
export const databaseStatementRules = <Self extends ExpressionNode>(
  expression: Codec<Self>,
  { names: { databaseName, nameIdentifier }, tableReference }: SqliteLexical,
): {
  readonly analyze: Codec<Analyze>;
  readonly attach: Codec<Attach<Self>>;
  readonly detach: Codec<Detach>;
  readonly reindex: Codec<Reindex>;
  readonly vacuum: Codec<Vacuum<Self>>;
} => {
  const schemaName = optional(nameIdentifier);
  /** The cursor after the head word and `DATABASE`, which is optional. */
  const afterDatabase = (head: Codec<void>, cursor: Cursor) =>
    Effect.flatMap(head.decode(cursor), ({ next }) => accept(databaseKeyword, next));
  return {
    analyze: targetedRule<Analyze>("Analyze", analyzeKeyword, "ANALYZE", tableReference),
    attach: statement<Attach<Self>>(
      "Attach",
      (cursor) =>
        Effect.gen(function* () {
          const database = yield* afterDatabase(attachKeyword, cursor);
          const file = yield* expression.decode(database.next);
          const name = yield* databaseName.decode((yield* asKeyword.decode(file.next)).next);
          return read<Attach<Self>>(
            {
              _tag: "Attach",
              ...(database.found ? { database: true } : {}),
              expression: file.value,
              name: name.value,
            },
            name.next,
            [...file.nodes, ...name.nodes],
          );
        }),
      (value) =>
        Effect.gen(function* () {
          const file = yield* expression.encode(value.expression);
          const name = yield* databaseName.encode(value.name);
          return words("ATTACH", value.database && "DATABASE", file, "AS", name);
        }),
    ),
    detach: statement<Detach>(
      "Detach",
      (cursor) =>
        Effect.gen(function* () {
          const database = yield* afterDatabase(detachKeyword, cursor);
          const name = yield* databaseName.decode(database.next);
          return read<Detach>(
            { _tag: "Detach", ...(database.found ? { database: true } : {}), name: name.value },
            name.next,
            name.nodes,
          );
        }),
      (value) =>
        Effect.map(databaseName.encode(value.name), (name) =>
          words("DETACH", value.database && "DATABASE", name),
        ),
    ),
    reindex: targetedRule<Reindex>("Reindex", reindexKeyword, "REINDEX", tableReference),
    vacuum: statement<Vacuum<Self>>(
      "Vacuum",
      (cursor) =>
        Effect.gen(function* () {
          const schema = yield* schemaName.decode((yield* vacuumKeyword.decode(cursor)).next);
          const base: Vacuum<Self> = {
            _tag: "Vacuum",
            ...(schema.value === undefined ? {} : { schema: schema.value }),
          };
          const into = yield* accept(intoKeyword, schema.next);
          if (!into.found) {
            return read(base, into.next, schema.nodes);
          }
          const file = yield* expression.decode(into.next);
          return read<Vacuum<Self>>({ ...base, into: file.value }, file.next, [
            ...schema.nodes,
            ...file.nodes,
          ]);
        }),
      ({ into, schema }) =>
        Effect.gen(function* () {
          const name = schema === undefined ? undefined : yield* nameIdentifier.encode(schema);
          const file = into === undefined ? undefined : yield* expression.encode(into);
          return words("VACUUM", name, file !== undefined && `INTO ${file}`);
        }),
    ),
  };
};

/** Builds `EXPLAIN [QUERY PLAN]` over the statements it can prefix. */
export const explainStatementRule = <Statement>(
  inner: Codec<Statement>,
): Codec<Explain<Statement>> =>
  statement<Explain<Statement>>(
    "Explain",
    (cursor) =>
      Effect.gen(function* () {
        const query = yield* accept(queryKeyword, (yield* explainKeyword.decode(cursor)).next);
        const after = query.found ? (yield* planKeyword.decode(query.next)).next : query.next;
        // A statement body is read from its first word.
        const start = (yield* trivia.decode(after)).next;
        const explained = yield* inner.decode(start);
        return read<Explain<Statement>>(
          {
            _tag: "Explain",
            ...(query.found ? { queryPlan: true } : {}),
            statement: explained.value,
          },
          explained.next,
          explained.nodes,
        );
      }),
    (value) =>
      Effect.map(inner.encode(value.statement), (explained) =>
        words("EXPLAIN", value.queryPlan && "QUERY PLAN", explained),
      ),
  );
