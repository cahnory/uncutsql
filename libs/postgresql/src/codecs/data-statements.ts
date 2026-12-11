// The data statements of migrations (ADR 0046 Decision 1, ADR 0054 Decision 5.1): UPDATE, DELETE,
// TRUNCATE, the SET, VALUES and ON CONFLICT parts of INSERT, RETURNING, and the refusal of DO.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import type { IndexTerm } from "./create-index.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  decodeRelationExpr,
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
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression, ScalarSubquery } from "./expression/types.ts";
import { keyword, operator, punctuation } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { FromItem, Query, ResultColumn, WithClause } from "./query/types.ts";
import { encodeWith, optionalWith } from "./query/with.ts";

/** `DEFAULT` where a value is written: a `VALUES` cell or the right side of an assignment. */
export interface DefaultValue {
  readonly _tag: "DefaultValue";
}

/** A written value: an expression, or `DEFAULT`. */
export type Value = DefaultValue | Expression;

/** One step of a subfield or subscript target, PostgreSQL's `indirection_el`. */
export type Indirection =
  | { readonly _tag: "FieldSelector"; readonly field: string }
  | { readonly _tag: "Slice"; readonly lower?: Expression; readonly upper?: Expression }
  | { readonly _tag: "Subscript"; readonly index: Expression };

/** What is written: a column, or a subfield or element of it, as PostgreSQL's `set_target`. */
export interface SetTarget {
  readonly column: string;
  /** At least one step when present. */
  readonly path?: readonly Indirection[];
}

/** `target = value`. */
export interface Assignment extends SetTarget {
  readonly value: Value;
}

/**
 * `(target, …) = [ROW] (value, …)` or `= (query)`. Exactly one of `query` and `values` is present.
 * `ROW` is not kept: it is written for one column only, where PostgreSQL requires it.
 */
export interface RowAssignment {
  readonly query?: Query;
  /** At least one target. */
  readonly targets: readonly SetTarget[];
  /** One value per target. */
  readonly values?: readonly Value[];
}

export type SetClause = Assignment | RowAssignment;

/** One column of a `SET` list: a row assignment gives each of its targets one. */
export interface AssignedColumn extends Assignment {
  /** Set for a target of `= (query)`, whose `value` is the whole query. */
  readonly fromQuery?: true;
}

export const assignedColumns = (clauses: readonly SetClause[]): readonly AssignedColumn[] =>
  clauses.flatMap((clause): readonly AssignedColumn[] => {
    if (!("targets" in clause)) {
      return [clause];
    }
    const { query, targets, values } = clause;
    return targets.map((target, index) =>
      query === undefined
        ? { ...target, value: values![index]! }
        : { ...target, fromQuery: true, value: { _tag: "ScalarSubquery", query } },
    );
  });

/**
 * What `ON CONFLICT` names: `ON CONSTRAINT name`, or `(term, …) [WHERE predicate]`, whose terms are
 * index terms without `ASC`, `DESC` or `NULLS`.
 */
export type ConflictTarget =
  | { readonly constraint: string }
  | {
      /** At least one term. */
      readonly terms: readonly IndexTerm[];
      readonly where?: Expression;
    };

/**
 * `ON CONFLICT [target] DO NOTHING | DO UPDATE SET … [WHERE condition]`. `update` is absent for
 * `DO NOTHING`; `DO UPDATE` always has a target.
 */
export interface OnConflict {
  readonly target?: ConflictTarget;
  readonly update?: {
    /** At least one clause. */
    readonly assignments: readonly SetClause[];
    readonly where?: Expression;
  };
}

/**
 * `RETURNING [WITH ({OLD | NEW} AS alias [, …])] output, …`, of `INSERT`, `UPDATE` and `DELETE`. An
 * output is `*`, `[schema.]name.*` or `expression [[AS] label]`.
 */
export interface Returning {
  /** The name of the new row, when `WITH` gives one. */
  readonly newAlias?: string;
  /** The name of the old row, when `WITH` gives one. */
  readonly oldAlias?: string;
  /** At least one output. */
  readonly outputs: readonly ResultColumn[];
}

