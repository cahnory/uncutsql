// `( window_definition )` and the `WINDOW` clause. The definition codec is the one `OVER (…)` takes.
import { Effect } from "effect";

import { attempt, encodeError, located, make } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { quotedIdentifier } from "../../lexer/identifier.ts";
import {
  closeParen,
  comma,
  finish,
  need,
  nonEmpty,
  openParen,
  phrase,
  reader,
  take,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { FrameBound, NamedWindow, OrderTerm, WindowDefinition, WindowFrame } from "./types.ts";

/** The codecs a window definition is built from. */
export interface WindowRules {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly orderTerm: Codec<OrderTerm>;
}

const words = {
  and: keyword("AND"),
  as: keyword("AS"),
  between: keyword("BETWEEN"),
  by: keyword("BY"),
  exclude: keyword("EXCLUDE"),
  following: keyword("FOLLOWING"),
  noOthers: phrase("NO OTHERS"),
  orderBy: phrase("ORDER BY"),
  partition: keyword("PARTITION"),
  preceding: keyword("PRECEDING"),
};

const modes: readonly (readonly [Codec<void>, WindowFrame["mode"]])[] = [
  [keyword("RANGE"), "RANGE"],
  [keyword("ROWS"), "ROWS"],
  [keyword("GROUPS"), "GROUPS"],
];

/** The bounds without an offset. They go first: an offset could read their words as names. */
const fixedBounds: readonly (readonly [Codec<void>, FrameBound["bound"]])[] = [
  [phrase("UNBOUNDED PRECEDING"), "UNBOUNDED PRECEDING"],
  [phrase("UNBOUNDED FOLLOWING"), "UNBOUNDED FOLLOWING"],
  [phrase("CURRENT ROW"), "CURRENT ROW"],
];

const exclusions: readonly (readonly [Codec<void>, NonNullable<WindowFrame["exclude"]>])[] = [
  [phrase("CURRENT ROW"), "CURRENT ROW"],
  [keyword("GROUP"), "GROUP"],
  [keyword("TIES"), "TIES"],
];

/**
 * Words that start a clause of a definition, so that an existing window of such a name is quoted.
 * `ORDER` is reserved and always is.
 */
const clauseWords: ReadonlySet<string> = new Set(["groups", "partition", "range", "rows"]);

/** Why PostgreSQL refuses the bounds of a frame, in its words. */
const frameError = ({ end, start }: WindowFrame): string | undefined => {
  if (start.bound === "UNBOUNDED FOLLOWING") {
    return "frame start cannot be UNBOUNDED FOLLOWING";
  }
  if (end === undefined) {
    return start.bound === "FOLLOWING"
      ? "frame starting from following row cannot end with current row"
      : undefined;
  }
  if (end.bound === "UNBOUNDED PRECEDING") {
    return "frame end cannot be UNBOUNDED PRECEDING";
  }
  if (start.bound === "CURRENT ROW" && end.bound === "PRECEDING") {
    return "frame starting from current row cannot have preceding rows";
  }
  return start.bound === "FOLLOWING" && (end.bound === "PRECEDING" || end.bound === "CURRENT ROW")
    ? "frame starting from following row cannot have preceding rows"
    : undefined;
};

/**
 * Why PostgreSQL refuses the last window of `windows` after the ones before it, in its words:
 * names, what a copy of an existing window may add, and what a frame needs of `ORDER BY`.
 */
export const windowError = (windows: readonly NamedWindow[]): string | undefined => {
  /** The number of `ORDER BY` terms of each window, its own or the copied ones. */
  const ordered = new Map<string, number>();
  const framed = new Set<string>();
  for (const [at, { definition, name }] of windows.entries()) {
    const { existing, frame, orderBy, partitionBy } = definition;
    const last = at === windows.length - 1;
    if (last && ordered.has(name)) {
      return `window "${name}" is already defined`;
    }
    const copied = existing === undefined ? 0 : ordered.get(existing);
    const terms = orderBy?.length ?? copied ?? 0;
    if (last) {
      if (copied === undefined) {
        return `window "${existing}" does not exist`;
      }
      if (existing !== undefined && partitionBy !== undefined) {
        return `cannot override PARTITION BY clause of window "${existing}"`;
      }
      if (orderBy !== undefined && copied > 0) {
        return `cannot override ORDER BY clause of window "${existing}"`;
      }
      if (existing !== undefined && framed.has(existing)) {
        return `cannot copy window "${existing}" because it has a frame clause`;
      }
      const offset = [frame?.start, frame?.end].some((bound) => bound?.offset !== undefined);
      if (frame?.mode === "RANGE" && offset && terms !== 1) {
        return "RANGE with offset PRECEDING/FOLLOWING requires exactly one ORDER BY column";
      }
      if (frame?.mode === "GROUPS" && terms === 0) {
        return "GROUPS mode requires an ORDER BY clause";
      }
    }
    ordered.set(name, terms);
    if (frame !== undefined) {
      framed.add(name);
    }
  }
  return undefined;
};

const takeOne = <A>(
  state: Reader,
  forms: readonly (readonly [Codec<void>, A])[],
): Effect.Effect<A | undefined, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, value] of forms) {
      if ((yield* take(state, codec)) !== undefined) {
        return value;
      }
    }
    return undefined;
  });

