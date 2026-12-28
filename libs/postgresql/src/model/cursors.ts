// The cursors of each document (ADR 0075 Decision 7, planner decisions E2, E8 and E9 of PGS-04).
// Which cursors are open, held or positioned depends only on the statements and their
// transactions, so it is read from them. Each document starts with none.
import type { DeclareCursor, Fetch } from "../codecs/cursor.ts";
import type { Delete, Update } from "../codecs/data-statements.ts";
import type { Query } from "../codecs/query/types.ts";
import type { Statement } from "../codecs/schema.ts";
import type { QueryStatement } from "../codecs/session-data.ts";
import { statementLocation } from "../documents.ts";
import { copiedStatement } from "./copy.ts";
import { markedStrength } from "./read-only.ts";
import { isDiscardAll } from "./setting-changes.ts";
import { transactionsOf } from "./transactions.ts";
import type { TransactionPosition } from "./transactions.ts";

export interface CursorRefusal {
  readonly code: "DuplicateCursor" | "IncompatibleChange" | "UndeclaredCursor";
  readonly message: string;
}

/** An open cursor, as `WHERE CURRENT OF` finds it. */
export interface OpenCursor {
  /** The position of its `DECLARE`. */
  readonly cursor: number;
  /** Whether it was declared `WITH HOLD` in an earlier transaction. */
  readonly held: boolean;
  /** Whether a `FETCH` or `MOVE` has positioned it. */
  readonly positioned: boolean;
}

/** The cursors at one statement. */
export interface CursorPosition {
  /** The open cursors that the `WHERE CURRENT OF` of the statement name, by name. */
  readonly currentOf?: ReadonlyMap<string, OpenCursor>;
  /** The position of the `DECLARE` of the open cursor the statement names. */
  readonly cursor?: number;
  /** Whether that cursor was declared `WITH HOLD` in an earlier transaction. */
  readonly held?: boolean;
  /** The positions of the `DECLARE`s of the `WITH HOLD` cursors that this `COMMIT` keeps. */
  readonly kept?: readonly number[];
  /** Whether a `FETCH` or `MOVE` has positioned that cursor before the statement. */
  readonly positioned?: boolean;
  /** Why PostgreSQL refuses the statement, for a reason the statements alone give. */
  readonly refused?: CursorRefusal;
}

interface Open {
  readonly at: number;
  committed: boolean;
  readonly hold: boolean;
  positioned: boolean;
  readonly scroll: boolean | undefined;
}

/** The query of a `DECLARE`, as the statement replay checks and lowers. */
export const cursorQuery = ({ query }: { readonly query: Query }): QueryStatement => ({
  _tag: "QueryStatement",
  query,
});

/** The writes of `statement`, itself or in its `WITH`, that have a `WHERE CURRENT OF`. */
export const currentOfWrites = (
  statement: Statement,
): readonly ((Delete | Update) & { readonly cursor: string })[] => {
  const run = copiedStatement(statement);
  const holder =
    run._tag === "QueryStatement"
      ? run.query
      : run._tag === "Delete" ||
          run._tag === "Insert" ||
          run._tag === "Merge" ||
          run._tag === "Update"
        ? run
        : undefined;
  if (holder === undefined) {
    return [];
  }
  return [...(holder.with ?? []).map((cte) => cte.query), run].flatMap((write) =>
    (write._tag === "Delete" || write._tag === "Update") && write.cursor !== undefined
      ? [write as (Delete | Update) & { readonly cursor: string }]
      : [],
  );
};

/**
 * Whether PostgreSQL refuses the direction on a `NO SCROLL` cursor wherever it stands. `FORWARD 0`,
 * `RELATIVE 0`, `ABSOLUTE n` from 0, `MOVE BACKWARD 0` and `MOVE BACKWARD ALL`, which counts the
 * rows passed and rewinds, depend on the position.
 */
const scansBackward = ({ direction: { count, kind }, move }: Fetch): boolean => {
  if (kind !== "BACKWARD") {
    return typeof count === "number" && count < 0;
  }
  // A negative count scans forward.
  return count === "ALL" ? move !== true : count > 0 || (count === 0 && move !== true);
};

/** Whether the cursor stands on a row after the direction, as far as the statements tell. */
const positionedAfter = ({ direction: { count, kind } }: Fetch, before: boolean): boolean => {
  if (count === "ALL" || (kind === "ABSOLUTE" && count === 0)) {
    return false;
  }
  return count === 0 ? before : true;
};

/**
 * Why PostgreSQL refuses a `DECLARE` for its options and the locking clauses of its query
 * (Decision 7.1). A data-modifying `WITH` is refused at parse.
 */
