// The generic option lists of the foreign data statements (ADR 0073 Decision 8.4), as PostgreSQL 18's
// `create_generic_options` and `alter_generic_options` read them: `OPTIONS ( name 'value' [, …] )`
// of a create, and `OPTIONS ( [ADD | SET | DROP] name ['value'] [, …] )` of an alter. User mappings
// and foreign tables read the same lists.
import { Effect } from "effect";

import { encodeError } from "@uncutsql/codec";
import type { EncodeError, ParseError } from "@uncutsql/codec";

import { closeParen, comma, need, openParen, peek, reader, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** One `name 'value'` of a create list. */
export interface CreateOption {
  readonly name: string;
  readonly value: string;
}

/** What an option of an alter list does. A bare `name 'value'` is read as `ADD`. */
export type OptionAction = "ADD" | "DROP" | "SET";

/** One element of an alter list; `DROP` has no value, the others have one. */
export interface AlterOption {
  readonly action: OptionAction;
  readonly name: string;
  readonly value?: string;
}

const words = {
  add: keyword("ADD"),
  drop: keyword("DROP"),
  options: keyword("OPTIONS"),
  set: keyword("SET"),
};

const actions: readonly (readonly [OptionAction, typeof words.add])[] = [
  ["ADD", words.add],
  ["SET", words.set],
  ["DROP", words.drop],
];

/** Reads `( element [, …] )`, at least one. */
const list = <A>(
  state: Reader,
  element: (state: Reader) => Effect.Effect<A, ParseError>,
): Effect.Effect<readonly A[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const found: A[] = [];
    do {
      found.push(yield* element(state));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return found;
  });

/** Reads `OPTIONS ( name 'value' [, …] )` when it is next. */
export const takeCreateOptions = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<readonly CreateOption[] | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.options)) === undefined) {
      return undefined;
    }
    return yield* list(state, (at) =>
      Effect.gen(function* () {
        const name = yield* need(at, names.columnLabel);
        return { name, value: yield* need(at, stringValue) };
      }),
    );
  });

/**
 * Reads `OPTIONS ( [ADD | SET | DROP] name ['value'] [, …] )` when it is next. `ADD`, `SET` and
 * `DROP` are actions only before a name: `set 'x'` is an option named `set`, which `ADD` reads.
 */
export const takeAlterOptions = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<readonly AlterOption[] | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.options)) === undefined) {
      return undefined;
    }
    return yield* list(state, (at) =>
      Effect.gen(function* () {
        for (const [action, word] of actions) {
          const probe = reader(at.cursor);
          if ((yield* take(probe, word)) !== undefined && (yield* peek(probe, names.columnLabel))) {
            yield* need(at, word);
            const name = yield* need(at, names.columnLabel);
            return action === "DROP"
              ? { action, name }
              : { action, name, value: yield* need(at, stringValue) };
          }
        }
        const name = yield* need(at, names.columnLabel);
        return { action: "ADD" as const, name, value: yield* need(at, stringValue) };
      }),
    );
  });

/** `OPTIONS (name 'value', …)`; an empty list is an error. */
export const encodeCreateOptions = (
  names: PostgresNames,
  options: readonly CreateOption[],
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (options.length === 0) {
      return yield* encodeError("An OPTIONS list has at least one option");
    }
    const parts: string[] = [];
    for (const option of options) {
      parts.push(
        `${yield* names.columnLabel.encode(option.name)} ${yield* stringValue.encode(option.value)}`,
      );
    }
    return `OPTIONS (${parts.join(", ")})`;
  });

/** `OPTIONS (ADD name 'value', SET name 'value', DROP name)`; an empty list is an error. */
export const encodeAlterOptions = (
  names: PostgresNames,
  options: readonly AlterOption[],
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (options.length === 0) {
      return yield* encodeError("An OPTIONS list has at least one option");
    }
    const parts: string[] = [];
    for (const option of options) {
      const name = yield* names.columnLabel.encode(option.name);
      if (option.action === "DROP") {
        if (option.value !== undefined) {
          return yield* encodeError("DROP of an option takes no value");
        }
        parts.push(`DROP ${name}`);
      } else if (option.action === "ADD" || option.action === "SET") {
        if (option.value === undefined) {
          return yield* encodeError(`${option.action} of an option takes a value`);
        }
        parts.push(`${option.action} ${name} ${yield* stringValue.encode(option.value)}`);
      } else {
        return yield* encodeError("An option action is ADD, SET or DROP");
      }
    }
    return `OPTIONS (${parts.join(", ")})`;
  });
