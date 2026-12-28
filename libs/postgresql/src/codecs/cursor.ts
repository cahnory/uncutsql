// `DECLARE … CURSOR`, `FETCH`, `MOVE` and `CLOSE` (ADR 0075 Decision 7), as PostgreSQL 18's
// `DeclareCursorStmt`, `FetchStmt` and `ClosePortalStmt`.
import { Effect } from "effect";

import { encodeError, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  flag,
  isFlag,
  need,
  peek,
  phrase,
  signedInteger,
  statementCodec,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { Query } from "./query/types.ts";
import { placed } from "./query/with-placement.ts";

/** `DECLARE name [option …] CURSOR [WITH HOLD] FOR query`. `WITHOUT HOLD` is dropped. */
export interface DeclareCursor {
  readonly _tag: "DeclareCursor";
  readonly binary?: true;
  readonly hold?: true;
  readonly name: string;
  readonly query: Query;
  /** `true` for `SCROLL`, `false` for `NO SCROLL`. */
  readonly scroll?: boolean;
  readonly sensitivity?: "ASENSITIVE" | "INSENSITIVE";
}

/** Where a `FETCH` or `MOVE` goes, as PostgreSQL's grammar reads every spelling. */
export type FetchDirection =
  | { readonly count: number | "ALL"; readonly kind: "BACKWARD" | "FORWARD" }
  | { readonly count: number; readonly kind: "ABSOLUTE" | "RELATIVE" };

/** `FETCH`, or `MOVE` with `move`. */
export interface Fetch {
  readonly _tag: "Fetch";
  readonly cursor: string;
  readonly direction: FetchDirection;
  readonly move?: true;
}

/** `CLOSE name`. */
export interface CloseCursor {
  readonly _tag: "CloseCursor";
  readonly name: string;
}

/** `CLOSE ALL`. */
export interface CloseAllCursors {
  readonly _tag: "CloseAllCursors";
}

export type CloseStatement = CloseAllCursors | CloseCursor;

const words = {
  all: keyword("ALL"),
  asensitive: keyword("ASENSITIVE"),
  binary: keyword("BINARY"),
  close: keyword("CLOSE"),
  cursor: keyword("CURSOR"),
  declare: keyword("DECLARE"),
  fetch: keyword("FETCH"),
  for: keyword("FOR"),
  from: keyword("FROM"),
  in: keyword("IN"),
  insensitive: keyword("INSENSITIVE"),
  move: keyword("MOVE"),
  noScroll: phrase("NO SCROLL"),
  scroll: keyword("SCROLL"),
  withHold: phrase("WITH HOLD"),
  withoutHold: phrase("WITHOUT HOLD"),
};

export const declareCursorRule = ({
  names,
  query,
}: {
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
}): Codec<DeclareCursor> =>
  placed(
    statementCodec<DeclareCursor>(
      (state, start) =>
        Effect.gen(function* () {
          if ((yield* take(state, words.declare)) === undefined) {
            return yield* Effect.fail(parseError(start, "DECLARE"));
          }
          const name = yield* need(state, names.columnId);
          let binary = false;
          let scroll: boolean | undefined;
          let sensitivity: DeclareCursor["sensitivity"];
          for (;;) {
            const at = state.cursor;
            if ((yield* take(state, words.binary)) !== undefined) {
              binary = true;
              continue;
            }
            const sensitive =
              (yield* take(state, words.asensitive)) !== undefined
                ? "ASENSITIVE"
                : (yield* take(state, words.insensitive)) !== undefined
                  ? "INSENSITIVE"
                  : undefined;
            if (sensitive !== undefined) {
              if (sensitivity !== undefined && sensitivity !== sensitive) {
                return yield* rejectAt(at, "cannot specify both ASENSITIVE and INSENSITIVE");
              }
              sensitivity = sensitive;
              continue;
            }
            const scrolls =
              (yield* take(state, words.scroll)) !== undefined
                ? true
                : (yield* take(state, words.noScroll)) !== undefined
                  ? false
                  : undefined;
            if (scrolls === undefined) {
              break;
            }
            if (scroll !== undefined && scroll !== scrolls) {
              return yield* rejectAt(at, "cannot specify both SCROLL and NO SCROLL");
            }
            scroll = scrolls;
          }
          yield* need(state, words.cursor);
          const hold = (yield* take(state, words.withHold)) !== undefined;
          if (!hold) {
            yield* take(state, words.withoutHold);
          }
          yield* need(state, words.for);
          return {
            _tag: "DeclareCursor" as const,
            name,
            ...flag("binary", binary),
            ...(sensitivity === undefined ? {} : { sensitivity }),
            ...(scroll === undefined ? {} : { scroll }),
            ...flag("hold", hold),
            query: yield* need(state, query),
          };
        }),
      (value) =>
        Effect.gen(function* () {
          if (!isFlag(value.binary) || !isFlag(value.hold)) {
            return yield* encodeError("binary and hold are absent or true");
          }
          const parts = [
            "DECLARE",
            yield* names.columnId.encode(value.name),
            ...(value.binary ? ["BINARY"] : []),
            ...(value.sensitivity === undefined ? [] : [value.sensitivity]),
            ...(value.scroll === undefined ? [] : [value.scroll ? "SCROLL" : "NO SCROLL"]),
            "CURSOR",
            ...(value.hold ? ["WITH HOLD"] : []),
            "FOR",
            yield* query.encode(value.query),
          ];
          return parts.join(" ");
        }),
    ),
  );

/** PostgreSQL's `Iconst` is a 32-bit integer; its sign is a token of its own. */
const readCount = (state: Reader): Effect.Effect<number, ParseError> =>
  Effect.gen(function* () {
    const start = state.cursor;
    const count = Number(yield* need(state, signedInteger));
    // `+ 0` makes `-0` zero.
    return Math.abs(count) > 2147483647
      ? yield* rejectAt(start, "an integer of 32 bits")
      : count + 0;
  });

const countFollows = (state: Reader) => peek(state, signedInteger);

/** `FROM` or `IN`, which change nothing. */
const takeFromIn = (state: Reader) =>
  Effect.gen(function* () {
    return (
      (yield* take(state, words.from)) !== undefined || (yield* take(state, words.in)) !== undefined
    );
  });

/**
 * The direction words and what each gives. They are not reserved, so one is a direction only when
 * its count, `ALL`, `FROM`, `IN` or a cursor name follows (`fetch_args` of `gram.y`); else it is
 * the cursor.
 */
const directions: readonly {
  readonly codec: Codec<void>;
  /** The direction, or `undefined` for one that reads a count. */
  readonly fixed?: FetchDirection;
  readonly kind: FetchDirection["kind"];
}[] = [
  { codec: keyword("NEXT"), fixed: { count: 1, kind: "FORWARD" }, kind: "FORWARD" },
  { codec: keyword("PRIOR"), fixed: { count: 1, kind: "BACKWARD" }, kind: "BACKWARD" },
  { codec: keyword("FIRST"), fixed: { count: 1, kind: "ABSOLUTE" }, kind: "ABSOLUTE" },
  { codec: keyword("LAST"), fixed: { count: -1, kind: "ABSOLUTE" }, kind: "ABSOLUTE" },
  { codec: keyword("ABSOLUTE"), kind: "ABSOLUTE" },
  { codec: keyword("RELATIVE"), kind: "RELATIVE" },
  { codec: keyword("FORWARD"), kind: "FORWARD" },
  { codec: keyword("BACKWARD"), kind: "BACKWARD" },
];

/** The direction before the cursor name, its `FROM` or `IN` read. */
const readDirection = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<FetchDirection, ParseError> =>
  Effect.gen(function* () {
    const next: FetchDirection = { count: 1, kind: "FORWARD" };
    if (yield* takeFromIn(state)) {
      return next;
    }
    if ((yield* take(state, words.all)) !== undefined) {
      yield* takeFromIn(state);
      return { count: "ALL", kind: "FORWARD" };
    }
    if (yield* countFollows(state)) {
      const count = yield* readCount(state);
      yield* takeFromIn(state);
      return { count, kind: "FORWARD" };
    }
    for (const { codec, fixed, kind } of directions) {
      const start = state.cursor;
      const read = state.nodes.length;
      if ((yield* take(state, codec)) === undefined) {
        continue;
      }
      const nameFollows = Effect.gen(function* () {
        return (yield* takeFromIn(state)) || (yield* peek(state, names.columnId));
      });
      if (fixed !== undefined) {
        if (yield* nameFollows) {
          return fixed;
        }
      } else if (yield* countFollows(state)) {
        const count = yield* readCount(state);
        yield* takeFromIn(state);
        return { count, kind };
      } else if (kind === "FORWARD" || kind === "BACKWARD") {
        if ((yield* take(state, words.all)) !== undefined) {
          yield* takeFromIn(state);
          return { count: "ALL", kind };
        }
        if (yield* nameFollows) {
          return { count: 1, kind };
        }
      }
      state.cursor = start;
      state.nodes.length = read;
      break;
    }
    return next;
  });

const encodeDirection = ({ count, kind }: FetchDirection): Effect.Effect<string, EncodeError> => {
  if (count === "ALL") {
    return kind === "FORWARD"
      ? Effect.succeed("ALL")
      : kind === "BACKWARD"
        ? Effect.succeed("BACKWARD ALL")
        : encodeError(`${kind} takes a count`);
  }
  if (!Number.isInteger(count) || Math.abs(count) > 2147483647) {
    return encodeError(`${String(count)} is not an integer of 32 bits`);
  }
  const short =
    kind === "FORWARD" && count === 1
      ? "NEXT"
      : kind === "BACKWARD" && count === 1
        ? "PRIOR"
        : kind === "ABSOLUTE" && count === 1
          ? "FIRST"
          : kind === "ABSOLUTE" && count === -1
            ? "LAST"
            : undefined;
  return Effect.succeed(short ?? `${kind} ${count}`);
};

export const fetchRule = (names: PostgresNames): Codec<Fetch> =>
  statementCodec<Fetch>(
    (state, start) =>
      Effect.gen(function* () {
        const move = (yield* take(state, words.move)) !== undefined;
        if (!move && (yield* take(state, words.fetch)) === undefined) {
          return yield* Effect.fail(parseError(start, "FETCH or MOVE"));
        }
        const direction = yield* readDirection(names, state);
        const cursor = yield* need(state, names.columnId);
        return { _tag: "Fetch" as const, cursor, direction, ...flag("move", move) };
      }),
    (value) =>
      Effect.gen(function* () {
        if (!isFlag(value.move)) {
          return yield* encodeError("move is absent or true");
        }
        const direction = yield* encodeDirection(value.direction);
        const cursor = yield* names.columnId.encode(value.cursor);
        return `${value.move ? "MOVE" : "FETCH"} ${direction} FROM ${cursor}`;
      }),
  );

export const closeCursorRule = (names: PostgresNames): Codec<CloseStatement> =>
  statementCodec<CloseStatement>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.close)) === undefined) {
          return yield* Effect.fail(parseError(start, "CLOSE"));
        }
        return (yield* take(state, words.all)) === undefined
          ? { _tag: "CloseCursor" as const, name: yield* need(state, names.columnId) }
          : { _tag: "CloseAllCursors" as const };
      }),
    (value) =>
      value._tag === "CloseAllCursors"
        ? Effect.succeed("CLOSE ALL")
        : Effect.map(names.columnId.encode(value.name), (name) => `CLOSE ${name}`),
  );
