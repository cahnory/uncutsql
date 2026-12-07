// The data statements of ADR 0036 Decision 1 and ADR 0046 Decision 1: `INSERT`, `UPDATE`, `DELETE`
// and `SELECT`. They have no structural effect. `RETURNING`, `WITH`, `UPDATE OR` and
// `REPLACE INTO` are not read.
import { Effect, Result } from "effect";

import {
  EncodeError,
  make,
  optional,
  prefixed,
  repeat,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../operators/keyword-choice.ts";
import { keywordSequence } from "../operators/keyword-sequence.ts";
import { keyword } from "../operators/keyword.ts";
import { parenthesized } from "../operators/parenthesized.ts";
import { punctuation } from "../operators/punctuation.ts";
import type { Expression, ExpressionNode } from "./expression/types.ts";
import type { IndexedColumn } from "./indexed-column.ts";
import type { SqliteLexical } from "./lexical.ts";
import type { FromClause, Query } from "./query/types.ts";
import type { TableReference } from "./table-reference.ts";

/** The conflict resolution verbs of `INSERT OR <verb>`. */
export type InsertConflictVerb = "ABORT" | "FAIL" | "IGNORE" | "REPLACE" | "ROLLBACK";

/** What an `ON CONFLICT` clause does. */
export type UpsertAction<Self extends ExpressionNode = Expression> =
  | { readonly _tag: "DoNothing" }
  | {
      readonly _tag: "DoUpdate";
      readonly assignments: readonly { readonly column: string; readonly value: Self }[];
      readonly where?: Self;
    };

/** `ON CONFLICT [(columns) [WHERE …]] DO NOTHING | DO UPDATE SET … [WHERE …]`. */
export interface Upsert<Self extends ExpressionNode = Expression> {
  readonly action: UpsertAction<Self>;
  readonly target?: { readonly columns: readonly IndexedColumn[]; readonly where?: Self };
}

/**
 * `INSERT [OR verb] INTO [schema.]table [(columns)] SELECT … | VALUES … | DEFAULT VALUES
 * [ON CONFLICT …]`.
 */
export interface Insert<Self extends ExpressionNode = Expression> {
  readonly _tag: "Insert";
  readonly columns?: readonly string[];
  /** The table's name. */
  readonly name: string;
  /** The `OR` verb. */
  readonly or?: InsertConflictVerb;
  /** A query that starts with SELECT or VALUES; absent for DEFAULT VALUES. */
  readonly query?: Query<Self>;
  readonly schema?: string;
  readonly upsert?: readonly Upsert<Self>[];
}

/** `UPDATE [schema.]table SET column = value, … [FROM …] [WHERE …]`. */
export interface Update<Self extends ExpressionNode = Expression> {
  readonly _tag: "Update";
  readonly assignments: readonly { readonly column: string; readonly value: Self }[];
  readonly from?: FromClause<Self>;
  /** The table's name. */
  readonly name: string;
  readonly schema?: string;
  readonly where?: Self;
}

/** `DELETE FROM [schema.]table [WHERE …]`. */
export interface Delete<Self extends ExpressionNode = Expression> {
  readonly _tag: "Delete";
  /** The table's name. */
  readonly name: string;
  readonly schema?: string;
  readonly where?: Self;
}

/** A query statement that starts with SELECT. */
export interface Select<Self extends ExpressionNode = Expression> {
  readonly _tag: "Select";
  readonly query: Query<Self>;
}

export type DataStatement<Self extends ExpressionNode = Expression> =
  | Delete<Self>
  | Insert<Self>
  | Update<Self>
  | Select<Self>;

/** The rules the data statements are built from. */
export interface DataStatementRules<Self extends ExpressionNode = Expression> {
  readonly expression: Codec<Self>;
  /** The FROM clause of `UPDATE … FROM`. */
  readonly from: Codec<FromClause<Self>>;
  /** The lexical record that table and column names are read from. */
  readonly lexical: SqliteLexical;
  readonly query: Codec<Query<Self>>;
}

export interface DataStatementCodecs<Self extends ExpressionNode = Expression> {
  readonly delete: Codec<Delete<Self>>;
  readonly insert: Codec<Insert<Self>>;
  readonly select: Codec<Select<Self>>;
  readonly update: Codec<Update<Self>>;
}

const selectKeyword = keyword("SELECT");

const valuesKeyword = keyword("VALUES");

const startsWith = <Self>(query: Query<Self>, tags: readonly string[]) =>
  query.with === undefined &&
  (query._tag === "CompoundQuery" ? tags.includes(query.head._tag) : tags.includes(query._tag));

/** `query`, restricted to the queries that start with one of `starts`' keywords. */
const startingWith = <Self>(
  query: Codec<Query<Self>>,
  starts: readonly { readonly keyword: Codec<void>; readonly tag: string }[],
): Codec<Query<Self>> =>
  make<Query<Self>>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let failure: unknown;
        for (const start of starts) {
          const result = yield* Effect.result(start.keyword.decode(cursor));
          if (Result.isSuccess(result)) {
            return yield* query.decode(cursor);
          }
          failure ??= result.failure;
        }
        return yield* Effect.fail(failure as never);
      }),
    encode: (value) =>
      startsWith(
        value,
        starts.map((start) => start.tag),
      )
        ? query.encode(value)
        : Effect.fail(
            new EncodeError({
              message: `Expected a query that starts with ${starts.map((start) => (start.tag === "SelectQuery" ? "SELECT" : "VALUES")).join(" or ")}`,
            }),
          ),
  });

