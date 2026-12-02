import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { encodeError, rejectAt, tokenStart } from "./expression/members.ts";
import { keyword, punctuation, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `CREATE TYPE [schema.]name AS ENUM ( [ 'label' [, …] ] )` (ADR 0028 Decision 1). */
export interface CreateEnumType {
  readonly _tag: "CreateEnumType";
  readonly labels: readonly string[];
  readonly name: string;
  readonly schema?: string;
}

/** `ALTER TYPE [schema.]name ADD VALUE 'label' [ {BEFORE | AFTER} 'label' ]`. */
export interface AlterTypeAddValue {
  readonly _tag: "AlterTypeAddValue";
  readonly label: string;
  readonly name: string;
  readonly position?: { readonly kind: "AFTER" | "BEFORE"; readonly label: string };
  readonly schema?: string;
}

/** PostgreSQL stores a label as a name: at most this many UTF-8 bytes. */
const maxLabelBytes = 63;

const words = {
  add: keyword("ADD"),
  after: keyword("AFTER"),
  alter: keyword("ALTER"),
  as: keyword("AS"),
  before: keyword("BEFORE"),
  create: keyword("CREATE"),
  dropValue: phrase("DROP VALUE"),
  enum: keyword("ENUM"),
  ifNotExists: phrase("IF NOT EXISTS"),
  range: keyword("RANGE"),
  type: keyword("TYPE"),
  value: keyword("VALUE"),
};

const semicolon = punctuation(";");

const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

const endState = (what: string): string =>
  `supported syntax (ALTER TYPE … ${what} is not supported yet: a schema file declares the end state; rename it in CREATE TYPE, and answer the migration's rename question)`;

/** The `ALTER TYPE` actions outside the subset, with their rejections. */
const rejectedActions: readonly (readonly [Codec<void>, string])[] = [
  [phrase("RENAME VALUE"), endState("RENAME VALUE")],
  [phrase("RENAME TO"), endState("RENAME TO")],
  [phrase("SET SCHEMA"), endState("SET SCHEMA")],
  [phrase("OWNER TO"), notYet("ALTER TYPE … OWNER TO")],
  [phrase("RENAME ATTRIBUTE"), notYet("ALTER TYPE … RENAME ATTRIBUTE")],
  [phrase("ADD ATTRIBUTE"), notYet("ALTER TYPE … ADD ATTRIBUTE")],
  [phrase("DROP ATTRIBUTE"), notYet("ALTER TYPE … DROP ATTRIBUTE")],
  [phrase("ALTER ATTRIBUTE"), notYet("ALTER TYPE … ALTER ATTRIBUTE")],
  [keyword("SET"), notYet("ALTER TYPE … SET (…)")],
  [words.dropValue, "ADD VALUE (PostgreSQL cannot drop an enum value)"],
];

const labelTooLong = (label: string): boolean =>
  new TextEncoder().encode(label).length > maxLabelBytes;

const tooLong = `valid enum label (a label is at most ${maxLabelBytes} bytes)`;

const repeated = (label: string): string =>
  `valid enum label (label ${JSON.stringify(label)} is repeated)`;

/** One label: a string constant of at most 63 bytes. */
const readLabel = (state: Reader): Effect.Effect<string, ParseError> =>
  Effect.gen(function* () {
    const at = yield* tokenStart(state.cursor);
    const label = yield* need(state, stringValue);
    return labelTooLong(label) ? yield* rejectAt(at, tooLong) : label;
  });

const encodeLabel = (label: string): Effect.Effect<string, EncodeError> =>
  Effect.suspend((): Effect.Effect<string, EncodeError> => {
    if (typeof label !== "string") {
      return encodeError("An enum label is a string");
    }
    return labelTooLong(label)
      ? encodeError(`An enum label is at most ${maxLabelBytes} bytes`)
      : (stringValue.encode(label) as Effect.Effect<string, EncodeError>);
  });

/**
 * `AS ENUM ( [ 'label' [, …] ] )` after the name of a type; the other forms of `CREATE TYPE` are
 * rejected by name.
 */
export const readEnumDefinition = (state: Reader): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.as)) === undefined) {
      if (yield* peek(state, openParen)) {
        return yield* rejectAt(state.cursor, notYet("a base type, CREATE TYPE … (INPUT = …),"));
      }
      const next = yield* tokenStart(state.cursor);
      return yield* next.offset === next.source.length || (yield* peek(state, semicolon))
        ? rejectAt(next, notYet("a shell type, CREATE TYPE name,"))
        : rejectAt(next, "AS ENUM");
    }
    if (yield* peek(state, openParen)) {
      return yield* rejectAt(state.cursor, notYet("a composite type, CREATE TYPE … AS (…),"));
    }
    if (yield* peek(state, words.range)) {
      return yield* rejectAt(state.cursor, notYet("a range type, CREATE TYPE … AS RANGE,"));
    }
    yield* need(state, words.enum);
    yield* need(state, openParen);
    const labels: string[] = [];
    if ((yield* take(state, closeParen)) === undefined) {
      do {
        const at = yield* tokenStart(state.cursor);
        const label = yield* readLabel(state);
        if (labels.includes(label)) {
          return yield* rejectAt(at, repeated(label));
        }
        labels.push(label);
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
    }
    return labels;
  });