/**
 * `[WITH …] UPDATE [ONLY] [schema.]name [[AS] alias] SET clause, … [FROM item] [WHERE condition |
 * WHERE CURRENT OF cursor] [RETURNING …]`. `name *` and `ONLY (name)` read as `name` and `ONLY
 * name`.
 */
export interface Update extends WithClause {
  readonly _tag: "Update";
  readonly alias?: string;
  /** At least one clause. */
  readonly assignments: readonly SetClause[];
  /** The cursor of `WHERE CURRENT OF`, never with `where`. */
  readonly cursor?: string;
  readonly from?: FromItem;
  readonly name: string;
  readonly only?: true;
  readonly returning?: Returning;
  readonly schema?: string;
  readonly where?: Expression;
}

/**
 * `[WITH …] DELETE FROM [ONLY] [schema.]name [[AS] alias] [USING item] [WHERE condition | WHERE
 * CURRENT OF cursor] [RETURNING …]`.
 */
export interface Delete extends WithClause {
  readonly _tag: "Delete";
  readonly alias?: string;
  /** The cursor of `WHERE CURRENT OF`, never with `where`. */
  readonly cursor?: string;
  readonly name: string;
  readonly only?: true;
  readonly returning?: Returning;
  readonly schema?: string;
  readonly using?: FromItem;
  readonly where?: Expression;
}

/**
 * `TRUNCATE [TABLE] [ONLY] name [*] [, …] [RESTART IDENTITY | CONTINUE IDENTITY] [CASCADE | RESTRICT]`.
 * The noise and the defaults are not kept: `TABLE`, `*`, `CONTINUE IDENTITY` and `RESTRICT`.
 */
export interface Truncate {
  readonly _tag: "Truncate";
  readonly cascade?: true;
  readonly restartIdentity?: true;
  /** At least one table. */
  readonly tables: readonly (QualifiedName & { readonly only?: true })[];
}

export const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

/** A committed error at the first of `words` that follows, as "not supported yet". */
export const rejectWords = (
  state: Reader,
  statement: string,
  words: readonly string[],
): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const word of words) {
      if (yield* peek(state, keyword(word))) {
        return yield* rejectAt(state.cursor, notYet(`${statement} ${word}`));
      }
    }
  });

const words = {
  as: keyword("AS"),
  cascade: keyword("CASCADE"),
  conflict: keyword("CONFLICT"),
  continueIdentity: phrase("CONTINUE IDENTITY"),
  currentOf: phrase("CURRENT OF"),
  default: keyword("DEFAULT"),
  delete: keyword("DELETE"),
  doNothing: phrase("DO NOTHING"),
  doUpdate: phrase("DO UPDATE"),
  from: keyword("FROM"),
  on: keyword("ON"),
  onConstraint: phrase("ON CONSTRAINT"),
  overriding: keyword("OVERRIDING"),
  restartIdentity: phrase("RESTART IDENTITY"),
  restrict: keyword("RESTRICT"),
  returning: keyword("RETURNING"),
  returningNew: keyword("NEW"),
  returningOld: keyword("OLD"),
  returningWith: keyword("WITH"),
  row: keyword("ROW"),
  set: keyword("SET"),
  systemValue: phrase("SYSTEM VALUE"),
  table: keyword("TABLE"),
  truncate: keyword("TRUNCATE"),
  update: keyword("UPDATE"),
  userValue: phrase("USER VALUE"),
  using: keyword("USING"),
  values: keyword("VALUES"),
  where: keyword("WHERE"),
};

const equals = operator("=");
const openBracket = punctuation("[");
const closeBracket = punctuation("]");
const colon = punctuation(":");

/** What the data statements are built from. */
export interface DataRules {
  readonly expression: Codec<Expression>;
  /** The FROM item read after `UPDATE … FROM` and `DELETE … USING`. */
  readonly from: Codec<FromItem>;
  readonly names: PostgresNames;
  readonly returning: Codec<Returning>;
  readonly withClause: Codec<WithClause>;
}

