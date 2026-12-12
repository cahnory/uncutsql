// `MERGE` (ADR 0054 Decision 5.3).
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, need, nonEmpty, peek, phrase, reader, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import {
  assignmentsRule,
  decodeOverriding,
  decodeTarget,
  decodeValueList,
  defaultRefusal,
  encodeOverriding,
  encodeReturning,
  encodeTarget,
  encodeValueList,
  optionalReturning,
  targetListRule,
  valueRule,
} from "./data-statements.ts";
import type { Returning, SetClause, SetTarget, Value } from "./data-statements.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, punctuation } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TableExpression, WithClause } from "./query/types.ts";
import { encodeWith, optionalWith } from "./query/with.ts";

/**
 * `INSERT [(target, …)] [OVERRIDING { SYSTEM | USER } VALUE] VALUES (value, …)`, or `INSERT DEFAULT
 * VALUES`, which PostgreSQL reads with neither a column list nor `OVERRIDING`. Exactly one of
 * `values` and `defaultValues` is present.
 */
export interface MergeInsert {
  readonly _tag: "MergeInsert";
  readonly columns?: readonly SetTarget[];
  readonly defaultValues?: true;
  readonly overriding?: "system" | "user";
  readonly values?: readonly Value[];
}

export type MergeAction =
  | MergeInsert
  | { readonly _tag: "MergeDelete" }
  | { readonly _tag: "MergeDoNothing" }
  | {
      readonly _tag: "MergeUpdate";
      /** At least one clause. */
      readonly assignments: readonly SetClause[];
    };

/**
 * `WHEN kind [AND condition] THEN action`. `INSERT` goes with `notMatched` only, `UPDATE` and
 * `DELETE` with the two others. `BY TARGET` is not kept.
 */
export interface MergeWhen {
  readonly action: MergeAction;
  readonly condition?: Expression;
  readonly kind: "matched" | "notMatched" | "notMatchedBySource";
}

/**
 * `[WITH …] MERGE INTO [ONLY] [schema.]name [[AS] alias] USING source ON condition when …
 * [RETURNING …]`. `name *` and `ONLY (name)` read as `name` and `ONLY name`. As in PostgreSQL, the
 * `WITH` is never `RECURSIVE`.
 */
export interface Merge extends WithClause {
  readonly _tag: "Merge";
  readonly alias?: string;
  readonly name: string;
  readonly on: Expression;
  readonly only?: true;
  readonly returning?: Returning;
  readonly schema?: string;
  /** One `FROM` item, never a list. */
  readonly source: TableExpression;
  /** At least one clause. */
  readonly whens: readonly MergeWhen[];
}

const words = {
  and: keyword("AND"),
  defaultValues: phrase("DEFAULT VALUES"),
  delete: keyword("DELETE"),
  doNothing: phrase("DO NOTHING"),
  insert: keyword("INSERT"),
  into: keyword("INTO"),
  merge: keyword("MERGE"),
  on: keyword("ON"),
  set: keyword("SET"),
  thenWord: keyword("THEN"),
  update: keyword("UPDATE"),
  using: keyword("USING"),
  values: keyword("VALUES"),
  when: keyword("WHEN"),
};

const openParen = punctuation("(");

/** The `WHEN` heads, each before the heads it starts with. */
const kinds = [
  [phrase("NOT MATCHED BY SOURCE"), "notMatchedBySource"],
  [phrase("NOT MATCHED BY TARGET"), "notMatched"],
  [phrase("NOT MATCHED"), "notMatched"],
  [keyword("MATCHED"), "matched"],
] as const;

const kindText: Readonly<Record<MergeWhen["kind"], string>> = {
  matched: "MATCHED",
  notMatched: "NOT MATCHED",
  notMatchedBySource: "NOT MATCHED BY SOURCE",
};

const unreachable = "unreachable WHEN clause specified after unconditional WHEN clause";
const recursiveRefusal = "WITH RECURSIVE is not supported for MERGE statement";

/** Whether a clause follows one of its kind that has no condition. */
const isUnreachable = (before: readonly MergeWhen[], { kind }: MergeWhen): boolean =>
  before.some((when) => when.kind === kind && when.condition === undefined);

/** Whether PostgreSQL reads `action` after a `WHEN` of `kind`. */
const goesWith = (kind: MergeWhen["kind"], action: MergeAction["_tag"]): boolean =>
  action === "MergeDoNothing" || (action === "MergeInsert") === (kind === "notMatched");