export const encodeEnumDefinition = (
  labels: readonly string[],
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(labels)) {
      return yield* encodeError("An enum type needs a label list");
    }
    if (new Set(labels).size !== labels.length) {
      return yield* encodeError("An enum label is repeated");
    }
    const written: string[] = [];
    for (const label of labels as readonly string[]) {
      written.push(yield* encodeLabel(label));
    }
    return `AS ENUM (${written.join(", ")})`;
  });

/** Builds `CREATE TYPE … AS ENUM`. */
export const createEnumTypeRule = (names: PostgresNames): Codec<CreateEnumType> =>
  located(
    "CreateEnumType",
    make<CreateEnumType>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TYPE"));
          }
          if ((yield* take(state, words.type)) === undefined) {
            return yield* rejectAt(state.cursor, "TYPE (CREATE TYPE takes no modifiers)");
          }
          if (yield* peek(state, words.ifNotExists)) {
            return yield* rejectAt(
              state.cursor,
              "type name (PostgreSQL has no CREATE TYPE IF NOT EXISTS)",
            );
          }
          const { name, schema } = yield* decodeQualifiedName(names, state);
          const labels = yield* readEnumDefinition(state);
          return finish(state, {
            _tag: "CreateEnumType" as const,
            labels,
            name,
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const target = yield* encodeQualifiedName(names, value);
          return `CREATE TYPE ${target} ${yield* encodeEnumDefinition(value.labels)}`;
        }),
    }),
  );

/** Builds `ALTER TYPE … ADD VALUE`; the other actions are rejected by name. */
export const alterTypeRule = (names: PostgresNames): Codec<AlterTypeAddValue> =>
  located(
    "AlterTypeAddValue",
    make<AlterTypeAddValue>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.type)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER TYPE"));
          }
          const { name, schema } = yield* decodeQualifiedName(names, state);
          for (const [form, expected] of rejectedActions) {
            if (yield* peek(state, form)) {
              return yield* rejectAt(state.cursor, expected);
            }
          }
          yield* need(state, words.add);
          yield* need(state, words.value);
          if (yield* peek(state, words.ifNotExists)) {
            return yield* rejectAt(
              state.cursor,
              "supported syntax (ALTER TYPE … ADD VALUE IF NOT EXISTS is not supported yet: a schema file declares each label once)",
            );
          }
          const label = yield* readLabel(state);
          const kind =
            (yield* take(state, words.before)) !== undefined
              ? ("BEFORE" as const)
              : (yield* take(state, words.after)) !== undefined
                ? ("AFTER" as const)
                : undefined;
          const position =
            kind === undefined ? undefined : { kind, label: yield* readLabel(state) };
          return finish(state, {
            _tag: "AlterTypeAddValue" as const,
            label,
            name,
            ...(position === undefined ? {} : { position }),
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const target = yield* encodeQualifiedName(names, value);
          const text = `ALTER TYPE ${target} ADD VALUE ${yield* encodeLabel(value.label)}`;
          const { position } = value;
          if (position === undefined) {
            return text;
          }
          if (position.kind !== "BEFORE" && position.kind !== "AFTER") {
            return yield* encodeError("A label position is BEFORE or AFTER");
          }
          return `${text} ${position.kind} ${yield* encodeLabel(position.label)}`;
        }),
    }),
  );
