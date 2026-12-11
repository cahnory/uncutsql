import { Effect, Result } from "effect";

import {
  EncodeError,
  followedBy,
  make,
  optional,
  parseError,
  ParseError,
  read,
  repeat,
} from "@uncutsql/codec";
import type { Codec, Cursor, Errors, Read, Requirements, SourceNode, Value } from "@uncutsql/codec";
import { uppercaseAscii } from "@uncutsql/core/utils";

import { alterTableRule } from "./codecs/alter-table.ts";
import type { AlterTableStatement } from "./codecs/alter-table.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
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
import { createVirtualTableRule } from "./codecs/create-virtual-table.ts";
import type { CreateVirtualTable } from "./codecs/create-virtual-table.ts";
import { dataStatementRules } from "./codecs/data-statements.ts";
import type { DataStatement, Delete, Insert, Select, Update } from "./codecs/data-statements.ts";
import { databaseStatementRules, explainStatementRule } from "./codecs/database-statements.ts";
import type {
  Analyze,
  Attach,
  DatabaseStatement,
  Detach,
  Explain,
  Reindex,
  Vacuum,
} from "./codecs/database-statements.ts";
import { dropStatementRule } from "./codecs/drop-statement.ts";
import type { DropStatement } from "./codecs/drop-statement.ts";
import type { ExpressionGrammar } from "./codecs/expression/expression-rule.ts";
import type { Expression, ExpressionNode } from "./codecs/expression/types.ts";
import type { SqliteLexical } from "./codecs/lexical.ts";
import type { ResultColumnContext } from "./codecs/query/result-column.ts";
import type { FromClause, Query } from "./codecs/query/types.ts";
import {
  beginStatement,
  commitStatement,
  pragmaStatementRule,
  savepointStatementRules,
} from "./codecs/session-statements.ts";
import type {
  Begin,
  Commit,
  Pragma,
  Release,
  Rollback,
  Savepoint,
  SessionStatement,
} from "./codecs/session-statements.ts";
import { checkTableConstraint } from "./codecs/table-constraint/check-table-constraint.ts";
import type { TableDefinition } from "./codecs/table-definition/table-definition-rule.ts";
import { identifierPart } from "./lexer/characters.ts";
import { keywordChoice } from "./operators/keyword-choice.ts";
import { keyword } from "./operators/keyword.ts";
import { terminator } from "./operators/terminator.ts";
import { trivia } from "./operators/trivia.ts";
import { unsupportedStatement } from "./unsupported-statement.ts";

/**
 * Supported statements, in source order. `CreateTableBody` is the statement
 * read after `CREATE TABLE`, `Self` the expression type of the other
 * statements and `Column` the column definition of ALTER TABLE ADD COLUMN.
 * Extend this union with further statements.
 */
export type Statement<
  CreateTableBody = CreateTableStatement,
  Self extends ExpressionNode = Expression,
  Column = ColumnDefinition,
> =
  | AlterTableStatement<Column, Self>
  | CreateTableBody
  | CreateIndex<Self>
  | CreateView<Self>
  | CreateTrigger<Self>
  | CreateVirtualTable
  | DataStatement<Self>
  | DatabaseStatement<Self>
  | DropStatement
  | SessionStatement
  | Explain<Statement<CreateTableBody, Self, Column>>;

/**
 * The SQLite statements other than CREATE TABLE with explicit columns: CREATE
 * TABLE AS, INDEX, VIEW, TRIGGER and VIRTUAL TABLE, over the expression type `Self`, ALTER
 * TABLE over the column definition `Column`, the DROP statements, the data
 * statements, the statements that name a savepoint, maintenance, ATTACH and
 * DETACH.
 */
export interface SqliteSchemaStatements<
  Self extends ExpressionNode = Expression,
  Column = ColumnDefinition,
  E = never,
  R = never,
