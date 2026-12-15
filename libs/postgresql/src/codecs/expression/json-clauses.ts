// The clauses the SQL/JSON query functions and `JSON_TABLE` share (ADR 0057 Decision 9, `gram.y`'s
// `json_format_clause`, `json_passing_clause_opt`, `json_behavior`, `json_wrapper_behavior` and
// `json_quotes_clause_opt`): each is read into a typed value and written back canonically.
import { Effect } from "effect";

import { attempt, encodeError, expect, read } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";
import { lowercaseAscii, uppercaseAscii } from "@uncutsql/core/utils";

import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { comma, firstOf } from "./call-helpers.ts";
import { rejectAt } from "./members.ts";
import { jsonEncodings } from "./types.ts";
import type {
  Expression,
  JsonBehavior,
  JsonFormat,
  JsonPassing,
  JsonValue,
  jsonWrappers,
} from "./types.ts";

/** What the clauses borrow from the expression they are part of. */
export interface JsonClausesContext {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
}

/** `behavior ON EMPTY`, `behavior ON ERROR` or both, with the cursor after them. */
export interface JsonBehaviors {
  readonly next: Cursor;
  readonly nodes: readonly SourceNode[];
  readonly onEmpty?: JsonBehavior;
  readonly onError?: JsonBehavior;
}

export type JsonWrapper = (typeof jsonWrappers)[number];

/** The clauses, each reading from a cursor and writing back to text. */
export interface JsonClauses {
  /** `behavior ON EMPTY`, `behavior ON ERROR` or both, in that order; `ON EMPTY` only with `withEmpty`. */
  readonly behaviors: (
    cursor: Cursor,
    withEmpty: boolean,
  ) => Effect.Effect<JsonBehaviors, ParseError>;
  readonly encodeBehavior: (
    value: JsonBehavior | undefined,
    on: "EMPTY" | "ERROR",
  ) => Effect.Effect<string, EncodeError>;
  readonly encodeFormat: (format: JsonFormat | undefined) => Effect.Effect<string, EncodeError>;
  readonly encodePassing: (
    passing: readonly JsonPassing[] | undefined,
  ) => Effect.Effect<string, EncodeError>;
  readonly encodeValue: (value: JsonValue) => Effect.Effect<string, EncodeError>;
  /** `FORMAT JSON [ENCODING name]`, or `undefined` without `FORMAT JSON`. */
  readonly formatClause: (
    cursor: Cursor,
  ) => Effect.Effect<Read<JsonFormat> | undefined, ParseError>;
  /** `expression [FORMAT JSON [ENCODING …]]`. */
  readonly jsonValue: (cursor: Cursor) => Effect.Effect<Read<JsonValue>, ParseError>;
  /** `PASSING value AS name, …`, or `undefined` without `PASSING`. */
  readonly passingClause: (
    cursor: Cursor,
  ) => Effect.Effect<Read<readonly JsonPassing[]> | undefined, ParseError>;
  /** `KEEP QUOTES` or `OMIT QUOTES`, then the noise `ON SCALAR STRING`. */
  readonly quotesClause: (
    cursor: Cursor,
  ) => Effect.Effect<Read<"KEEP" | "OMIT"> | undefined, ParseError>;
  /** `wrapper WRAPPER`: `WITHOUT`, `WITH`, `WITH CONDITIONAL` or `WITH UNCONDITIONAL`, `ARRAY` optional. */
  readonly wrapperClause: (
    cursor: Cursor,
  ) => Effect.Effect<Read<JsonWrapper> | undefined, ParseError>;
}

const w = {
  array: keyword("ARRAY"),
  as: keyword("AS"),
  conditional: keyword("CONDITIONAL"),
  default: keyword("DEFAULT"),
  empty: keyword("EMPTY"),
  encoding: keyword("ENCODING"),
  error: keyword("ERROR"),
  false: keyword("FALSE"),
  format: keyword("FORMAT"),
  json: keyword("JSON"),
  keep: keyword("KEEP"),
  null: keyword("NULL"),
  object: keyword("OBJECT"),
  omit: keyword("OMIT"),
  on: keyword("ON"),
  passing: keyword("PASSING"),
  quotes: keyword("QUOTES"),
  scalar: keyword("SCALAR"),
  string: keyword("STRING"),
  true: keyword("TRUE"),
  unconditional: keyword("UNCONDITIONAL"),
  unknown: keyword("UNKNOWN"),
  with: keyword("WITH"),
  without: keyword("WITHOUT"),
  wrapper: keyword("WRAPPER"),
};