/** The `RETURNING` clause. */
export const returningRule = ({
  names,
  output,
}: {
  readonly names: PostgresNames;
  /** One output, as the result column of a `SELECT`. */
  readonly output: Codec<ResultColumn>;
}): Codec<Returning> => {
  /** `(OLD AS alias, NEW AS alias)`, each at most once. */
  const decodeAliases = (state: Reader) =>
    Effect.gen(function* () {
      const aliases: { newAlias?: string; oldAlias?: string } = {};
      yield* need(state, openParen);
      do {
        const start = state.cursor;
        const old = (yield* take(state, words.returningOld)) !== undefined;
        if (!old && (yield* take(state, words.returningNew)) === undefined) {
          return yield* rejectAt(start, "OLD or NEW");
        }
        const key = old ? "oldAlias" : "newAlias";
        if (aliases[key] !== undefined) {
          const word = old ? "OLD" : "NEW";
          return yield* rejectAt(
            start,
            `${word} once (PostgreSQL: ${word} cannot be specified multiple times)`,
          );
        }
        yield* need(state, words.as);
        aliases[key] = yield* need(state, names.columnId);
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
      return aliases;
    });
  return make<Returning>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* need(state, words.returning);
        const aliases =
          (yield* take(state, words.returningWith)) === undefined
            ? {}
            : yield* decodeAliases(state);
        const outputs: ResultColumn[] = [];
        do {
          outputs.push(yield* need(state, output));
        } while ((yield* take(state, comma)) !== undefined);
        return finish(state, { ...aliases, outputs });
      }),
    encode: ({ newAlias, oldAlias, outputs }) =>
      Effect.gen(function* () {
        const aliases: string[] = [];
        if (oldAlias !== undefined) {
          aliases.push(`OLD AS ${yield* names.columnId.encode(oldAlias)}`);
        }
        if (newAlias !== undefined) {
          aliases.push(`NEW AS ${yield* names.columnId.encode(newAlias)}`);
        }
        const printed: string[] = [];
        for (const item of yield* nonEmpty(outputs, "output")) {
          printed.push(yield* output.encode(item));
        }
        const renamed = aliases.length ? ` WITH (${aliases.join(", ")})` : "";
        return `RETURNING${renamed} ${printed.join(", ")}`;
      }),
  });
};

/** The optional `RETURNING` of a data statement. */
export const optionalReturning = (state: Reader, returning: Codec<Returning>) =>
  Effect.gen(function* () {
    return (yield* peek(state, words.returning))
      ? { returning: yield* need(state, returning) }
      : {};
  });

export const encodeReturning = (returning: Codec<Returning>, value: Returning | undefined) =>
  value === undefined
    ? Effect.succeed("")
    : Effect.map(returning.encode(value), (printed) => ` ${printed}`);

/** `DEFAULT` or an expression. */
export const valueRule = (expression: Codec<Expression>): Codec<Value> =>
  make<Value>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, words.default)) !== undefined) {
          return finish(state, { _tag: "DefaultValue" as const });
        }
        return finish(state, yield* need(state, expression));
      }),
    encode: (value) =>
      value._tag === "DefaultValue" ? Effect.succeed("DEFAULT") : expression.encode(value),
  });

/** The optional `OVERRIDING { SYSTEM | USER } VALUE` of an `INSERT`. */
export const decodeOverriding = (state: Reader) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.overriding)) === undefined) {
      return undefined;
    }
    if ((yield* take(state, words.systemValue)) !== undefined) {
      return "system" as const;
    }
    if ((yield* take(state, words.userValue)) !== undefined) {
      return "user" as const;
    }
    return yield* rejectAt(state.cursor, "SYSTEM VALUE or USER VALUE");
  });

export const encodeOverriding = (overriding: "system" | "user" | undefined): string =>
  overriding === undefined ? "" : ` OVERRIDING ${overriding.toUpperCase()} VALUE`;

/** `(value, …)`: one row of `VALUES`, or the right side of a row assignment. */
export const decodeValueList = (state: Reader, value: Codec<Value>) =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const values: Value[] = [];
    do {
      values.push(yield* need(state, value));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return values;
  });