> {
  readonly alterTable: Codec<AlterTableStatement<Column, Self>, E, R>;
  readonly analyze: Codec<Analyze>;
  readonly attach: Codec<Attach<Self>>;
  readonly createIndexBody: Codec<CreateIndex<Self>>;
  readonly createTableAs: Codec<CreateTableAsDefinition<Self>>;
  readonly createTriggerBody: Codec<CreateTrigger<Self>>;
  readonly createViewBody: Codec<CreateView<Self>>;
  readonly createVirtualTable: Codec<CreateVirtualTable>;
  readonly delete: Codec<Delete<Self>>;
  readonly detach: Codec<Detach>;
  readonly dropStatement: Codec<DropStatement>;
  readonly insert: Codec<Insert<Self>>;
  readonly pragma: Codec<Pragma>;
  readonly reindex: Codec<Reindex>;
  readonly release: Codec<Release>;
  readonly rollback: Codec<Rollback>;
  readonly savepoint: Codec<Savepoint>;
  readonly select: Codec<Select<Self>>;
  readonly update: Codec<Update<Self>>;
  readonly vacuum: Codec<Vacuum<Self>>;
  readonly withStatement: Codec<DataStatement<Self>>;
}

/**
 * The column definition, expression, queries and lexical record that
 * {@link sqliteSchemaStatements} reads. A grammar is one.
 */
export interface SqliteStatementSources<
  Self extends ExpressionNode = Expression,
  Column = ColumnDefinition,
  E = never,
  R = never,
> {
  readonly columnDefinition: Codec<Column, E, R>;
  readonly expression: Codec<Self>;
  /** The FROM clause of the queries. */
  readonly from: Codec<FromClause<Self>>;
  /** Which nodes are expressions of `Self`, as CHECK requires. */
  readonly isExpression: ExpressionGrammar<Self>["isExpression"];
  /** The names, table references and CREATE headers of the statements. */
  readonly lexical: SqliteLexical;
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query<Self>>>>;
}

/** Builds the SQLite statements over a grammar's expression, queries and lexical record. */
export const sqliteSchemaStatements = <
  Self extends ExpressionNode,
  Column = ColumnDefinition,
  E = never,
  R = never,
>({
  columnDefinition,
  expression,
  from,
  isExpression,
  lexical,
  queries,
}: SqliteStatementSources<Self, Column, E, R>): SqliteSchemaStatements<Self, Column, E, R> => ({
  alterTable: alterTableRule({
    check: checkTableConstraint({ expression, isExpression, query: queries.result }),
    columnDefinition,
    lexical,
  }),
  createIndexBody: createIndexBodyRule(expression, lexical),
  createTableAs: createTableAsRule(queries.schema),
  createTriggerBody: createTriggerBodyRule(
    expression,
    triggerActionRule({ expression, lexical, select: queries.result }),
    lexical,
  ),
  createViewBody: createViewBodyRule(queries.schema, lexical),
  createVirtualTable: createVirtualTableRule(lexical),
  dropStatement: dropStatementRule(lexical),
  ...dataStatementRules({ cte: queries.cte, expression, from, lexical, query: queries.result }),
  pragma: pragmaStatementRule(lexical),
  ...savepointStatementRules(lexical),
  ...databaseStatementRules(expression, lexical),
});

/** A schema statement: tagged. */
type AnyStatement = { readonly _tag: string };

/**
 * A statement kind: the statements read after `CREATE`, its modifiers and its key, or, with
 * `withoutCreate`, the statements whose first word is the key.
 */
export interface StatementMember<A extends AnyStatement, E = never, R = never> {
  /**
   * Another member writes these tags: this one reads the same statements under a second key, as
   * END does for COMMIT.
   */
  readonly alias?: true;
  /** Reads from the first word and writes the whole statement. */
  readonly codec: Codec<A, E, R>;
  /** Words accepted between CREATE and the key. Used for dispatch only. */
  readonly modifiers: readonly string[];
  /** One entry per tag that the codec writes: the encoder's dispatch table. */
  readonly tags: { readonly [Tag in A["_tag"]]: true };
  /**
   * The key is the first word of the statement. A statement that the codec does not read up to
   * its `;` or the end of the input is not supported yet.
   */
  readonly withoutCreate?: true;
}

/**
 * A statement member of any statement type: the bound of a member record.
 * `encode` is a method, whose parameter is compared bivariantly, so that the
 * member of any tagged statement type is one.
 */
interface AnyStatementMember {
  readonly alias?: true;
  readonly codec: {
    decode(cursor: Cursor): Effect.Effect<Read<AnyStatement>, unknown, unknown>;
    encode(value: AnyStatement): Effect.Effect<string, unknown, unknown>;
  };
  readonly modifiers: readonly string[];
  readonly tags: Readonly<Record<string, true>>;
  readonly withoutCreate?: true;
}

