// The data statements of ADR 0036 Decision 1: `INSERT [OR ROLLBACK] INTO … SELECT`,
// `UPDATE … SET … [WHERE …]` and `SELECT`. They have no structural effect.
import { Effect, Result } from "effect";

import { EncodeError, make, optional, prefixed, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { flag } from "../operators/flag.ts";
import { keywordSequence } from "../operators/keyword-sequence.ts";
import { keyword } from "../operators/keyword.ts";
import { parenthesized } from "../operators/parenthesized.ts";
import { punctuation } from "../operators/punctuation.ts";
import type { Expression, ExpressionNode } from "./expression/types.ts";
import type { SqliteLexical } from "./lexical.ts";
import type { Query } from "./query/types.ts";
import type { TableReference } from "./table-reference.ts";

/** `INSERT [OR ROLLBACK] INTO [schema.]table [(columns)] SELECT …`. */
export interface Insert<Self extends ExpressionNode = Expression> {
  readonly _tag: "Insert";
  readonly columns?: readonly string[];
  /** The table's name. */
  readonly name: string;
  readonly orRollback: boolean;
  /** A query that starts with SELECT. */
  readonly query: Query<Self>;
  readonly schema?: string;
}

/** `UPDATE [schema.]table SET column = value, … [WHERE …]`. */
export interface Update<Self extends ExpressionNode = Expression> {
  readonly _tag: "Update";
  readonly assignments: readonly { readonly column: string; readonly value: Self }[];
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
  | Insert<Self>
  | Update<Self>
  | Select<Self>;

/** The rules the data statements are built from. */
export interface DataStatementRules<Self extends ExpressionNode = Expression> {
  readonly expression: Codec<Self>;
  /** The lexical record that table and column names are read from. */
  readonly lexical: SqliteLexical;
  readonly query: Codec<Query<Self>>;
}

export interface DataStatementCodecs<Self extends ExpressionNode = Expression> {
  readonly insert: Codec<Insert<Self>>;
  readonly select: Codec<Select<Self>>;
  readonly update: Codec<Update<Self>>;
}

const selectKeyword = keyword("SELECT");

const startsWithSelect = <Self>(query: Query<Self>) =>
  query.with === undefined &&
  (query._tag === "SelectQuery" ||
    (query._tag === "CompoundQuery" && query.head._tag === "SelectQuery"));

/** `query`, restricted to the queries that start with SELECT. */
const selectOnly = <Self>(query: Codec<Query<Self>>): Codec<Query<Self>> =>
  make<Query<Self>>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = yield* Effect.result(selectKeyword.decode(cursor));
        if (Result.isFailure(start)) {
          return yield* Effect.fail(start.failure);
        }
        return yield* query.decode(cursor);
      }),
    encode: (value) =>
      startsWithSelect(value)
        ? query.encode(value)
        : Effect.fail(new EncodeError({ message: "Expected a query that starts with SELECT" })),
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
  lexical: {
    names: { nameIdentifier },
    tableReference,
  },
  query,
}: DataStatementRules<Self>): DataStatementCodecs<Self> => {
  const list = <A>(codec: Codec<A>) => repeat(codec, { min: 1, separator: punctuation(",", ", ") });
  const source = selectOnly(query);

  const insert = transform(
    prefixed(
      keyword("INSERT"),
      struct(
        {
          orRollback: flag(keywordSequence(["OR", "ROLLBACK"])),
          reference: prefixed(keyword("INTO"), tableReference, " "),
          columns: optional(parenthesized(list(nameIdentifier))),
          query: source,
        },
        " ",
      ),
      " ",
    ),
    {
      decode: ({ columns, orRollback, query: selected, reference }): Insert<Self> => ({
        _tag: "Insert",
        orRollback,
        ...reference,
        ...(columns === undefined ? {} : { columns }),
        query: selected,
      }),
      encode: (value: Insert<Self>) => ({
        columns: value.columns,
        orRollback: value.orRollback,
        query: value.query,
        reference: referenceOf(value),
      }),
    },
  );

  const assignment = struct(
    { column: nameIdentifier, value: prefixed(punctuation("="), expression, " ") },
    " ",
  );
  const update = transform(
    prefixed(
      keyword("UPDATE"),
      struct(
        {
          reference: tableReference,
          assignments: prefixed(keyword("SET"), list(assignment), " "),
          where: optional(prefixed(keyword("WHERE"), expression, " ")),
        },
        " ",
      ),
      " ",
    ),
    {
      decode: ({ assignments, reference, where }): Update<Self> => ({
        _tag: "Update",
        ...reference,
        assignments,
        ...(where === undefined ? {} : { where }),
      }),
      encode: (value: Update<Self>) => ({
        assignments: value.assignments,
        reference: referenceOf(value),
        where: value.where,
      }),
    },
  );

  const select = transform(source, {
    decode: (selected): Select<Self> => ({ _tag: "Select", query: selected }),
    encode: (value: Select<Self>) => value.query,
  });

  return {
    insert: tagged("Insert", insert),
    select: tagged("Select", select),
    update: tagged("Update", update),
  };
};
