import { Effect } from "effect";

import { attempt, encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { accessMethodExtension, extensionOperatorClassNames } from "../model/extensions/catalog.ts";
import { operatorClassNames } from "../model/operator-classes.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  dot,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  take,
  unsupported,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { storageClauseCodecs } from "./create-table/storage-clauses.ts";
import type { StorageParameter } from "./create-table/types.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/**
 * One index term: `column`, `(expr)` or a function call, then `[COLLATE collation] [opclass]
 * [ASC | DESC] [NULLS FIRST | LAST]`. A column is a `ColumnReference` without table, a function
 * call a `FunctionCall`, `ConditionalExpression` or `CAST(…)`; any other expression is written in
 * parentheses. Parentheses are not kept, so `(a)` and `a` are the same term. `opclass` is a
 * built-in operator class (ADR 0020 Decision 3) or one of the extension catalog (ADR 0026
 * Decision 3), with the qualifier as written.
 */
export interface IndexTerm {
  readonly collation?: string;
  readonly expression: Expression;
  readonly nulls?: "FIRST" | "LAST";
  readonly opclass?: OperatorClassName;
  /** `opclass (name = value, …)`, present exactly when the parentheses were written (ADR 0056 Decision 2). */
  readonly opclassParameters?: readonly StorageParameter[];
  readonly order?: "ASC" | "DESC";
}

/**
 * An operator class name. A built-in class is unqualified or qualified by `pg_catalog`; a class of
 * the extension catalog can be qualified by any one schema.
 */
export interface OperatorClassName {
  readonly name: string;
  readonly schema?: string;
}

/**
 * `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] name ON [schema.]table [USING method]
 * ( term [, …] ) [INCLUDE ( column [, …] )] [WHERE predicate]`. `concurrently` is present exactly
 * when `CONCURRENTLY` was written (ADR 0030 Decision 2). The index name is unqualified: the index lives in
 * its table's schema. `method` is the folded access method name, built-in (`IndexMethod`) or of the
 * extension catalog, present exactly when `USING` was
 * written (ADR 0020 Decision 1), so `USING btree` formats back as written. `include` holds the
 * included columns in written order, present exactly when `INCLUDE` was written (Decision 4).
 * `name` is absent when the index is written without one (ADR 0056 Decision 10.2), and `nulls`
 * is present exactly when `NULLS [NOT] DISTINCT` was written.
 */
export interface CreateIndex {
  readonly _tag: "CreateIndex";
  readonly concurrently?: true;
  readonly ifNotExists: boolean;
  readonly include?: readonly string[];
  readonly method?: string;
  readonly name?: string;
  readonly nulls?: "DISTINCT" | "NOT DISTINCT";
  /** `ON ONLY table`, present exactly when written (ADR 0056 Decision 5.5). */
  readonly only?: true;
  /** `WITH (…)`, present exactly when written. */
  readonly parameters?: readonly StorageParameter[];
  readonly schema?: string;
  readonly table: string;
  /** `TABLESPACE name`, present exactly when written. */
  readonly tablespace?: string;
  readonly terms: readonly IndexTerm[];
  readonly unique: boolean;
  readonly where?: Expression;
}

/** A `CreateIndex` with its name: written, derived by replay or generated. */
export type NamedCreateIndex = CreateIndex & { readonly name: string };

/** The codecs CREATE INDEX is built from. */
export interface CreateIndexRules {
  /** The expression of index terms. */
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  /** The expression of the `WHERE` predicate. */
  readonly predicate: Codec<Expression>;
}

const words = {
  asc: keyword("ASC"),
  collate: keyword("COLLATE"),
  concurrently: keyword("CONCURRENTLY"),
  create: keyword("CREATE"),
  desc: keyword("DESC"),
  ifNotExists: phrase("IF NOT EXISTS"),
  include: keyword("INCLUDE"),
  index: keyword("INDEX"),
  nullsDistinct: phrase("NULLS DISTINCT"),
  nullsFirst: phrase("NULLS FIRST"),
  nullsLast: phrase("NULLS LAST"),
  nullsNotDistinct: phrase("NULLS NOT DISTINCT"),
  on: keyword("ON"),
  only: keyword("ONLY"),
  unique: keyword("UNIQUE"),
  using: keyword("USING"),
  where: keyword("WHERE"),
  with: keyword("WITH"),
};

/**
 * The index access methods built into PostgreSQL 18 (`pg_am` with `amtype = 'i'`, ADR 0020
 * Decision 2). The methods of the extension catalog (`hnsw`, `ivfflat`) are accepted too.
 */
export const indexMethods = ["brin", "btree", "gin", "gist", "hash", "spgist"] as const;

/** A built-in index access method. */
export type IndexMethod = (typeof indexMethods)[number];

export const isIndexMethod = (name: unknown): name is IndexMethod =>
  (indexMethods as readonly unknown[]).includes(name);

/** Whether `name` is an access method the syntax accepts: built-in or of the extension catalog. */
const isAcceptedMethod = (name: unknown): boolean =>
  isIndexMethod(name) || (typeof name === "string" && accessMethodExtension(name) !== undefined);

/** The access method name after `USING`; an unknown one is a committed rejection. */
export const decodeIndexMethod = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<string, ParseError> =>
  Effect.gen(function* () {
    const start = state.cursor;
    const found = yield* need(state, names.columnId);
    if (!isAcceptedMethod(found)) {
      // A quoted name keeps its case, so `"GIN"` is unknown too, as in PostgreSQL.
      return yield* rejectAt(start, unsupported(`index access method ${found}`));
    }
    return found;
  });

/** Whether the syntax accepts the class: a catalog class, or a built-in one in `pg_catalog`. */
const isAcceptedClass = (name: string, schema: string | undefined): boolean =>
  extensionOperatorClassNames.has(name) ||
  (operatorClassNames.has(name) && (schema === undefined || schema === "pg_catalog"));

/** Whether `expression` is written without parentheses as a term: a column or a function call. */
const bare = (expression: Expression): boolean => {
  switch (expression._tag) {
    case "ColumnReference":
      return expression.table === undefined && expression.schema === undefined;
    case "FunctionCall":
    case "ConditionalExpression":
      return true;
    case "CastExpression":
      return expression.syntax === "CAST";
    default:
      return false;
  }
};

const termShape = "a column, a function call or a parenthesized expression";

/** Builds one index term, also an `ON CONFLICT` target. */
export const indexTermRule = ({
  expression,
  names,
}: Pick<CreateIndexRules, "expression" | "names">): Codec<IndexTerm> => {
  const storage = storageClauseCodecs(names);
  return make<IndexTerm>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        let value: Expression;
        let collation: string | undefined;
        if ((yield* take(state, openParen)) !== undefined) {
          value = yield* need(state, expression);
          yield* need(state, closeParen);
          collation = yield* decodeCollation(names, state);
        } else {
          const start = state.cursor;
          const from = state.nodes.length;
          const found = yield* take(state, expression);
          if (found === undefined) {
            return yield* Effect.fail(parseError(start, termShape));
          }
          value = found.value;
          // A bare column term: its `ColumnReference` node gets an `IndexColumn` child around the
          // `Identifier`, so rename finds the column by kind.
          const column = value._tag === "CollateExpression" ? value.expression : value;
          const outer = state.nodes[from];
          const holder = value._tag === "CollateExpression" ? outer?.children[0] : outer;
          if (
            holder?.kind === "ColumnReference" &&
            column._tag === "ColumnReference" &&
            column.table === undefined &&
            column.schema === undefined
          ) {
            const identifier = (yield* attempt(names.columnId, start))?.nodes[0];
            if (identifier !== undefined) {
              const wrapped = {
                ...holder,
                children: [
                  {
                    children: [identifier],
                    end: identifier.end,
                    kind: "IndexColumn",
                    start: identifier.start,
                  },
                ],
              };
              state.nodes[from] =
                value._tag === "CollateExpression"
                  ? { ...outer!, children: [wrapped, ...outer!.children.slice(1)] }
                  : wrapped;
            }
          }
          // The expression reads a trailing COLLATE; it belongs to the term.
          if (value._tag === "CollateExpression" && bare(value.expression)) {
            if (value.schema !== undefined) {
              return yield* rejectAt(start, "an unqualified collation");
            }
            collation = value.collation;
            value = value.expression;
          }
          if (!bare(value)) {
            return yield* rejectAt(start, termShape);
          }
        }
        const opclass =
          !(yield* peekOrdering(state)) && (yield* peek(state, names.columnId))
            ? yield* decodeOperatorClass(names, state)
            : undefined;
        const opclassParameters =
          opclass !== undefined && (yield* peek(state, openParen))
            ? yield* storage.readParameters(state)
            : undefined;
        const order =
          (yield* take(state, words.asc)) !== undefined
            ? "ASC"
            : (yield* take(state, words.desc)) !== undefined
              ? "DESC"
              : undefined;
        const nulls =
          (yield* take(state, words.nullsFirst)) !== undefined
            ? "FIRST"
            : (yield* take(state, words.nullsLast)) !== undefined
              ? "LAST"
              : undefined;
        return finish(state, {
          ...(collation === undefined ? {} : { collation }),
          expression: value,
          ...(nulls === undefined ? {} : { nulls }),
          ...(opclass === undefined ? {} : { opclass }),
          ...(opclassParameters === undefined ? {} : { opclassParameters }),
          ...(order === undefined ? {} : { order }),
        } as IndexTerm);
      }),
    encode: (term) =>
      Effect.gen(function* () {
        if (typeof term !== "object" || term === null || typeof term.expression !== "object") {
          return yield* encodeError("An index term needs an expression");
        }
        const value = term.expression;
        const parts = [
          value._tag === "ColumnReference" && bare(value)
            ? yield* names.columnId.encode(value.column)
            : bare(value)
              ? yield* expression.encode(value)
              : `(${yield* expression.encode(value)})`,
        ];
        if (term.collation !== undefined) {
          parts.push(`COLLATE ${yield* names.columnId.encode(term.collation)}`);
        }
        if (term.opclass !== undefined) {
          const { name, schema } = term.opclass;
          if (typeof name !== "string" || !isAcceptedClass(name, schema)) {
            return yield* encodeError(`Unknown operator class ${JSON.stringify(term.opclass)}`);
          }
          parts.push(
            yield* encodeQualifiedName(names, schema === undefined ? { name } : { name, schema }),
          );
          if (term.opclassParameters !== undefined) {
            parts[parts.length - 1] += yield* storage.encodeParameters(term.opclassParameters);
          }
        } else if (term.opclassParameters !== undefined) {
          return yield* encodeError("Operator class parameters need an operator class");
        }
        if (term.order !== undefined) {
          if (term.order !== "ASC" && term.order !== "DESC") {
            return yield* encodeError(`Unknown index term order ${String(term.order)}`);
          }
          parts.push(term.order);
        }
        if (term.nulls !== undefined) {
          if (term.nulls !== "FIRST" && term.nulls !== "LAST") {
            return yield* encodeError(`Unknown index term nulls ${String(term.nulls)}`);
          }
          parts.push(`NULLS ${term.nulls}`);
        }
        return parts.join(" ");
      }),
  });
};