/**
 * Builds `( [existing_window_name] [PARTITION BY expr [, …]] [ORDER BY term [, …]] [frame] )`.
 * `EXCLUDE NO OTHERS` is the default and is not kept.
 */
export const windowDefinitionRule = ({
  expression,
  names,
  orderTerm,
}: WindowRules): Codec<WindowDefinition> => {
  const decodeBound = (state: Reader): Effect.Effect<FrameBound, ParseError> =>
    Effect.gen(function* () {
      const fixed = yield* takeOne(state, fixedBounds);
      if (fixed !== undefined) {
        return { bound: fixed };
      }
      const offset = yield* need(state, expression);
      if ((yield* take(state, words.preceding)) !== undefined) {
        return { bound: "PRECEDING" as const, offset };
      }
      yield* need(state, words.following);
      return { bound: "FOLLOWING" as const, offset };
    });

  const decodeFrame = (state: Reader): Effect.Effect<WindowFrame | undefined, ParseError> =>
    Effect.gen(function* () {
      const at = state.cursor;
      const mode = yield* takeOne(state, modes);
      if (mode === undefined) {
        return undefined;
      }
      const between = (yield* take(state, words.between)) !== undefined;
      const start = yield* decodeBound(state);
      let end: FrameBound | undefined;
      if (between) {
        yield* need(state, words.and);
        end = yield* decodeBound(state);
      }
      let exclude: WindowFrame["exclude"];
      if ((yield* take(state, words.exclude)) !== undefined) {
        if ((yield* take(state, words.noOthers)) === undefined) {
          exclude = yield* takeOne(state, exclusions);
          if (exclude === undefined) {
            return yield* rejectAt(state.cursor, "CURRENT ROW, GROUP, TIES or NO OTHERS");
          }
        }
      }
      const frame: WindowFrame = {
        ...(end === undefined ? {} : { end }),
        ...(exclude === undefined ? {} : { exclude }),
        mode,
        start,
      };
      const error = frameError(frame);
      return error === undefined ? frame : yield* rejectAt(at, `a valid window frame (${error})`);
    });

  const encodeBound = ({ bound, offset }: FrameBound) =>
    Effect.gen(function* () {
      if (bound === "PRECEDING" || bound === "FOLLOWING") {
        return offset === undefined
          ? yield* encodeError(`A ${bound} frame bound needs an offset`)
          : `${yield* expression.encode(offset)} ${bound}`;
      }
      return offset === undefined && fixedBounds.some(([, fixed]) => fixed === bound)
        ? bound
        : yield* encodeError(`Unknown frame bound ${String(bound)}`);
    });

  return located(
    "WindowDefinition",
    make<WindowDefinition>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, openParen)) === undefined) {
            return yield* rejectAt(cursor, "(");
          }
          let clause = false;
          for (const word of [words.partition, ...modes.map(([codec]) => codec)]) {
            clause ||= (yield* attempt(word, state.cursor)) !== undefined;
          }
          const existing = clause ? undefined : (yield* take(state, names.columnId))?.value;
          let partitionBy: Expression[] | undefined;
          if ((yield* take(state, words.partition)) !== undefined) {
            yield* need(state, words.by);
            partitionBy = [];
            do {
              partitionBy.push(yield* need(state, expression));
            } while ((yield* take(state, comma)) !== undefined);
          }
          let orderBy: OrderTerm[] | undefined;
          if ((yield* take(state, words.orderBy)) !== undefined) {
            orderBy = [];
            do {
              orderBy.push(yield* need(state, orderTerm));
            } while ((yield* take(state, comma)) !== undefined);
          }
          const frame = yield* decodeFrame(state);
          yield* need(state, closeParen);
          return finish(state, {
            ...(existing === undefined ? {} : { existing }),
            ...(frame === undefined ? {} : { frame }),
            ...(orderBy === undefined ? {} : { orderBy }),
            ...(partitionBy === undefined ? {} : { partitionBy }),
          });
        }),
      encode: (definition) =>
        Effect.gen(function* () {
          const { existing, frame, orderBy, partitionBy } = definition;
          const parts: string[] = [];
          if (existing !== undefined) {
            parts.push(
              yield* clauseWords.has(existing)
                ? quotedIdentifier.encode(existing)
                : names.columnId.encode(existing),
            );
          }
          if (partitionBy !== undefined) {
            const items: string[] = [];
            for (const item of yield* nonEmpty(partitionBy, "PARTITION BY expression")) {
              items.push(yield* expression.encode(item));
            }
            parts.push(`PARTITION BY ${items.join(", ")}`);
          }
          if (orderBy !== undefined) {
            const terms: string[] = [];
            for (const term of yield* nonEmpty(orderBy, "ORDER BY term")) {
              terms.push(yield* orderTerm.encode(term));
            }
            parts.push(`ORDER BY ${terms.join(", ")}`);
          }
          if (frame !== undefined) {
            const error = frameError(frame);
            if (error !== undefined) {
              return yield* encodeError(error);
            }
            if (!modes.some(([, mode]) => mode === frame.mode)) {
              return yield* encodeError(`Unknown frame mode ${String(frame.mode)}`);
            }
            if (
              frame.exclude !== undefined &&
              !exclusions.some(([, exclude]) => exclude === frame.exclude)
            ) {
              return yield* encodeError(`Unknown frame exclusion ${String(frame.exclude)}`);
            }
            const start = yield* encodeBound(frame.start);
            parts.push(
              frame.end === undefined
                ? `${frame.mode} ${start}`
                : `${frame.mode} BETWEEN ${start} AND ${yield* encodeBound(frame.end)}`,
            );
            if (frame.exclude !== undefined) {
              parts.push(`EXCLUDE ${frame.exclude}`);
            }
          }
          return `(${parts.join(" ")})`;
        }),
    }),
  );
};

/** Builds `name AS ( window_definition ) [, …]`, what follows `WINDOW`. */
export const windowListRule = (rules: WindowRules): Codec<readonly NamedWindow[]> => {
  const definition = windowDefinitionRule(rules);
  const { names } = rules;
  return make<readonly NamedWindow[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const windows: NamedWindow[] = [];
        do {
          const start = state.cursor;
          const name = yield* need(state, names.columnId);
          yield* need(state, words.as);
          windows.push({ definition: yield* need(state, definition), name });
          const error = windowError(windows);
          if (error !== undefined) {
            return yield* rejectAt(start, `a valid window (${error})`);
          }
        } while ((yield* take(state, comma)) !== undefined);
        return finish(state, windows);
      }),
    encode: (windows) =>
      Effect.gen(function* () {
        const items: string[] = [];
        for (const [at, window] of (yield* nonEmpty(windows, "window")).entries()) {
          const error = windowError(windows.slice(0, at + 1));
          if (error !== undefined) {
            return yield* encodeError(error);
          }
          items.push(
            `${yield* names.columnId.encode(window.name)} AS ${yield* definition.encode(window.definition)}`,
          );
        }
        return items.join(", ");
      }),
  });
};