/** Statement kinds, each under its key. */
export type StatementMembers = Readonly<Record<string, AnyStatementMember>>;

/** The codec of a member record. */
type MemberCodec<Members extends StatementMembers> = Members[keyof Members]["codec"];

/** The statement read by a record of members: the union of their values. */
export type StatementOf<Members extends StatementMembers> = Value<MemberCodec<Members>>;

/** The SQLite statement kinds. TABLE reads CREATE TABLE and CREATE TABLE AS. */
export type SqliteStatementMembers<
  CreateTableBody extends AnyStatement = CreateTableStatement,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
  Column = ColumnDefinition,
> = {
  readonly ALTER: StatementMember<AlterTableStatement<Column, Self>, E, R>;
  readonly ANALYZE: StatementMember<Analyze>;
  readonly ATTACH: StatementMember<Attach<Self>>;
  readonly BEGIN: StatementMember<Begin>;
  readonly COMMIT: StatementMember<Commit>;
  readonly DELETE: StatementMember<Delete<Self>>;
  readonly DETACH: StatementMember<Detach>;
  readonly DROP: StatementMember<DropStatement>;
  readonly END: StatementMember<Commit>;
  readonly EXPLAIN: StatementMember<Explain<Statement<CreateTableBody, Self, Column>>, E, R>;
  readonly INDEX: StatementMember<CreateIndex<Self>>;
  readonly INSERT: StatementMember<Insert<Self>>;
  readonly PRAGMA: StatementMember<Pragma>;
  readonly REINDEX: StatementMember<Reindex>;
  readonly RELEASE: StatementMember<Release>;
  readonly REPLACE: StatementMember<Insert<Self>>;
  readonly ROLLBACK: StatementMember<Rollback>;
  readonly SAVEPOINT: StatementMember<Savepoint>;
  readonly SELECT: StatementMember<Select<Self>>;
  readonly TABLE: StatementMember<CreateTableBody, E, R>;
  readonly TRIGGER: StatementMember<CreateTrigger<Self>>;
  readonly UPDATE: StatementMember<Update<Self>>;
  readonly VACUUM: StatementMember<Vacuum<Self>>;
  readonly VALUES: StatementMember<Select<Self>>;
  readonly VIEW: StatementMember<CreateView<Self>>;
  readonly VIRTUAL: StatementMember<CreateVirtualTable>;
  readonly WITH: StatementMember<DataStatement<Self>>;
};

/** The rules the SQLite statement kinds are built from. */
export interface SqliteStatementRules<
  CreateTableBody,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
  Column = ColumnDefinition,
> {
  /** CREATE TABLE or CREATE TABLE AS, without terminator. */
  readonly createTable: Codec<CreateTableBody, E, R>;
  readonly statements: SqliteSchemaStatements<Self, Column, E, R>;
}

const temporary = ["TEMP", "TEMPORARY"];

/**
 * The untyped implementation of {@link sqliteStatementMembers}. The grammar
 * calls it directly: it types `schema` through `Statement` (ADR 0002, fallback
 * F2), so inferring the typed record there would only cost instantiations.
 */
export const sqliteStatements = (rules: SqliteStatementRules<AnyStatement>): StatementMembers => {
  const explained = explainedStatements(rules);
  return {
    ...explained,
    EXPLAIN: {
      // SQLite reads one EXPLAIN: its statements are all the others.
      codec: explainStatementRule(
        statementBodyRule<StatementMembers>(explained) as Codec<AnyStatement>,
      ),
      modifiers: [],
      tags: { Explain: true },
      withoutCreate: true,
    },
  };
};