export const encodeValueList = (value: Codec<Value>, values: readonly Value[]) =>
  Effect.gen(function* () {
    const cells: string[] = [];
    for (const cell of yield* nonEmpty(values, "value")) {
      cells.push(yield* value.encode(cell));
    }
    return `(${cells.join(", ")})`;
  });

/** `column` then its subfields, subscripts and slices. */
const setTargetRule = (names: PostgresNames, expression: Codec<Expression>): Codec<SetTarget> =>
  make<SetTarget>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const column = yield* need(state, names.columnId);
        const path: Indirection[] = [];
        while (true) {
          if ((yield* take(state, dot)) !== undefined) {
            path.push({ _tag: "FieldSelector", field: yield* need(state, names.columnLabel) });
          } else if ((yield* take(state, openBracket)) !== undefined) {
            const lower = (yield* peek(state, colon)) ? undefined : yield* need(state, expression);
            if ((yield* take(state, colon)) === undefined) {
              path.push({ _tag: "Subscript", index: lower! });
            } else {
              const upper = (yield* peek(state, closeBracket))
                ? undefined
                : yield* need(state, expression);
              path.push({
                _tag: "Slice",
                ...(lower === undefined ? {} : { lower }),
                ...(upper === undefined ? {} : { upper }),
              });
            }
            yield* need(state, closeBracket);
          } else {
            return finish(state, path.length === 0 ? { column } : { column, path });
          }
        }
      }),
    encode: ({ column, path = [] }) =>
      Effect.gen(function* () {
        let text = yield* names.columnId.encode(column);
        const bound = (value: Expression | undefined) =>
          value === undefined ? Effect.succeed("") : expression.encode(value);
        for (const step of path) {
          text +=
            step._tag === "FieldSelector"
              ? `.${yield* names.columnLabel.encode(step.field)}`
              : step._tag === "Subscript"
                ? `[${yield* expression.encode(step.index)}]`
                : `[${yield* bound(step.lower)}:${yield* bound(step.upper)}]`;
        }
        return text;
      }),
  });

/** `(target, …)`, at least one: an `INSERT` column list, or the left side of a row `SET`. */
export const targetListRule = (
  names: PostgresNames,
  expression: Codec<Expression>,
): Codec<readonly SetTarget[]> => {
  const target = setTargetRule(names, expression);
  return make<readonly SetTarget[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* need(state, openParen);
        const targets: SetTarget[] = [];
        do {
          targets.push(yield* need(state, target));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
        return finish(state, targets);
      }),
    encode: (targets) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        for (const item of yield* nonEmpty(targets, "column")) {
          parts.push(yield* target.encode(item));
        }
        return `(${parts.join(", ")})`;
      }),
  });
};

/** Why PostgreSQL refuses `DEFAULT` for a subfield or element, when `value` is one. */
export const defaultRefusal = (
  { path }: SetTarget,
  value: Value | undefined,
): string | undefined =>
  path === undefined || value?._tag !== "DefaultValue"
    ? undefined
    : `a value (PostgreSQL cannot set ${path[0]!._tag === "FieldSelector" ? "a subfield" : "an array element"} to DEFAULT)`;