/** `[COLLATE collation]` after a parenthesized term; a qualified collation is rejected. */
const decodeCollation = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<string | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.collate)) === undefined) {
      return undefined;
    }
    const collation = yield* need(state, names.columnId);
    if (yield* peek(state, dot)) {
      return yield* rejectAt(state.cursor, "an unqualified collation");
    }
    return collation;
  });

/**
 * `[schema.]opclass` after a term. A name that is neither built-in nor in the extension catalog, a
 * built-in class qualified by another schema than `pg_catalog` (a user-defined one) are rejected
 * with their name (ADR 0020 Decision 3, ADR 0026 Decision 3).
 */
const decodeOperatorClass = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<OperatorClassName, ParseError> =>
  Effect.gen(function* () {
    const start = state.cursor;
    const written = yield* decodeQualifiedName(names, state);
    const label = `operator class ${written.schema === undefined ? "" : `${written.schema}.`}${written.name}`;
    // A quoted name keeps its case, so `"TEXT_OPS"` is unknown too, as in PostgreSQL.
    if (!isAcceptedClass(written.name, written.schema)) {
      return yield* rejectAt(start, unsupported(label));
    }
    return written.schema === undefined
      ? { name: written.name }
      : { name: written.name, schema: written.schema };
  });

/** Whether an ordering clause (`ASC`, `DESC`, `NULLS FIRST | LAST`) starts at the reader. */
const peekOrdering = (state: Reader): Effect.Effect<boolean, ParseError> =>
  Effect.gen(function* () {
    for (const codec of [words.asc, words.desc, words.nullsFirst, words.nullsLast]) {
      if (yield* peek(state, codec)) {
        return true;
      }
    }
    return false;
  });