const tagged = <A extends { readonly _tag: string }>(tag: A["_tag"], codec: Codec<A>): Codec<A> =>
  make<A>({
    decode: codec.decode,
    encode: (value) =>
      value._tag === tag
        ? codec.encode(value)
        : Effect.fail(new EncodeError({ message: `Expected a ${tag} statement` })),
  });

const referenceOf = ({ name, schema }: { readonly name: string; readonly schema?: string }) =>
  (schema === undefined ? { name } : { name, schema }) as TableReference;

/** Builds the data statements without terminator. */
export const dataStatementRules = <Self extends ExpressionNode>({
  expression,
  from,
  lexical: {
    indexedColumn,
    names: { nameIdentifier },
    tableReference,
  },
  query,
}: DataStatementRules<Self>): DataStatementCodecs<Self> => {
  const list = <A>(codec: Codec<A>) => repeat(codec, { min: 1, separator: punctuation(",", ", ") });
  const selectSource = startingWith(query, [{ keyword: selectKeyword, tag: "SelectQuery" }]);
  const insertSource = startingWith(query, [
    { keyword: selectKeyword, tag: "SelectQuery" },
    { keyword: valuesKeyword, tag: "ValuesQuery" },
  ]);
  const where = optional(prefixed(keyword("WHERE"), expression, " "));

  const assignment = struct(
    { column: nameIdentifier, value: prefixed(punctuation("="), expression, " ") },
    " ",
  );
  const assignments = prefixed(keyword("SET"), list(assignment), " ");

  const action = taggedUnion({
    DoNothing: transform(keywordSequence(["DO", "NOTHING"]), {
      decode: () => ({ _tag: "DoNothing" as const }),
      encode: (): void => undefined,
    }),
    DoUpdate: transform(
      prefixed(
        keyword("DO"),
        prefixed(keyword("UPDATE"), struct({ assignments, where }, " "), " "),
        " ",
      ),
      {
        decode: ({ assignments, where }): Extract<UpsertAction<Self>, { _tag: "DoUpdate" }> => ({
          _tag: "DoUpdate",
          assignments,
          ...(where === undefined ? {} : { where }),
        }),
        encode: (value: Extract<UpsertAction<Self>, { _tag: "DoUpdate" }>) => ({
          assignments: value.assignments,
          where: value.where,
        }),
      },
    ),
  });
  const upsert = transform(
    prefixed(
      keywordSequence(["ON", "CONFLICT"]),
      struct(
        {
          target: optional(struct({ columns: parenthesized(list(indexedColumn)), where }, " ")),
          action,
        },
        " ",
      ),
      " ",
    ),
    {
      decode: ({ action: done, target }): Upsert<Self> => ({
        action: done as UpsertAction<Self>,
        ...(target === undefined
          ? {}
          : {
              target: {
                columns: target.columns,
                ...(target.where === undefined ? {} : { where: target.where }),
              },
            }),
      }),
      encode: (value: Upsert<Self>) => ({
        action: value.action,
        target: value.target && { columns: value.target.columns, where: value.target.where },
      }),
    },
  );

  const defaultValues = transform(keywordSequence(["DEFAULT", "VALUES"]), {
    decode: () => ({ _tag: "DefaultValues" as const }),
    encode: (): void => undefined,
  });
  const body = transform(
    taggedUnion({
      DefaultValues: defaultValues,
      Query: transform(insertSource, {
        decode: (value) => ({ _tag: "Query" as const, query: value }),
        encode: (value: { readonly _tag: "Query"; readonly query: Query<Self> }) => value.query,
      }),
    }),
    {
      decode: (value) => (value._tag === "Query" ? value.query : undefined),
      encode: (value: Query<Self> | undefined) =>
        value === undefined
          ? ({ _tag: "DefaultValues" } as const)
          : ({ _tag: "Query", query: value } as const),
    },
  );
  const insert = transform(
    prefixed(
      keyword("INSERT"),
      struct(
        {
          or: optional(
            prefixed(
              keyword("OR"),
              keywordChoice(["ROLLBACK", "ABORT", "FAIL", "IGNORE", "REPLACE"]),
              " ",
            ),
          ),
          reference: prefixed(keyword("INTO"), tableReference, " "),
          columns: optional(parenthesized(list(nameIdentifier))),
          query: body,
          upsert: repeat(upsert, { join: " " }),
        },
        " ",
      ),
      " ",
    ),
    {
      decode: ({ columns, or, query: source, reference, upsert: clauses }): Insert<Self> => ({
        _tag: "Insert",
        ...reference,
        ...(columns === undefined ? {} : { columns }),
        ...(or === undefined ? {} : { or }),
        ...(source === undefined ? {} : { query: source }),
        ...(clauses.length === 0 ? {} : { upsert: clauses }),
      }),
      encode: (value: Insert<Self>) => ({
        columns: value.columns,
        or: value.or,
        query: value.query,
        reference: referenceOf(value),
        upsert: value.upsert ?? [],
      }),
    },
  );

  const update = transform(
    prefixed(
      keyword("UPDATE"),
      struct(
        {
          reference: tableReference,
          assignments,
          from: optional(prefixed(keyword("FROM"), from, " ")),
          where,
        },
        " ",
      ),
      " ",
    ),
    {
      decode: ({ assignments: set, from: sources, reference, where: condition }): Update<Self> => ({
        _tag: "Update",
        ...reference,
        assignments: set,
        ...(sources === undefined ? {} : { from: sources }),
        ...(condition === undefined ? {} : { where: condition }),
      }),
      encode: (value: Update<Self>) => ({
        assignments: value.assignments,
        from: value.from,
        reference: referenceOf(value),
        where: value.where,
      }),
    },
  );

  const remove = transform(
    prefixed(
      keywordSequence(["DELETE", "FROM"]),
      struct({ reference: tableReference, where }, " "),
      " ",
    ),
    {
      decode: ({ reference, where: condition }): Delete<Self> => ({
        _tag: "Delete",
        ...reference,
        ...(condition === undefined ? {} : { where: condition }),
      }),
      encode: (value: Delete<Self>) => ({ reference: referenceOf(value), where: value.where }),
    },
  );

  const select = transform(selectSource, {
    decode: (selected): Select<Self> => ({ _tag: "Select", query: selected }),
    encode: (value: Select<Self>) => value.query,
  });

  return {
    delete: tagged("Delete", remove),
    insert: tagged("Insert", insert),
    select: tagged("Select", select),
    update: tagged("Update", update),
  };
};
