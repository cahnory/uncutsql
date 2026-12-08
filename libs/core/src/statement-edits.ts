// The dialect-independent part of `Dialect.editStatements` (ADR 0037 Decision 3): edits are
// checked, then applied from the last statement so that earlier offsets stay valid.
import { Effect } from "effect";

import { StatementEditError } from "./dialect.ts";
import type { CarriedSource, StatementEdit } from "./dialect.ts";
import type { DiffDiagnostic } from "./diff.ts";

/** What a dialect gives {@link statementEditor}: its parser, codec and retargeting. */
export interface StatementEditing<Statement, ParseError, EncodeError> {
  /** The dialect's name in messages, as in "one unqualified PostgreSQL name". */
  readonly dialect: string;
  /** The statement written as text. */
  readonly encode: (statement: Statement) => Effect.Effect<string, EncodeError>;
  /** `text` read as one whole unqualified name, or `undefined` when it is not one. */
  readonly name: (text: string) => Effect.Effect<string | undefined>;
  /** The statement that starts at `start` and the offset after it, without its terminator. */
  readonly read: (
    source: string,
    start: number,
  ) => Effect.Effect<{ readonly end: number; readonly value: Statement }, ParseError>;
  /** The statement with the names that denote the missing object replaced by `to`, if supported. */
  readonly retarget: (
    statement: Statement,
    diagnostic: DiffDiagnostic,
    to: string,
  ) => Statement | undefined;
  /** The offset after the comments and white space at `offset`. */
  readonly skipTrivia: (source: string, offset: number) => number;
  /** The start offset of each statement of the source, in order. */
  readonly starts: (source: string) => Effect.Effect<readonly number[], ParseError>;
}

const outOfRange = (index: number, starts: readonly number[]) =>
  Number.isInteger(index) && index >= 0 && index < starts.length
    ? undefined
    : new StatementEditError({
        message: `There is no statement at index ${index}: the source has ${starts.length}`,
        reason: "OutOfRange",
        statement: index,
      });

/** The offset after the terminator of the statement that ends at `end`, or `end` without one. */
const terminated = (
  skipTrivia: (source: string, offset: number) => number,
  source: string,
  end: number,
) => {
  const next = skipTrivia(source, end);
  return source[next] === ";" ? next + 1 : end;
};

/**
 * `Dialect.carryStatements` over a dialect's {@link StatementEditing} (ADR 0050 Decision 1).
 * `fillPoint` is the placeholder line of the dialect's migrations.
 */
export const statementCarrier =
  <Statement, ParseError, EncodeError>(
    editing: StatementEditing<Statement, ParseError, EncodeError>,
    fillPoint: string,
  ) =>
  (up: string, carried: readonly CarriedSource[]): Effect.Effect<string, ParseError | Error> =>
    Effect.gen(function* () {
      const lines = up.split("\n");
      const at = lines.indexOf(fillPoint);
      if (at < 0) {
        return yield* Effect.fail(
          new Error(`Cannot carry statements: the migration has no line "${fillPoint}"`),
        );
      }
      const texts: string[] = [];
      for (const { source, statements } of carried) {
        const starts = yield* editing.starts(source);
        for (const index of statements) {
          const refused = outOfRange(index, starts);
          if (refused) {
            return yield* Effect.fail(refused);
          }
          const start = starts[index]!;
          const { end } = yield* editing.read(source, start);
          const after = terminated(editing.skipTrivia, source, end);
          // The last statement of a source may have no terminator; the inserted one needs it.
          texts.push(source.slice(start, after) + (after === end ? "\n;" : ""));
        }
      }
      return lines.toSpliced(at, 1, ...texts).join("\n");
    });

/** `Dialect.editStatements` over a dialect's {@link StatementEditing}. */
export const statementEditor =
  <Statement, ParseError, EncodeError>(
    editing: StatementEditing<Statement, ParseError, EncodeError>,
  ) =>
  (
    source: string,
    edits: readonly StatementEdit[],
  ): Effect.Effect<string, ParseError | EncodeError | StatementEditError> =>
    Effect.gen(function* () {
      const starts = yield* editing.starts(source);
      const seen = new Set<number>();
      for (const { statement: index } of edits) {
        const refuse = (reason: StatementEditError["reason"], message: string) =>
          Effect.fail(new StatementEditError({ message, reason, statement: index }));
        const refused = outOfRange(index, starts);
        if (refused) {
          return yield* Effect.fail(refused);
        }
        if (seen.has(index)) {
          return yield* refuse("DuplicateEdit", `Statement ${index + 1} is edited twice`);
        }
        seen.add(index);
      }
      let result = source;
      // From the end, so that the offsets of the earlier statements stay valid.
      for (const edit of edits.toSorted((a, b) => b.statement - a.statement)) {
        const start = starts[edit.statement]!;
        const read = yield* editing.read(source, start);
        const { end } = read;
        if (edit.action === "skip") {
          result =
            result.slice(0, start) + result.slice(terminated(editing.skipTrivia, source, end));
          continue;
        }
        const refuse = (reason: StatementEditError["reason"], message: string) =>
          Effect.fail(new StatementEditError({ message, reason, statement: edit.statement }));
        const target = yield* editing.name(edit.target);
        if (target === undefined) {
          return yield* refuse(
            "InvalidTarget",
            `${JSON.stringify(edit.target)} is not one unqualified ${editing.dialect} name`,
          );
        }
        const next = editing.retarget(read.value, edit.diagnostic, target);
        if (next === undefined || JSON.stringify(next) === JSON.stringify(read.value)) {
          return yield* refuse(
            "UnsupportedRetarget",
            `Retargeting statement ${edit.statement + 1} for ${edit.diagnostic.code} is not supported yet`,
          );
        }
        const text = yield* editing.encode(next);
        result = result.slice(0, start) + text + result.slice(end);
      }
      return result;
    });
