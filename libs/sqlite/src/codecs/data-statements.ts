// The data statements of ADR 0036 Decision 1 and ADR 0046 Decision 1: `INSERT`, `UPDATE`, `DELETE`
// and queries (`SELECT`, `VALUES`, `WITH`). They have no structural effect. `UPDATE` and `DELETE`
// read no `RETURNING`, `WITH` or `OR` yet.
import { Effect, Result } from "effect";

import {
  alternatives,
  commit,
  EncodeError,
  make,
  optional,
  parseError,
  prefixed,
  read,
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
import { resultColumn } from "./query/result-column.ts";
import type { FromClause, Query, ResultColumn, WithClause } from "./query/types.ts";
import { withClause } from "./query/with-clause.ts";
import type { TableReference } from "./table-reference.ts";

/** The conflict resolution verbs of `INSERT OR <verb>`. */
export type InsertConflictVerb = "ABORT" | "FAIL" | "IGNORE" | "REPLACE" | "ROLLBACK";

/** How an insert is introduced: `INSERT [OR verb]` or `REPLACE`, never both. */
export interface InsertVerb {
  /** The `OR` verb. */
  readonly or?: InsertConflictVerb;
  /** Written `REPLACE INTO`, which does what `INSERT OR REPLACE INTO` does. */
  readonly replace?: true;
}

/** One `SET` item: `column = value` or `(columns) = row value`. */
export type Assignment<Self extends ExpressionNode = Expression> =
  | { readonly column: string; readonly value: Self }
  | { readonly columns: readonly string[]; readonly value: Self };

/** The columns that a `SET` item assigns. */
export const assignedColumns = (
  assignment: { readonly column: string } | { readonly columns: readonly string[] },
): readonly string[] => ("columns" in assignment ? assignment.columns : [assignment.column]);

/** A `SET` item with each column it assigns renamed by `rename`. */
export const renameAssigned = <A extends object>(
  assignment: A,
  rename: (column: string) => string,
): A => {
  const item = assignment as { readonly column?: string; readonly columns?: readonly string[] };
  return item.columns === undefined
    ? { ...assignment, column: rename(item.column!) }
    : { ...assignment, columns: item.columns.map(rename) };
};

/**
 * `SET` items with one column each: `(a, b) = (x, y)` is `a = x, b = y`. A value that is not a row
 * of as many values, such as a subquery, stays whole under each of its columns.
 */
export const columnAssignments = <Self extends ExpressionNode>(
  assignments: readonly Assignment<Self>[],
): readonly { readonly column: string; readonly value: Self }[] =>
  assignments.flatMap((assignment) => {
    if (!("columns" in assignment)) {
      return [assignment];
    }
    const { columns, value } = assignment;
    const row = value as { readonly _tag: string; readonly values?: readonly Self[] };
    const values =
      row._tag === "RowValueExpression" && row.values?.length === columns.length
        ? row.values
        : undefined;
    return columns.map((column, index) => ({ column, value: values?.[index] ?? value }));
  });

/** What an `ON CONFLICT` clause does. */
export type UpsertAction<Self extends ExpressionNode = Expression> =
  | { readonly _tag: "DoNothing" }
  | {
      readonly _tag: "DoUpdate";
      readonly assignments: readonly Assignment<Self>[];
      readonly where?: Self;
    };

/** `ON CONFLICT [(columns) [WHERE …]] DO NOTHING | DO UPDATE SET … [WHERE …]`. */
export interface Upsert<Self extends ExpressionNode = Expression> {
  readonly action: UpsertAction<Self>;
  readonly target?: { readonly columns: readonly IndexedColumn[]; readonly where?: Self };
}

/**
 * `[WITH …] INSERT [OR verb] | REPLACE INTO [schema.]table [AS alias] [(columns)]
 * SELECT … | VALUES … | WITH … | DEFAULT VALUES [ON CONFLICT …] [RETURNING …]`.
 */
export interface Insert<Self extends ExpressionNode = Expression> extends InsertVerb {
  readonly _tag: "Insert";
  /** The name of the table inside the upsert clauses. */
  readonly alias?: string;
  readonly columns?: readonly string[];
  /** The table's name. */
  readonly name: string;
  /** Absent for DEFAULT VALUES. */
  readonly query?: Query<Self>;
  /** The result columns of `RETURNING`; never a `table.*`. */
  readonly returning?: readonly ResultColumn<Self>[];
  readonly schema?: string;
  readonly upsert?: readonly Upsert<Self>[];
  /** The WITH clause before `INSERT` or `REPLACE`. */
  readonly with?: WithClause<Self>;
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

/** A query statement: it starts with SELECT, VALUES or WITH. */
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
  /** The query of a common table expression. */
  readonly cte: Codec<Query<Self>>;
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
  /** A statement that starts with WITH: a query, or an insert after the clause. */
  readonly withStatement: Codec<Insert<Self> | Select<Self>>;
}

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

const list = <A>(codec: Codec<A>) => repeat(codec, { min: 1, separator: punctuation(",", ", ") });

const orVerb = struct(
  {
    insert: keyword("INSERT"),
    or: optional(
      prefixed(
        keyword("OR"),
        keywordChoice(["ROLLBACK", "ABORT", "FAIL", "IGNORE", "REPLACE"]),
        " ",
      ),
    ),
  },
  " ",
);

const replaceVerb = keyword("REPLACE");

const readVerb = alternatives<InsertVerb, never, never>(
  transform(replaceVerb, {
    decode: (): InsertVerb => ({ replace: true }),
    encode: (): void => undefined,
  }),
  transform(orVerb, {
    decode: ({ or }): InsertVerb => (or === undefined ? {} : { or }),
    encode: (value: InsertVerb) => ({ insert: undefined, or: value.or }),
  }),
);

/** `INSERT [OR verb]` or `REPLACE`, without `INTO`. */
export const insertVerb: Codec<InsertVerb> = make<InsertVerb>({
  decode: readVerb.decode,
  encode: ({ or, replace }) => {
    if (!replace) {
      return orVerb.encode({ insert: undefined, or });
    }
    return or === undefined
      ? replaceVerb.encode(undefined)
      : Effect.fail(new EncodeError({ message: "REPLACE INTO has no OR verb" }));
  },
});

/** Builds `column = value` and `(columns) = row value`. */
const assignmentRule = <Self extends ExpressionNode>(
  expression: Codec<Self>,
  nameIdentifier: Codec<string>,
): Codec<Assignment<Self>> => {
  const value = prefixed(punctuation("="), expression, " ");
  const single = struct({ column: nameIdentifier, value }, " ");
  const row = struct({ columns: parenthesized(list(nameIdentifier)), value }, " ");
  const either = alternatives<Assignment<Self>, never, never>(
    single as Codec<Assignment<Self>>,
    row as Codec<Assignment<Self>>,
  );
  return make<Assignment<Self>>({
    decode: either.decode,
    encode: (item) => ("columns" in item ? row.encode(item) : single.encode(item)),
  });
};

/** Builds one `ON CONFLICT` clause. */
export const upsertRule = <Self extends ExpressionNode>(
  expression: Codec<Self>,
  { indexedColumn, names: { nameIdentifier } }: Pick<SqliteLexical, "indexedColumn" | "names">,
): Codec<Upsert<Self>> => {
  const where = optional(prefixed(keyword("WHERE"), expression, " "));
  const assignments = prefixed(
    keyword("SET"),
    list(assignmentRule(expression, nameIdentifier)),
    " ",
  );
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
  return transform(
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
};

/** `RETURNING` result columns. SQLite refuses `table.*` there. */
const returningRule = <Self extends ExpressionNode>(
  expression: Codec<Self>,
  lexical: SqliteLexical,
): Codec<readonly ResultColumn<Self>[]> => {
  const column = resultColumn(expression, "result", lexical);
  const refused = "RETURNING may not use table.*";
  const returned = make<ResultColumn<Self>>({
    decode: (cursor) =>
      Effect.flatMap(column.decode(cursor), (result) =>
        result.value._tag === "TableStarColumn"
          ? Effect.fail(parseError(cursor, "a result column that is not table.*", true))
          : Effect.succeed(result),
      ),
    encode: (value) =>
      value._tag === "TableStarColumn"
        ? Effect.fail(new EncodeError({ message: refused }))
        : column.encode(value),
  });
  return prefixed(keyword("RETURNING"), list(returned), " ");
};

/** Builds the data statements without terminator. */
export const dataStatementRules = <Self extends ExpressionNode>({
  cte,
  expression,
  from,
  lexical,
  query,
}: DataStatementRules<Self>): DataStatementCodecs<Self> => {
  const {
    names: { nameIdentifier },
    tableReference,
  } = lexical;
  const where = optional(prefixed(keyword("WHERE"), expression, " "));
  const assignment = struct(
    { column: nameIdentifier, value: prefixed(punctuation("="), expression, " ") },
    " ",
  );
  const assignments = prefixed(keyword("SET"), list(assignment), " ");
  const clause = withClause(cte, lexical);

  const defaultValues = transform(keywordSequence(["DEFAULT", "VALUES"]), {
    decode: () => ({ _tag: "DefaultValues" as const }),
    encode: (): void => undefined,
  });
  const body = transform(
    taggedUnion({
      DefaultValues: defaultValues,
      Query: transform(query, {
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
    struct(
      {
        with: optional(clause),
        verb: insertVerb,
        rest: commit(
          struct(
            {
              reference: prefixed(keyword("INTO"), tableReference, " "),
              alias: optional(prefixed(keyword("AS"), nameIdentifier, " ")),
              columns: optional(parenthesized(list(nameIdentifier))),
              query: body,
              upsert: repeat(upsertRule(expression, lexical), { join: " " }),
              returning: optional(returningRule(expression, lexical)),
            },
            " ",
          ),
        ),
      },
      " ",
    ),
    {
      decode: ({ rest, verb, with: definition }): Insert<Self> => {
        const { alias, columns, query: source, reference, returning, upsert: clauses } = rest;
        return {
          _tag: "Insert",
          ...reference,
          ...verb,
          ...(definition === undefined ? {} : { with: definition }),
          ...(alias === undefined ? {} : { alias }),
          ...(columns === undefined ? {} : { columns }),
          ...(source === undefined ? {} : { query: source }),
          ...(clauses.length === 0 ? {} : { upsert: clauses }),
          ...(returning === undefined ? {} : { returning }),
        };
      },
      encode: (value: Insert<Self>) => ({
        rest: {
          alias: value.alias,
          columns: value.columns,
          query: value.query,
          reference: referenceOf(value),
          returning: value.returning,
          upsert: value.upsert ?? [],
        },
        verb: value,
        with: value.with,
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

  const select = transform(query, {
    decode: (selected): Select<Self> => ({ _tag: "Select", query: selected }),
    encode: (value: Select<Self>) => value.query,
  });

  const inserted = tagged("Insert", insert);
  const selected = tagged("Select", select);
  const withStatement = make<Insert<Self> | Select<Self>>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const definition = yield* clause.decode(cursor);
        const verb = yield* Effect.result(insertVerb.decode(definition.next));
        const result = Result.isSuccess(verb)
          ? yield* inserted.decode(cursor)
          : yield* selected.decode(cursor);
        return read<Insert<Self> | Select<Self>>(result.value, result.next, result.nodes);
      }),
    encode: (value) => (value._tag === "Insert" ? inserted.encode(value) : selected.encode(value)),
  });

  return {
    delete: tagged("Delete", remove),
    insert: inserted,
    select: selected,
    update: tagged("Update", update),
    withStatement,
  };
};
