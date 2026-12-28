// `EXPLAIN` (ADR 0075 Decision 10.1), as PostgreSQL 18's `ExplainStmt`: every option and the
// statements of `ExplainableStmt`. An option no AST holds is refused here with the message of
// `ParseExplainOptionList`; combinations are replay's.
import { Effect } from "effect";

import { attempt, encodeError, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError } from "@uncutsql/codec";

import { trivia } from "../lexer/trivia.ts";
import { need, openParen, statementCodec, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import type { CreateTableAs } from "./create-table/types.ts";
import type { CreateView } from "./create-view.ts";
import type { DeclareCursor } from "./cursor.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { Execute } from "./prepared.ts";
import type { RefreshMaterializedView } from "./refresh-materialized-view.ts";
import type { Preparable } from "./session-data.ts";
import { booleanOf, readUtilityOptions, takeAnalyze, textOf } from "./utility-options.ts";
import type { Argument } from "./utility-options.ts";

const serializeValues = ["none", "text", "binary"] as const;
const formatValues = ["text", "xml", "json", "yaml"] as const;

/** The options of `EXPLAIN`. A written `false` is kept. */
export interface ExplainOptions {
  readonly analyze?: boolean;
  readonly buffers?: boolean;
  readonly costs?: boolean;
  readonly format?: (typeof formatValues)[number];
  readonly genericPlan?: boolean;
  readonly memory?: boolean;
  readonly serialize?: (typeof serializeValues)[number];
  readonly settings?: boolean;
  readonly summary?: boolean;
  readonly timing?: boolean;
  readonly verbose?: boolean;
  readonly wal?: boolean;
}

/** PostgreSQL's `ExplainableStmt`. A `CreateView` is a materialized view. */
export type ExplainableStatement =
  | CreateTableAs
  | CreateView
  | DeclareCursor
  | Execute
  | Preparable
  | RefreshMaterializedView;

/** `EXPLAIN [(option, …)] statement`; `ANALYZE` and `VERBOSE` before the statement are options. */
export interface Explain {
  readonly _tag: "Explain";
  /** At least one option when present. */
  readonly options?: ExplainOptions;
  readonly statement: ExplainableStatement;
}

type OptionKind = "boolean" | "format" | "serialize";

/** PostgreSQL's name, the key and the kind of each option, in the order they are written. */
const optionTable: readonly (readonly [string, keyof ExplainOptions, OptionKind])[] = [
  ["analyze", "analyze", "boolean"],
  ["verbose", "verbose", "boolean"],
  ["costs", "costs", "boolean"],
  ["settings", "settings", "boolean"],
  ["generic_plan", "genericPlan", "boolean"],
  ["buffers", "buffers", "boolean"],
  ["serialize", "serialize", "serialize"],
  ["wal", "wal", "boolean"],
  ["timing", "timing", "boolean"],
  ["summary", "summary", "boolean"],
  ["memory", "memory", "boolean"],
  ["format", "format", "format"],
];

const words = {
  explain: keyword("EXPLAIN"),
  select: keyword("SELECT"),
  table: keyword("TABLE"),
  values: keyword("VALUES"),
  verbose: keyword("VERBOSE"),
  with: keyword("WITH"),
};
const creating = keyword("CREATE");
const declaring = keyword("DECLARE");
const executing = keyword("EXECUTE");
const refreshing = keyword("REFRESH");

const among = <A extends string>(values: readonly A[], text: string): A | undefined =>
  values.find((value) => value === text);

/** The value an option holds, or why it has none, in PostgreSQL's words. */
const valueOf = (
  name: string,
  kind: OptionKind,
  argument: Argument | undefined,
): { readonly value: boolean | string } | { readonly refused: string } => {
  if (kind === "boolean") {
    const value = booleanOf(argument);
    return value === undefined ? { refused: `${name} requires a Boolean value` } : { value };
  }
  if (argument === undefined) {
    return kind === "serialize" ? { value: "text" } : { refused: `${name} requires a parameter` };
  }
  const text = textOf(argument);
  const value =
    kind === "format"
      ? among(formatValues, text)
      : among(serializeValues, text === "off" ? "none" : text);
  return value === undefined
    ? { refused: `unrecognized value for EXPLAIN option "${name}": "${text}"` }
    : { value };
};

/** Whether `codec` matches at `cursor`. */
const matches = (codec: Codec<void>, cursor: Cursor) =>
  Effect.map(attempt(codec, cursor), (found) => found !== undefined);

/**
 * Whether the `(` at the cursor opens a parenthesized query and not the options: another `(`,
 * `SELECT`, `WITH`, `TABLE` or `VALUES (` follows. `values` alone is an option name.
 */
const opensQuery = (cursor: Cursor) =>
  Effect.gen(function* () {
    const open = yield* attempt(openParen, cursor);
    if (open === undefined) {
      return false;
    }
    const { next } = open;
    for (const codec of [openParen, words.select, words.with, words.table]) {
      if (yield* matches(codec, next)) {
        return true;
      }
    }
    const values = yield* attempt(words.values, next);
    return values !== undefined && (yield* matches(openParen, values.next));
  });

export interface ExplainRules {
  readonly createTableAs: Codec<CreateTableAs>;
  readonly createView: Codec<CreateView>;
  readonly declareCursor: Codec<DeclareCursor>;
  readonly execute: Codec<Execute>;
  readonly names: PostgresNames;
  readonly preparable: Codec<Preparable>;
  readonly refreshMaterializedView: Codec<RefreshMaterializedView>;
}

export const explainRule = ({
  createTableAs,
  createView,
  declareCursor,
  execute,
  names,
  preparable,
  refreshMaterializedView,
}: ExplainRules): Codec<Explain> => {
  const inner = (
    state: Reader,
  ): Effect.Effect<ExplainableStatement, ReturnType<typeof parseError>> =>
    Effect.gen(function* () {
      const { next } = yield* trivia.decode(state.cursor);
      if (yield* matches(creating, next)) {
        const table = yield* take(state, createTableAs);
        if (table !== undefined) {
          return table.value;
        }
        const at = state.cursor;
        const view = yield* need(state, createView);
        return view.materialized === true ? view : yield* rejectAt(at, "a statement EXPLAIN takes");
      }
      if (yield* matches(declaring, next)) {
        return yield* need(state, declareCursor);
      }
      if (yield* matches(executing, next)) {
        return yield* need(state, execute);
      }
      if (yield* matches(refreshing, next)) {
        return yield* need(state, refreshMaterializedView);
      }
      return yield* need(state, preparable);
    });
  const encodeInner = (value: ExplainableStatement): Effect.Effect<string, EncodeError> => {
    switch (value._tag) {
      case "CreateTableAs":
        return createTableAs.encode(value);
      case "CreateView":
        return value.materialized === true
          ? createView.encode(value)
          : encodeError("EXPLAIN takes no view but a materialized one");
      case "DeclareCursor":
        return declareCursor.encode(value);
      case "Execute":
        return execute.encode(value);
      case "RefreshMaterializedView":
        return refreshMaterializedView.encode(value);
      default:
        return preparable.encode(value);
    }
  };
  return statementCodec<Explain>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.explain)) === undefined) {
          return yield* Effect.fail(parseError(start, "EXPLAIN"));
        }
        let options: ExplainOptions | undefined;
        if (yield* takeAnalyze(state)) {
          const verbose = (yield* take(state, words.verbose)) !== undefined;
          options = { analyze: true, ...(verbose ? { verbose: true } : {}) };
        } else if ((yield* take(state, words.verbose)) !== undefined) {
          options = { verbose: true };
        } else if (!(yield* opensQuery(state.cursor))) {
          if ((yield* take(state, openParen)) !== undefined) {
            options = yield* readUtilityOptions<ExplainOptions, OptionKind>(
              names,
              state,
              "EXPLAIN",
              optionTable,
              valueOf,
            );
          }
        }
        const statement = yield* inner(state);
        return {
          _tag: "Explain" as const,
          ...(options === undefined ? {} : { options }),
          statement,
        };
      }),
    (value) =>
      Effect.gen(function* () {
        const statement = yield* encodeInner(value.statement);
        if (value.options === undefined) {
          return `EXPLAIN ${statement}`;
        }
        const record = value.options as Readonly<Record<string, unknown>>;
        const unknown = Object.keys(record).find(
          (key) => !optionTable.some(([, known]) => known === key),
        );
        if (unknown !== undefined) {
          return yield* encodeError(`${unknown} is not an option of EXPLAIN`);
        }
        const parts: string[] = [];
        for (const [name, key, kind] of optionTable) {
          const found = record[key];
          if (found === undefined) {
            continue;
          }
          const written = name.toUpperCase();
          if (kind === "boolean") {
            if (typeof found !== "boolean") {
              return yield* encodeError(`${written} is a Boolean`);
            }
            parts.push(found ? written : `${written} false`);
          } else {
            const values: readonly string[] = kind === "format" ? formatValues : serializeValues;
            if (typeof found !== "string" || !values.includes(found)) {
              return yield* encodeError(`${written} is one of ${values.join(", ")}`);
            }
            parts.push(`${written} ${found.toUpperCase()}`);
          }
        }
        if (parts.length === 0) {
          return yield* encodeError("Expected at least one EXPLAIN option");
        }
        return `EXPLAIN (${parts.join(", ")}) ${statement}`;
      }),
  );
};