/** The statement kinds that EXPLAIN can prefix: all but EXPLAIN. */
const explainedStatements = ({
  createTable,
  statements,
}: SqliteStatementRules<AnyStatement>): StatementMembers => ({
  // Keys are tried in record order. Object keys are sorted within a group, so
  // each blank line below fixes a position: keep them.
  TABLE: {
    codec: createTable,
    modifiers: temporary,
    tags: { CreateTable: true, CreateTableAs: true },
  },

  INDEX: { codec: statements.createIndexBody, modifiers: ["UNIQUE"], tags: { CreateIndex: true } },

  VIEW: { codec: statements.createViewBody, modifiers: temporary, tags: { CreateView: true } },

  TRIGGER: {
    codec: statements.createTriggerBody,
    modifiers: temporary,
    tags: { CreateTrigger: true },
  },

  VIRTUAL: {
    codec: statements.createVirtualTable,
    modifiers: [],
    tags: { CreateVirtualTable: true },
  },

  BEGIN: { codec: beginStatement, modifiers: [], tags: { Begin: true }, withoutCreate: true },

  COMMIT: { codec: commitStatement, modifiers: [], tags: { Commit: true }, withoutCreate: true },

  END: {
    alias: true,
    codec: commitStatement,
    modifiers: [],
    tags: { Commit: true },
    withoutCreate: true,
  },

  ROLLBACK: {
    codec: statements.rollback,
    modifiers: [],
    tags: { Rollback: true },
    withoutCreate: true,
  },

  SAVEPOINT: {
    codec: statements.savepoint,
    modifiers: [],
    tags: { Savepoint: true },
    withoutCreate: true,
  },

  RELEASE: {
    codec: statements.release,
    modifiers: [],
    tags: { Release: true },
    withoutCreate: true,
  },

  PRAGMA: {
    codec: statements.pragma,
    modifiers: [],
    tags: { Pragma: true },
    withoutCreate: true,
  },

  DROP: {
    codec: statements.dropStatement,
    modifiers: [],
    tags: { DropIndex: true, DropTable: true, DropTrigger: true, DropView: true },
    withoutCreate: true,
  },

  ALTER: {
    codec: statements.alterTable,
    modifiers: [],
    tags: {
      AlterTableAddCheck: true,
      AlterTableAddColumn: true,
      AlterTableDropColumn: true,
      AlterTableDropConstraint: true,
      AlterTableDropNotNull: true,
      AlterTableRename: true,
      AlterTableRenameColumn: true,
      AlterTableSetNotNull: true,
    },
    withoutCreate: true,
  },

  INSERT: { codec: statements.insert, modifiers: [], tags: { Insert: true }, withoutCreate: true },

  DELETE: { codec: statements.delete, modifiers: [], tags: { Delete: true }, withoutCreate: true },

  UPDATE: { codec: statements.update, modifiers: [], tags: { Update: true }, withoutCreate: true },

  SELECT: { codec: statements.select, modifiers: [], tags: { Select: true }, withoutCreate: true },

  REPLACE: {
    alias: true,
    codec: statements.insert,
    modifiers: [],
    tags: { Insert: true },
    withoutCreate: true,
  },

  VALUES: {
    alias: true,
    codec: statements.select,
    modifiers: [],
    tags: { Select: true },
    withoutCreate: true,
  },

  WITH: {
    alias: true,
    codec: statements.withStatement,
    modifiers: [],
    tags: { Delete: true, Insert: true, Select: true, Update: true },
    withoutCreate: true,
  },

  ANALYZE: {
    codec: statements.analyze,
    modifiers: [],
    tags: { Analyze: true },
    withoutCreate: true,
  },

  REINDEX: {
    codec: statements.reindex,
    modifiers: [],
    tags: { Reindex: true },
    withoutCreate: true,
  },

  VACUUM: { codec: statements.vacuum, modifiers: [], tags: { Vacuum: true }, withoutCreate: true },

  ATTACH: { codec: statements.attach, modifiers: [], tags: { Attach: true }, withoutCreate: true },

  DETACH: { codec: statements.detach, modifiers: [], tags: { Detach: true }, withoutCreate: true },
});

/**
 * Builds the SQLite statement kinds, in dispatch order.
 * TABLE reads CREATE TABLE and CREATE TABLE AS, so its codec writes the
 * `CreateTable` and `CreateTableAs` tags.
 */
export const sqliteStatementMembers: <
  Definition extends TableDefinition<unknown, unknown>,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
  Column = ColumnDefinition,
>(
  rules: SqliteStatementRules<CreateTableStatement<Definition, Self>, E, R, Self, Column>,
) => SqliteStatementMembers<CreateTableStatement<Definition, Self>, E, R, Self, Column> =
  sqliteStatements as never;

/** One or more words. */
type Words = readonly [string, ...string[]];

/** The codec built by {@link statementBodyRule} from a record of members. */
export type StatementCodec<Members extends StatementMembers> = Codec<
  StatementOf<Members>,
  Errors<MemberCodec<Members>>,
  Requirements<MemberCodec<Members>>
>;