/** `target = value` and `(target, …) = …`, at least one, separated by commas. */
export const assignmentsRule = (
  names: PostgresNames,
  expression: Codec<Expression>,
): Codec<readonly SetClause[]> => {
  const value = valueRule(expression);
  const target = setTargetRule(names, expression);
  const targets = targetListRule(names, expression);

  /** `[ROW] (value, …)` or `(query)`, the right side of a row assignment. */
  const decodeRow = (state: Reader, list: readonly SetTarget[]) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const row = (yield* take(state, words.row)) !== undefined;
      // A parenthesized query is an expression; a list of values is not.
      const found = row ? undefined : yield* Effect.option(expression.decode(state.cursor));
      if (found?._tag === "Some" && found.value.value._tag === "ScalarSubquery") {
        const subquery = yield* need(state, expression);
        return { query: (subquery as ScalarSubquery).query, targets: list };
      }
      const values = yield* decodeValueList(state, value);
      if (!row && values.length === 1) {
        return yield* rejectAt(start, "a sub-SELECT or ROW() expression");
      }
      if (values.length !== list.length) {
        return yield* rejectAt(start, "as many values as columns");
      }
      return { targets: list, values };
    });

  const decodeClause = (state: Reader) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const row = yield* peek(state, openParen);
      const list = row ? yield* need(state, targets) : [yield* need(state, target)];
      yield* need(state, equals);
      const clause: SetClause = row
        ? yield* decodeRow(state, list)
        : { ...list[0]!, value: yield* need(state, value) };
      for (const item of assignedColumns([clause])) {
        const refused = defaultRefusal(item, item.value);
        if (refused !== undefined) {
          return yield* rejectAt(start, refused);
        }
      }
      return clause;
    });

  const encodeClause = (clause: SetClause) =>
    Effect.gen(function* () {
      if (!("targets" in clause)) {
        const { value: written, ...left } = clause;
        return `${yield* target.encode(left)} = ${yield* value.encode(written)}`;
      }
      const left = yield* targets.encode(clause.targets);
      if ((clause.query === undefined) === (clause.values === undefined)) {
        return yield* encodeError("Expected exactly one of query and values");
      }
      if (clause.query !== undefined) {
        const source = yield* expression.encode({ _tag: "ScalarSubquery", query: clause.query });
        return `${left} = ${source}`;
      }
      if (clause.values!.length !== clause.targets.length) {
        return yield* encodeError("Expected as many values as columns");
      }
      const printed: string[] = [];
      for (const item of clause.values!) {
        printed.push(yield* value.encode(item));
      }
      return `${left} = ${printed.length === 1 ? "ROW " : ""}(${printed.join(", ")})`;
    });

  return make<readonly SetClause[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const clauses: SetClause[] = [];
        do {
          clauses.push(yield* decodeClause(state));
        } while ((yield* take(state, comma)) !== undefined);
        return finish(state, clauses);
      }),
    encode: (clauses) =>
      Effect.gen(function* () {
        const printed: string[] = [];
        for (const clause of yield* nonEmpty(clauses, "assignment")) {
          printed.push(yield* encodeClause(clause));
        }
        return printed.join(", ");
      }),
  });
};

/** `VALUES (value, …), …`: the rows of an INSERT. */
export const valuesRule = (value: Codec<Value>): Codec<readonly (readonly Value[])[]> =>
  make<readonly (readonly Value[])[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* need(state, words.values);
        const rows: Value[][] = [];
        do {
          rows.push(yield* decodeValueList(state, value));
        } while ((yield* take(state, comma)) !== undefined);
        return finish(state, rows);
      }),
    encode: (rows) =>
      Effect.gen(function* () {
        if (rows.length === 0 || rows.some((row) => row.length === 0)) {
          return yield* encodeError("Expected at least one value in each row");
        }
        const printed: string[] = [];
        for (const row of rows) {
          const cells: string[] = [];
          for (const cell of row) {
            cells.push(yield* value.encode(cell));
          }
          printed.push(`(${cells.join(", ")})`);
        }
        return `VALUES ${printed.join(", ")}`;
      }),
  });