const simpleBehaviors = [
  [w.error, "ERROR"],
  [w.null, "NULL"],
  [w.true, "TRUE"],
  [w.false, "FALSE"],
  [w.unknown, "UNKNOWN"],
] as const;

const behaviorKinds: ReadonlySet<string> = new Set([
  "DEFAULT",
  "EMPTY ARRAY",
  "EMPTY OBJECT",
  "ERROR",
  "FALSE",
  "NULL",
  "TRUE",
  "UNKNOWN",
]);

export const jsonClauses = ({ expression, names }: JsonClausesContext): JsonClauses => {
  const formatClause = (cursor: Cursor): Effect.Effect<Read<JsonFormat> | undefined, ParseError> =>
    Effect.gen(function* () {
      const format = yield* attempt(w.format, cursor);
      const json = format && (yield* attempt(w.json, format.next));
      if (json === undefined) {
        return undefined;
      }
      const encoding = yield* attempt(w.encoding, json.next);
      if (encoding === undefined) {
        return read<JsonFormat>({}, json.next);
      }
      const name = yield* expect(names.columnId, encoding.next);
      const found = jsonEncodings.find((item) => item === uppercaseAscii(name.value));
      if (found === undefined) {
        return yield* rejectAt(
          encoding.next,
          `a JSON encoding (unrecognized JSON encoding: ${lowercaseAscii(name.value)})`,
        );
      }
      return read<JsonFormat>({ encoding: found }, name.next);
    });

  const encodeFormat = (format: JsonFormat | undefined): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (format === undefined) {
        return "";
      }
      if (format.encoding !== undefined && !jsonEncodings.includes(format.encoding)) {
        return yield* encodeError(`Unknown JSON encoding: ${String(format.encoding)}`);
      }
      return ` FORMAT JSON${format.encoding === undefined ? "" : ` ENCODING ${format.encoding}`}`;
    });

  const jsonValue = (cursor: Cursor): Effect.Effect<Read<JsonValue>, ParseError> =>
    Effect.gen(function* () {
      const value = yield* expect(expression, cursor);
      const format = yield* formatClause(value.next);
      return read<JsonValue>(
        {
          expression: value.value,
          ...(format === undefined ? {} : { format: format.value }),
        },
        format?.next ?? value.next,
        value.nodes,
      );
    });

  const encodeValue = (value: JsonValue): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      return `${yield* expression.encode(value.expression)}${yield* encodeFormat(value.format)}`;
    });

  const passingClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<readonly JsonPassing[]> | undefined, ParseError> =>
    Effect.gen(function* () {
      const word = yield* attempt(w.passing, cursor);
      if (word === undefined) {
        return undefined;
      }
      const items: JsonPassing[] = [];
      const nodes: SourceNode[] = [];
      let next = word.next;
      while (true) {
        const value = yield* jsonValue(next);
        const as = yield* expect(w.as, value.next);
        const name = yield* expect(names.columnLabel, as.next);
        items.push({ name: name.value, value: value.value });
        nodes.push(...value.nodes);
        next = name.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          return read<readonly JsonPassing[]>(items, next, nodes);
        }
        next = separator.next;
      }
    });

  const encodePassing = (passing: readonly JsonPassing[] | undefined) =>
    Effect.gen(function* () {
      if (passing === undefined) {
        return "";
      }
      if (!Array.isArray(passing) || passing.length === 0) {
        return yield* encodeError("PASSING needs at least one value");
      }
      const parts: string[] = [];
      for (const item of passing) {
        parts.push(
          `${yield* encodeValue(item.value)} AS ${yield* names.columnLabel.encode(item.name)}`,
        );
      }
      return `PASSING ${parts.join(", ")}`;
    });

  /** A behavior: `DEFAULT expression`, `ERROR`, `NULL`, `TRUE`, `FALSE`, `UNKNOWN`, `EMPTY […]`. */
  const behavior = (cursor: Cursor): Effect.Effect<Read<JsonBehavior> | undefined, ParseError> =>
    Effect.gen(function* () {
      const fallback = yield* attempt(w.default, cursor);
      if (fallback !== undefined) {
        const value = yield* expect(expression, fallback.next);
        return read<JsonBehavior>({ kind: "DEFAULT", value: value.value }, value.next, value.nodes);
      }
      const simple = yield* firstOf(simpleBehaviors, cursor);
      if (simple !== undefined) {
        return read<JsonBehavior>({ kind: simple.value as "ERROR" }, simple.next);
      }
      const empty = yield* attempt(w.empty, cursor);
      if (empty === undefined) {
        return undefined;
      }
      const kind = yield* firstOf(
        [
          [w.array, "EMPTY ARRAY"],
          [w.object, "EMPTY OBJECT"],
        ],
        empty.next,
      );
      return read<JsonBehavior>(
        { kind: (kind?.value ?? "EMPTY ARRAY") as "EMPTY ARRAY" },
        kind?.next ?? empty.next,
      );
    });

  const behaviors = (
    cursor: Cursor,
    withEmpty: boolean,
  ): Effect.Effect<JsonBehaviors, ParseError> =>
    Effect.gen(function* () {
      const first = yield* behavior(cursor);
      if (first === undefined) {
        return { next: cursor, nodes: [] };
      }
      const on = yield* expect(w.on, first.next);
      const empty = withEmpty ? yield* attempt(w.empty, on.next) : undefined;
      if (empty === undefined) {
        const error = yield* expect(w.error, on.next);
        return { next: error.next, nodes: first.nodes, onError: first.value };
      }
      const second = yield* behavior(empty.next);
      if (second === undefined) {
        return { next: empty.next, nodes: first.nodes, onEmpty: first.value };
      }
      const secondOn = yield* expect(w.on, second.next);
      const error = yield* expect(w.error, secondOn.next);
      return {
        next: error.next,
        nodes: [...first.nodes, ...second.nodes],
        onEmpty: first.value,
        onError: second.value,
      };
    });

  const encodeBehavior = (
    value: JsonBehavior | undefined,
    on: "EMPTY" | "ERROR",
  ): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (value === undefined) {
        return "";
      }
      if (!behaviorKinds.has(value.kind)) {
        return yield* encodeError(`Unknown JSON behavior: ${String(value.kind)}`);
      }
      return value.kind === "DEFAULT"
        ? `DEFAULT ${yield* expression.encode(value.value)} ON ${on}`
        : `${value.kind} ON ${on}`;
    });

  const wrapperClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<JsonWrapper> | undefined, ParseError> =>
    Effect.gen(function* () {
      const without = yield* attempt(w.without, cursor);
      const withWord = without === undefined ? yield* attempt(w.with, cursor) : undefined;
      const lead = without ?? withWord;
      if (lead === undefined) {
        return undefined;
      }
      const mode =
        withWord === undefined
          ? undefined
          : yield* firstOf(
              [
                [w.conditional, "WITH CONDITIONAL"],
                [w.unconditional, "WITH UNCONDITIONAL"],
              ],
              withWord.next,
            );
      const array = yield* attempt(w.array, mode?.next ?? lead.next);
      const end = yield* expect(w.wrapper, array?.next ?? mode?.next ?? lead.next);
      return read(
        (without === undefined ? (mode?.value ?? "WITH") : "WITHOUT") as JsonWrapper,
        end.next,
      );
    });

  const quotesClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<"KEEP" | "OMIT"> | undefined, ParseError> =>
    Effect.gen(function* () {
      const found = yield* firstOf(
        [
          [w.keep, "KEEP"],
          [w.omit, "OMIT"],
        ],
        cursor,
      );
      if (found === undefined) {
        return undefined;
      }
      const quotes = yield* expect(w.quotes, found.next);
      const on = yield* attempt(w.on, quotes.next);
      if (on === undefined) {
        return read(found.value as "KEEP" | "OMIT", quotes.next);
      }
      const scalar = yield* expect(w.scalar, on.next);
      const string = yield* expect(w.string, scalar.next);
      return read(found.value as "KEEP" | "OMIT", string.next);
    });

  return {
    behaviors,
    encodeBehavior,
    encodeFormat,
    encodePassing,
    encodeValue,
    formatClause,
    jsonValue,
    passingClause,
    quotesClause,
    wrapperClause,
  };
};