export const mergeRule = ({
  expression,
  names,
  returning,
  source,
  withClause,
}: {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  /** `RETURNING`, whose outputs also read `merge_action()`. */
  readonly returning: Codec<Returning>;
  /** One `FROM` item, never a list. */
  readonly source: Codec<TableExpression>;
  readonly withClause: Codec<WithClause>;
}): Codec<Merge> => {
  const assignments = assignmentsRule(names, expression);
  const columns = targetListRule(names, expression);
  const value = valueRule(expression);

  /** What follows `INSERT`. */
  const decodeInsert = (state: Reader) =>
    Effect.gen(function* () {
      if ((yield* take(state, words.defaultValues)) !== undefined) {
        return { _tag: "MergeInsert" as const, defaultValues: true as const };
      }
      const listStart = state.cursor;
      const list = (yield* peek(state, openParen)) ? yield* need(state, columns) : undefined;
      const overriding = yield* decodeOverriding(state);
      yield* need(state, words.values);
      const values = yield* decodeValueList(state, value);
      for (const [at, item] of (list ?? []).entries()) {
        const refused = defaultRefusal(item, values[at]);
        if (refused !== undefined) {
          return yield* rejectAt(listStart, refused);
        }
      }
      return {
        _tag: "MergeInsert" as const,
        ...(list === undefined ? {} : { columns: list }),
        ...(overriding === undefined ? {} : { overriding }),
        values,
      };
    });

  const decodeAction = (state: Reader, kind: MergeWhen["kind"]) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const expected =
        kind === "notMatched" ? "INSERT or DO NOTHING" : "UPDATE, DELETE or DO NOTHING";
      if ((yield* take(state, words.doNothing)) !== undefined) {
        return { _tag: "MergeDoNothing" as const };
      }
      if ((yield* take(state, words.insert)) !== undefined) {
        return goesWith(kind, "MergeInsert")
          ? yield* decodeInsert(state)
          : yield* rejectAt(start, expected);
      }
      if (!goesWith(kind, "MergeDelete")) {
        return yield* rejectAt(start, expected);
      }
      if ((yield* take(state, words.delete)) !== undefined) {
        return { _tag: "MergeDelete" as const };
      }
      if ((yield* take(state, words.update)) === undefined) {
        return yield* rejectAt(start, expected);
      }
      yield* need(state, words.set);
      return { _tag: "MergeUpdate" as const, assignments: yield* need(state, assignments) };
    });

  /** What follows `WHEN`. */
  const decodeWhen = (state: Reader) =>
    Effect.gen(function* () {
      let kind: MergeWhen["kind"] | undefined;
      for (const [head, found] of kinds) {
        if ((yield* take(state, head)) !== undefined) {
          kind = found;
          break;
        }
      }
      if (kind === undefined) {
        return yield* rejectAt(state.cursor, "MATCHED or NOT MATCHED");
      }
      const condition =
        (yield* take(state, words.and)) === undefined ? undefined : yield* need(state, expression);
      yield* need(state, words.thenWord);
      const action: MergeAction = yield* decodeAction(state, kind);
      return { action, ...(condition === undefined ? {} : { condition }), kind };
    });

  const encodeAction = (action: MergeAction) =>
    Effect.gen(function* () {
      switch (action._tag) {
        case "MergeDelete":
          return "DELETE";
        case "MergeDoNothing":
          return "DO NOTHING";
        case "MergeUpdate":
          return `UPDATE SET ${yield* assignments.encode(action.assignments)}`;
        case "MergeInsert": {
          const { columns: list, defaultValues, overriding, values } = action;
          if ((defaultValues === true) === (values !== undefined)) {
            return yield* encodeError("Expected exactly one of values and defaultValues");
          }
          if (defaultValues === true) {
            return list === undefined && overriding === undefined
              ? "INSERT DEFAULT VALUES"
              : yield* encodeError("DEFAULT VALUES takes no column list and no OVERRIDING");
          }
          const targets = list === undefined ? "" : ` ${yield* columns.encode(list)}`;
          const row = yield* encodeValueList(value, values!);
          return `INSERT${targets}${encodeOverriding(overriding)} VALUES ${row}`;
        }
      }
    });

  return located(
    "Merge",
    make<Merge>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const prefix = yield* optionalWith(state, withClause);
          if (
            (yield* take(state, words.merge)) === undefined ||
            (yield* take(state, words.into)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "MERGE INTO"));
          }
          if (prefix.recursive) {
            return yield* rejectAt(
              cursor,
              `WITH without RECURSIVE (PostgreSQL: ${recursiveRefusal})`,
            );
          }
          const target = yield* decodeTarget(names, state, words.using);
          yield* need(state, words.using);
          const from = yield* need(state, source);
          yield* need(state, words.on);
          const on = yield* need(state, expression);
          const whens: MergeWhen[] = [];
          for (;;) {
            const start = state.cursor;
            if ((yield* take(state, words.when)) === undefined) {
              break;
            }
            const when = yield* decodeWhen(state);
            if (isUnreachable(whens, when)) {
              return yield* rejectAt(start, `a reachable WHEN clause (PostgreSQL: ${unreachable})`);
            }
            whens.push(when);
          }
          if (whens.length === 0) {
            return yield* rejectAt(state.cursor, "WHEN");
          }
          const output = yield* optionalReturning(state, returning);
          return finish(state, {
            _tag: "Merge" as const,
            ...prefix,
            ...target,
            on,
            source: from,
            whens,
            ...output,
          });
        }),
      encode: (merge) =>
        Effect.gen(function* () {
          if (merge.recursive !== undefined) {
            return yield* encodeError(recursiveRefusal);
          }
          let text = `${yield* encodeWith(withClause, merge)}MERGE INTO ${yield* encodeTarget(names, merge)} USING ${yield* source.encode(merge.source)} ON ${yield* expression.encode(merge.on)}`;
          const whens = yield* nonEmpty(merge.whens, "WHEN clause");
          for (const [at, when] of whens.entries()) {
            const { action, condition, kind } = when;
            if (isUnreachable(whens.slice(0, at), when)) {
              return yield* encodeError(unreachable);
            }
            if (!goesWith(kind, action._tag)) {
              return yield* encodeError(`${action._tag} does not go with WHEN ${kindText[kind]}`);
            }
            const and =
              condition === undefined ? "" : ` AND ${yield* expression.encode(condition)}`;
            text += ` WHEN ${kindText[kind]}${and} THEN ${yield* encodeAction(action)}`;
          }
          return text + (yield* encodeReturning(returning, merge.returning));
        }),
    }),
  );
};
