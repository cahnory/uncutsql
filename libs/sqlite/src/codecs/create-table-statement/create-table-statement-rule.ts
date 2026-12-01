import { Effect } from "effect";

import {
  commit,
  document,
  followedBy,
  located,
  make,
  optional,
  parseError,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec, Parsed, ParseError } from "@uncutsql/codec";

import { lexeme } from "../../operators/lexeme.ts";
import { terminator } from "../../operators/terminator.ts";
import { trivia } from "../../operators/trivia.ts";
import type {
  CreateTableAs,
  CreateTableAsDefinition,
} from "../create-table-as/create-table-as-rule.ts";
import type { CreateTableHeader } from "../create-table-header.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { TableDefinition } from "../table-definition/table-definition-rule.ts";
import type { TableOption } from "../table-options.ts";

/** Any table definition: the bound of the `Definition` parameters below. */
type AnyTableDefinition = TableDefinition<unknown, unknown>;

/** CREATE TABLE with explicit columns, followed by options of type `Option`. */
export interface CreateTable<
  Definition extends AnyTableDefinition = TableDefinition,
  Option extends string = TableOption,
> extends CreateTableHeader {
  readonly _tag: "CreateTable";
  readonly columns: Definition["columns"];
  readonly options?: readonly Option[];
  readonly tableConstraints: Definition["tableConstraints"];
}
/** CREATE TABLE with explicit columns, or CREATE TABLE AS over a query of `Self`. */
export type CreateTableStatement<
  Definition extends AnyTableDefinition = TableDefinition,
  Self extends ExpressionNode = Expression,
  Option extends string = TableOption,
> = CreateTable<Definition, Option> | CreateTableAs<Self>;

/** The rules a CREATE TABLE statement is built from. */
export interface CreateTableStatementRules<
  Column,
  Constraint,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
  Option extends string = TableOption,
> {
  /** `AS query`, built by `createTableAsRule`. */
  readonly createTableAs: Codec<CreateTableAsDefinition<Self>>;
  /** The CREATE TABLE header: `lexical.createHeaders.TABLE`. */
  readonly lexical: SqliteLexical;
  readonly tableDefinition: Codec<TableDefinition<Column, Constraint>, E, R>;
  /** The options after the definition, built by `tableOptionsRule`. */
  readonly tableOptions: Codec<readonly Option[]>;
}

/**
 * Builds the shared CREATE TABLE body, without terminator: single-statement
 * and schema-file codecs own their terminators.
 */
export const createTableStatementBodyRule = <
  Column,
  Constraint,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
  Option extends string = TableOption,
>({
  createTableAs,
  lexical,
  tableDefinition,
  tableOptions,
}: CreateTableStatementRules<Column, Constraint, E, R, Self, Option>): Codec<
  CreateTableStatement<TableDefinition<Column, Constraint>, Self, Option>,
  E,
  R
> => {
  type Statement = CreateTableStatement<TableDefinition<Column, Constraint>, Self, Option>;
  const definition = taggedUnion({
    CreateTable: transform(
      struct({ definition: tableDefinition, options: optional(tableOptions) }, " "),
      {
        decode: ({ definition, options }) => ({
          _tag: "CreateTable" as const,
          columns: definition.columns,
          tableConstraints: definition.tableConstraints,
          ...(options === undefined ? {} : { options }),
        }),
        encode: (value) => ({
          definition: { columns: value.columns, tableConstraints: value.tableConstraints },
          options: value.options,
        }),
      },
    ),
    CreateTableAs: createTableAs,
  });
  return transform(
    struct({ header: lexical.createHeaders.TABLE, definition: commit(definition) }, " "),
    {
      decode: ({ definition, header }): Statement => ({ ...header, ...definition }),
      encode: (value: Statement) => ({ definition: value, header: value }),
    },
  );
};

/** Narrows a CREATE TABLE body to explicit column definitions, for schema models and migrations. */
export const createTableBodyRule = <
  Definition extends AnyTableDefinition,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
  Option extends string = TableOption,
>(
  body: Codec<CreateTableStatement<Definition, Self, Option>, E, R>,
): Codec<CreateTable<Definition, Option>, E, R> =>
  make<CreateTable<Definition, Option>, E, R>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const result = yield* body.decode(cursor);
        if (result.value._tag !== "CreateTable") {
          return yield* Effect.fail(
            parseError(
              cursor,
              "an explicit column definition (use createTableStatement for AS queries)",
              true,
            ),
          );
        }
        return { ...result, value: result.value };
      }),
    encode: body.encode,
  });

/** Builds a terminated, located CREATE TABLE statement from its body. */
export const createTableGrammarRule = <
  Definition extends AnyTableDefinition,
  E = never,
  R = never,
  Option extends string = TableOption,
>(
  body: Codec<CreateTable<Definition, Option>, E, R>,
): Codec<CreateTable<Definition, Option>, E, R> =>
  lexeme(located("CreateTable", followedBy(body, terminator)));

/** Builds a terminated, located CREATE TABLE or CREATE TABLE AS statement from its body. */
export const createTableStatementGrammarRule = <
  Definition extends AnyTableDefinition,
  E = never,
  R = never,
  Self extends ExpressionNode = Expression,
  Option extends string = TableOption,
>(
  body: Codec<CreateTableStatement<Definition, Self, Option>, E, R>,
): Codec<CreateTableStatement<Definition, Self, Option>, E, R> =>
  lexeme(located("CreateTableStatement", followedBy(body, terminator)));

/**
 * A whole-source codec, as built by `document`. Declared rather than inferred
 * from `statementDocument`, so that each grammar type does not instantiate it.
 */
export interface StatementDocument<A, E = never, R = never> {
  decode: (source: string) => Effect.Effect<A, E | ParseError, R>;
  decodeWithSourceMap: (source: string) => Effect.Effect<Parsed<A>, E | ParseError, R>;
  encode: Codec<A, E, R>["encode"];
}

/** Reads a whole source holding one statement, with surrounding trivia. */
export const statementDocument = <A, E, R>(statement: Codec<A, E, R>): StatementDocument<A, E, R> =>
  document(statement, trivia);