/** The word at `cursor`, or "" when no word starts there. */
const firstWord = ({ offset, source }: Cursor): string => {
  if (!/[A-Za-z_]/.test(source[offset] ?? "")) {
    return "";
  }
  let end = offset + 1;
  while (identifierPart.test(source[end] ?? "")) {
    end += 1;
  }
  return source.slice(offset, end);
};

/** The untyped implementation of {@link statementBodyRule}. */
const statementBody = (members: StatementMembers): Codec<AnyStatement, unknown, unknown> => {
  const keys = Object.keys(members);
  const writers = new Map<string, AnyStatementMember["codec"]>();
  const modifiers = new Set<string>();
  const created: string[] = [];
  const bare = new Map<string, AnyStatementMember>();
  for (const key of keys) {
    if (!/^[A-Z_]+$/.test(uppercaseAscii(key))) {
      // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a bad key is a bug in our grammar
      throw new TypeError(`statementBodyRule requires one word as key, not "${key}"`);
    }
    const member = members[key]!;
    if (member.withoutCreate) {
      bare.set(uppercaseAscii(key), member);
    } else {
      created.push(key);
    }
    for (const modifier of member.modifiers) {
      modifiers.add(modifier);
    }
    for (const tag of member.alias ? [] : Object.keys(member.tags)) {
      if (writers.has(tag)) {
        // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a shared tag is a bug in our grammar
        throw new TypeError(`statementBodyRule found ${tag} in two statement members`);
      }
      writers.set(tag, member.codec);
    }
  }
  const kind = created.length === 0 ? undefined : keywordChoice(created as unknown as Words);
  const modifier =
    modifiers.size === 0 ? undefined : optional(keywordChoice([...modifiers] as unknown as Words));
  const firstWords = [...(kind === undefined ? [] : ["CREATE"]), ...bare.keys()];
  /** A statement of a member without CREATE, which must end where its codec stops. */
  const bareStatement = (cursor: Cursor, word: string, member: AnyStatementMember) =>
    Effect.gen(function* () {
      const result = yield* Effect.result(member.codec.decode(cursor));
      if (Result.isFailure(result)) {
        return yield* Effect.fail(
          result.failure instanceof ParseError
            ? unsupportedStatement(cursor, word, firstWords)
            : result.failure,
        );
      }
      const after = (yield* trivia.decode(result.success.next)).next;
      if (after.offset < after.source.length && after.source[after.offset] !== ";") {
        return yield* Effect.fail(unsupportedStatement(cursor, word, firstWords));
      }
      return result.success;
    });
  return make<AnyStatement, unknown, unknown>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const word = uppercaseAscii(firstWord(cursor));
        const member = bare.get(word);
        if (member !== undefined) {
          return yield* bareStatement(cursor, word, member);
        }
        if (word !== "" && (word !== "CREATE" || kind === undefined)) {
          return yield* Effect.fail(unsupportedStatement(cursor, word, firstWords));
        }
        if (kind === undefined) {
          return yield* Effect.fail(parseError(cursor, firstWords));
        }
        let next = (yield* keyword("CREATE").decode(cursor)).next;
        if (modifier !== undefined) {
          next = (yield* modifier.decode(next)).next;
        }
        const key = (yield* kind.decode(next)).value;
        return yield* members[key]!.codec.decode(cursor);
      }),
    encode: (value) => {
      const writer = writers.get(value._tag);
      return writer === undefined
        ? Effect.fail(new EncodeError({ message: `No statement member writes ${value._tag}` }))
        : writer.encode(value);
    },
  });
};

/**
 * Builds a schema statement without terminator from a record of statement
 * kinds. A statement that starts with the key of a member `withoutCreate` runs
 * that member. Otherwise it reads `CREATE`, an optional modifier of any member,
 * and a key, then runs the member of that key from `CREATE`, so errors keep
 * their positions. A statement that starts with another word is a parse error
 * ending with "is not supported yet".
 * Keys are tried in record order. It writes each statement with the member
 * whose `tags` claim its `_tag`, and fails with `EncodeError` when none does.
 * A tag claimed twice or a key that is not one word throws a `TypeError`; an empty
 * record does not type-check. Construction runs no decoder.
 */
export const statementBodyRule: <Members extends StatementMembers>(
  members: Members & ([keyof Members] extends [never] ? never : unknown),
) => StatementCodec<Members> = statementBody as never;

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