/** The `ON CONFLICT` clause, read after the `ON`'s key word is peeked by the caller. */
export const onConflictRule = ({
  assignments,
  expression,
  names,
  term,
}: {
  readonly assignments: Codec<readonly SetClause[]>;
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly term: Codec<IndexTerm>;
}): Codec<OnConflict> => {
  /** `(term, …)`, refusing the ordering that PostgreSQL refuses here. */
  const decodeTerms = (state: Reader) =>
    Effect.gen(function* () {
      yield* need(state, openParen);
      const terms: IndexTerm[] = [];
      do {
        const start = state.cursor;
        const item = yield* need(state, term);
        if (item.order !== undefined || item.nulls !== undefined) {
          const what = item.order === undefined ? "NULLS FIRST/LAST" : "ASC/DESC";
          return yield* rejectAt(start, `a conflict target without ${what}`);
        }
        terms.push(item);
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
      return terms;
    });
  const encodeConflictTarget = (target: ConflictTarget) =>
    Effect.gen(function* () {
      if ("constraint" in target) {
        return ` ON CONSTRAINT ${yield* names.columnId.encode(target.constraint)}`;
      }
      const printed: string[] = [];
      for (const item of yield* nonEmpty(target.terms, "conflict target")) {
        printed.push(yield* term.encode(item));
      }
      const where =
        target.where === undefined ? "" : ` WHERE ${yield* expression.encode(target.where)}`;
      return ` (${printed.join(", ")})${where}`;
    });
  return make<OnConflict>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* need(state, words.on);
        yield* need(state, words.conflict);
        let target: OnConflict["target"];
        if ((yield* take(state, words.onConstraint)) !== undefined) {
          target = { constraint: yield* need(state, names.columnId) };
        } else if (yield* peek(state, openParen)) {
          const terms = yield* decodeTerms(state);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* need(state, expression);
          target = { terms, ...(where === undefined ? {} : { where }) };
        }
        if ((yield* take(state, words.doNothing)) !== undefined) {
          return finish(state, target === undefined ? {} : { target });
        }
        if ((yield* take(state, words.doUpdate)) === undefined) {
          return yield* rejectAt(state.cursor, "DO NOTHING or DO UPDATE");
        }
        if (target === undefined) {
          return yield* rejectAt(state.cursor, "a conflict target before DO UPDATE");
        }
        yield* need(state, words.set);
        const set = yield* need(state, assignments);
        const where =
          (yield* take(state, words.where)) === undefined
            ? undefined
            : yield* need(state, expression);
        return finish(state, {
          target,
          update: { assignments: set, ...(where === undefined ? {} : { where }) },
        });
      }),
    encode: (value) =>
      Effect.gen(function* () {
        let text = "ON CONFLICT";
        if (value.target !== undefined) {
          text += yield* encodeConflictTarget(value.target);
        }
        if (value.update === undefined) {
          return `${text} DO NOTHING`;
        }
        text += ` DO UPDATE SET ${yield* assignments.encode(value.update.assignments)}`;
        if (value.update.where !== undefined) {
          text += ` WHERE ${yield* expression.encode(value.update.where)}`;
        }
        return text;
      }),
  });
};

/** `relation_expr [[AS] alias]`, with the key word `stop` ending the name. */
export const decodeTarget = (names: PostgresNames, state: Reader, stop: Codec<void> | undefined) =>
  Effect.gen(function* () {
    const { only, value: target } = yield* decodeRelationExpr(
      state,
      decodeQualifiedName(names, state),
    );
    let alias: string | undefined;
    if (stop === undefined || !(yield* peek(state, stop))) {
      alias =
        (yield* take(state, words.as)) !== undefined
          ? yield* need(state, names.columnId)
          : (yield* take(state, names.columnId))?.value;
    }
    return { ...target, ...(only ? { only: true as const } : {}), ...(alias ? { alias } : {}) };
  });

export const encodeTarget = (
  names: PostgresNames,
  value: QualifiedName & { readonly alias?: string; readonly only?: true },
) =>
  Effect.gen(function* () {
    const target = yield* encodeQualifiedName(names, value);
    const alias =
      value.alias === undefined ? "" : ` AS ${yield* names.columnId.encode(value.alias)}`;
    return `${value.only ? "ONLY " : ""}${target}${alias}`;
  });

/** `WHERE condition` or `WHERE CURRENT OF cursor`, of `UPDATE` and `DELETE`. */
const optionalWhere = (names: PostgresNames, state: Reader, expression: Codec<Expression>) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.where)) === undefined) {
      return {};
    }
    return (yield* take(state, words.currentOf)) === undefined
      ? { where: yield* need(state, expression) }
      : { cursor: yield* need(state, names.columnId) };
  });

const encodeWhere = (
  names: PostgresNames,
  expression: Codec<Expression>,
  { cursor, where }: Pick<Update, "cursor" | "where">,
) =>
  Effect.gen(function* () {
    if (cursor !== undefined) {
      return ` WHERE CURRENT OF ${yield* names.columnId.encode(cursor)}`;
    }
    return where === undefined ? "" : ` WHERE ${yield* expression.encode(where)}`;
  });