/**
 * Builds `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] name ON [schema.]table
 * [USING method] ( term [, …] ) [INCLUDE ( column [, …] )] [NULLS [NOT] DISTINCT]
 * [WITH ( parameter [= value] [, …] )] [TABLESPACE name] [WHERE predicate]`.
 * The name is optional except after `IF NOT EXISTS`. The predicate and parenthesized terms read the full
 * `expression`. The forms of ADR 0003 Decision 3's Out list and a method that is
 * neither in `indexMethods` nor in the extension catalog are rejected with committed errors; a qualified index name is a committed error
 * too, as in PostgreSQL.
 */
export const createIndexRule = (rules: CreateIndexRules): Codec<CreateIndex> => {
  const { names, predicate } = rules;
  const term = indexTermRule(rules);
  const storage = storageClauseCodecs(names);
  return located(
    "CreateIndex",
    make<CreateIndex>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE INDEX"));
          }
          const unique = (yield* take(state, words.unique)) !== undefined;
          if ((yield* take(state, words.index)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE INDEX"));
          }
          const concurrently = (yield* take(state, words.concurrently)) !== undefined;
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          // PostgreSQL's grammar: the name is optional, except after IF NOT EXISTS.
          const name =
            ifNotExists || !(yield* peek(state, words.on))
              ? yield* need(state, names.columnId)
              : undefined;
          if (name !== undefined && (yield* peek(state, dot))) {
            return yield* rejectAt(
              state.cursor,
              "ON (an index name cannot be qualified; the index lives in its table's schema)",
            );
          }
          yield* need(state, words.on);
          const only = (yield* take(state, words.only)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const method =
            (yield* take(state, words.using)) === undefined
              ? undefined
              : yield* decodeIndexMethod(names, state);
          yield* need(state, openParen);
          const terms: IndexTerm[] = [];
          do {
            terms.push(yield* need(state, term));
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          let include: string[] | undefined;
          if ((yield* take(state, words.include)) !== undefined) {
            // Only plain columns, as in PostgreSQL: no expression, collation or operator class.
            yield* need(state, openParen);
            include = [];
            do {
              include.push(yield* need(state, names.columnId));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          const nulls =
            (yield* take(state, words.nullsNotDistinct)) !== undefined
              ? ("NOT DISTINCT" as const)
              : (yield* take(state, words.nullsDistinct)) !== undefined
                ? ("DISTINCT" as const)
                : undefined;
          const parameters =
            (yield* take(state, words.with)) === undefined
              ? undefined
              : yield* storage.readParameters(state);
          const tablespace = yield* storage.readTablespace(state);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* need(state, predicate);
          return finish(state, {
            _tag: "CreateIndex" as const,
            ...(concurrently ? { concurrently: true as const } : {}),
            ifNotExists,
            ...(include === undefined ? {} : { include }),
            ...(method === undefined ? {} : { method }),
            ...(name === undefined ? {} : { name }),
            ...(nulls === undefined ? {} : { nulls }),
            ...(only ? { only: true as const } : {}),
            ...(parameters === undefined ? {} : { parameters }),
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            table: target.name,
            ...(tablespace === undefined ? {} : { tablespace }),
            terms,
            unique,
            ...(where === undefined ? {} : { where }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const parts: string[] = [];
          for (const item of yield* nonEmpty(value.terms, "index term")) {
            parts.push(yield* term.encode(item));
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          if (value.method !== undefined && !isAcceptedMethod(value.method)) {
            return yield* encodeError(`Unknown index access method ${String(value.method)}`);
          }
          const included: string[] = [];
          if (value.include !== undefined) {
            for (const column of yield* nonEmpty(value.include, "included column")) {
              included.push(yield* names.columnId.encode(column));
            }
          }
          return [
            `CREATE ${value.unique === true ? "UNIQUE " : ""}INDEX `,
            value.concurrently === true ? "CONCURRENTLY " : "",
            value.ifNotExists === true ? "IF NOT EXISTS " : "",
            value.name === undefined ? "" : `${yield* names.columnId.encode(value.name)} `,
            `ON ${value.only === true ? "ONLY " : ""}${target} `,
            value.method === undefined ? "" : `USING ${value.method} `,
            `(${parts.join(", ")})`,
            value.include === undefined ? "" : ` INCLUDE (${included.join(", ")})`,
            value.nulls === undefined ? "" : ` NULLS ${value.nulls}`,
            value.parameters === undefined
              ? ""
              : ` WITH ${yield* storage.encodeParameters(value.parameters)}`,
            value.tablespace === undefined
              ? ""
              : ` ${yield* storage.encodeTablespace(value.tablespace)}`,
            value.where === undefined ? "" : ` WHERE ${yield* predicate.encode(value.where)}`,
          ].join("");
        }),
    }),
  );
};