export const declarationRefusal = ({
  hold,
  query,
  scroll,
  sensitivity,
}: DeclareCursor): string | undefined => {
  const strength = markedStrength(query);
  if (strength === undefined) {
    return undefined;
  }
  if (hold === true) {
    return `DECLARE CURSOR WITH HOLD ... FOR ${strength} is not supported`;
  }
  if (scroll === true) {
    return `DECLARE SCROLL CURSOR ... FOR ${strength} is not supported`;
  }
  return sensitivity === "INSENSITIVE"
    ? `DECLARE INSENSITIVE CURSOR ... FOR ${strength} is not valid`
    : undefined;
};

export const cursorsOf = (
  statements: readonly Statement[],
  transactions: readonly TransactionPosition[] = transactionsOf(statements),
): readonly (CursorPosition | undefined)[] => {
  const cursors = new Map<string, Open>();
  let document: number | undefined;
  /** Closes the cursors that `closes` selects. */
  const close = (closes: (cursor: Open) => boolean) => {
    for (const [name, cursor] of cursors) {
      if (closes(cursor)) {
        cursors.delete(name);
      }
    }
  };
  const named = (
    label: string,
    name: string,
  ): { readonly found?: Open; readonly state: CursorPosition } => {
    const found = cursors.get(name);
    return found === undefined
      ? {
          state: {
            refused: {
              code: "UndeclaredCursor",
              message: `${label} ${name}: cursor "${name}" does not exist`,
            },
          },
        }
      : { found, state: opened(found) };
  };
  const opened = (found: Open): OpenCursor => ({
    cursor: found.at,
    held: found.hold && found.committed,
    positioned: found.positioned,
  });
  return statements.map((statement, position): CursorPosition | undefined => {
    const own = statementLocation(statements, position).document ?? 0;
    if (own !== document) {
      document = own;
      cursors.clear();
    }
    const { open, target, unmatched } = transactions[position]!;
    switch (statement._tag) {
      case "DeclareCursor": {
        const { name } = statement;
        if (unmatched !== undefined) {
          return undefined;
        }
        if (cursors.has(name)) {
          return {
            refused: {
              code: "DuplicateCursor",
              message: `DECLARE ${name}: cursor "${name}" already exists`,
            },
          };
        }
        cursors.set(name, {
          at: position,
          // Outside a transaction block the statement commits itself.
          committed: !open,
          hold: statement.hold === true,
          positioned: false,
          scroll: statement.scroll,
        });
        return undefined;
      }
      case "Fetch": {
        const verb = statement.move === true ? "MOVE" : "FETCH";
        const { found, state } = named(verb, statement.cursor);
        if (found === undefined) {
          return state;
        }
        if (found.scroll === false && scansBackward(statement)) {
          return {
            ...state,
            refused: {
              code: "IncompatibleChange",
              message: `${verb} ${statement.cursor}: cursor can only scan forward`,
            },
          };
        }
        found.positioned = positionedAfter(statement, found.positioned);
        return state;
      }
      case "CloseCursor": {
        const { state } = named("CLOSE", statement.name);
        cursors.delete(statement.name);
        return state;
      }
      case "CloseAllCursors": {
        cursors.clear();
        return undefined;
      }
      case "Discard": {
        if (isDiscardAll(statement) && !open) {
          cursors.clear();
        }
        return undefined;
      }
      case "Commit": {
        if (unmatched !== undefined) {
          return undefined;
        }
        close((cursor) => !cursor.hold);
        const kept: number[] = [];
        for (const cursor of cursors.values()) {
          if (!cursor.committed) {
            cursor.committed = true;
            kept.push(cursor.at);
          }
        }
        return kept.length > 0 ? { kept } : undefined;
      }
      // A rollback closes what it undoes declared, `WITH HOLD` included; so does a
      // `PREPARE TRANSACTION`, which is refused with such a cursor.
      case "PrepareTransaction":
      case "Rollback": {
        if (target === undefined) {
          return undefined;
        }
        const held =
          statement._tag === "PrepareTransaction" &&
          [...cursors.values()].some((cursor) => cursor.hold && cursor.at > target);
        close(
          (cursor) =>
            cursor.at > target || (statement._tag === "PrepareTransaction" && !cursor.hold),
        );
        return held
          ? {
              refused: {
                code: "IncompatibleChange",
                message: "cannot PREPARE a transaction that has created a cursor WITH HOLD",
              },
            }
          : undefined;
      }
      default: {
        const named = currentOfWrites(statement).flatMap(
          ({ cursor: name }): [string, OpenCursor][] => {
            const found = cursors.get(name);
            return found === undefined ? [] : [[name, opened(found)]];
          },
        );
        return named.length > 0 ? { currentOf: new Map(named) } : undefined;
      }
    }
  });
};