export const updateRule = (rules: DataRules): Codec<Update> => {
  const { expression, from, names, returning, withClause } = rules;
  const assignments = assignmentsRule(names, expression);
  return located(
    "Update",
    make<Update>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const prefix = yield* optionalWith(state, withClause);
          if ((yield* take(state, words.update)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "UPDATE"));
          }
          const target = yield* decodeTarget(names, state, words.set);
          yield* need(state, words.set);
          const set = yield* need(state, assignments);
          const source =
            (yield* take(state, words.from)) === undefined
              ? {}
              : { from: yield* need(state, from) };
          const where = yield* optionalWhere(names, state, expression);
          const output = yield* optionalReturning(state, returning);
          return finish(state, {
            _tag: "Update" as const,
            ...prefix,
            ...target,
            assignments: set,
            ...source,
            ...where,
            ...output,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          let text = `${yield* encodeWith(withClause, value)}UPDATE ${yield* encodeTarget(names, value)} SET ${yield* assignments.encode(value.assignments)}`;
          if (value.from !== undefined) {
            text += ` FROM ${yield* from.encode(value.from)}`;
          }
          text += yield* encodeWhere(names, expression, value);
          return text + (yield* encodeReturning(returning, value.returning));
        }),
    }),
  );
};

export const deleteRule = (rules: DataRules): Codec<Delete> => {
  const { expression, from, names, returning, withClause } = rules;
  return located(
    "Delete",
    make<Delete>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const prefix = yield* optionalWith(state, withClause);
          if (
            (yield* take(state, words.delete)) === undefined ||
            (yield* take(state, words.from)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DELETE FROM"));
          }
          const target = yield* decodeTarget(names, state, undefined);
          const source =
            (yield* take(state, words.using)) === undefined
              ? {}
              : { using: yield* need(state, from) };
          const where = yield* optionalWhere(names, state, expression);
          const output = yield* optionalReturning(state, returning);
          return finish(state, {
            _tag: "Delete" as const,
            ...prefix,
            ...target,
            ...source,
            ...where,
            ...output,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          let text = `${yield* encodeWith(withClause, value)}DELETE FROM ${yield* encodeTarget(names, value)}`;
          if (value.using !== undefined) {
            text += ` USING ${yield* from.encode(value.using)}`;
          }
          text += yield* encodeWhere(names, expression, value);
          return text + (yield* encodeReturning(returning, value.returning));
        }),
    }),
  );
};

export const truncateRule = (names: PostgresNames): Codec<Truncate> =>
  located(
    "Truncate",
    make<Truncate>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.truncate)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "TRUNCATE"));
          }
          yield* take(state, words.table);
          const tables: Truncate["tables"][number][] = [];
          do {
            const { only, value } = yield* decodeRelationExpr(
              state,
              decodeQualifiedName(names, state),
            );
            tables.push(only ? { ...value, only: true } : value);
          } while ((yield* take(state, comma)) !== undefined);
          const restart = (yield* take(state, words.restartIdentity)) !== undefined;
          if (!restart) {
            yield* take(state, words.continueIdentity);
          }
          const cascade = (yield* take(state, words.cascade)) !== undefined;
          if (!cascade) {
            yield* take(state, words.restrict);
          }
          return finish(state, {
            _tag: "Truncate" as const,
            tables,
            ...(restart ? { restartIdentity: true as const } : {}),
            ...(cascade ? { cascade: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.tables.length === 0) {
            return yield* encodeError("Expected at least one table");
          }
          const printed: string[] = [];
          for (const table of value.tables) {
            printed.push(yield* encodeTarget(names, table));
          }
          const restart = value.restartIdentity ? " RESTART IDENTITY" : "";
          const cascade = value.cascade ? " CASCADE" : "";
          return `TRUNCATE TABLE ${printed.join(", ")}${restart}${cascade}`;
        }),
    }),
  );

/** The message of the `DO` refusal. */
export const doRefusal =
  "supported syntax (DO blocks are not supported yet: their body is PL/pgSQL, so write the statements directly)";
