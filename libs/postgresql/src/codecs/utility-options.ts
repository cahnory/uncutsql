// The option values of PostgreSQL's utility statements (`opt_boolean_or_string` and `NumericOnly`)
// and how `commands/define.c` reads them. `COPY` and the maintenance statements share them.
import { Effect } from "effect";

import type { ParseError } from "@uncutsql/codec";

import { closeParen, comma, need, take, takeWordOrString } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, numberValue, operator } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** An option's argument, as the node PostgreSQL's grammar makes of it. */
export type Argument =
  | { readonly kind: "float" | "string"; readonly text: string }
  | { readonly kind: "integer"; readonly value: number }
  | { readonly items: readonly string[]; readonly kind: "list" }
  | { readonly kind: "star" };

export const textArgument = (text: string): Argument => ({ kind: "string", text });

const analyzeWords = [keyword("ANALYZE"), keyword("ANALYSE")];

/** PostgreSQL's `analyze_keyword`, when it is next. */
export const takeAnalyze = (state: Reader) =>
  Effect.gen(function* () {
    for (const word of analyzeWords) {
      if ((yield* take(state, word)) !== undefined) {
        return true;
      }
    }
    return false;
  });

/** PostgreSQL's `utility_option_name`. */
const readOptionName = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    if (yield* takeAnalyze(state)) {
      return "analyze";
    }
    const found =
      (yield* take(state, names.columnId)) ?? (yield* take(state, names.typeFunctionName));
    return found === undefined ? yield* need(state, names.columnId) : found.value;
  });

/** The words PostgreSQL's `opt_boolean_or_string` reads that are reserved. */
const reservedValues = [
  [keyword("TRUE"), "true"],
  [keyword("FALSE"), "false"],
  [keyword("ON"), "on"],
] as const;

const minus = operator("-");
const plus = operator("+");

export const takeBooleanOrString = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    for (const [codec, text] of reservedValues) {
      if ((yield* take(state, codec)) !== undefined) {
        return text;
      }
    }
    return (yield* takeWordOrString(names, state))?.value;
  });

const integerDigits =
  /^(?:0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|\d(?:_?\d)*)$/;

export const integerOf = (digits: string): bigint | undefined =>
  integerDigits.test(digits) ? BigInt(digits.replaceAll("_", "")) : undefined;

/** PostgreSQL's `NumericOnly`, or nothing: an integer of 32 bits, else the text of the number. */
export const takeNumber = (state: Reader): Effect.Effect<Argument | undefined, ParseError> =>
  Effect.gen(function* () {
    const negative = (yield* take(state, minus)) !== undefined;
    const signed = negative || (yield* take(state, plus)) !== undefined;
    const digits = signed
      ? yield* need(state, numberValue)
      : (yield* take(state, numberValue))?.value;
    if (digits === undefined) {
      return undefined;
    }
    const value = integerOf(digits);
    return value !== undefined && value <= 2147483647n
      ? { kind: "integer", value: Number(negative ? -value : value) }
      : { kind: "float", text: negative ? `-${digits}` : digits };
  });

/**
 * `( name [value] [, …] )` after its parenthesis, as the record of `table`: the options of
 * `statement` are checked in the order written, `valueOf` giving what each holds, and the last of
 * an option written twice is held.
 */
export const readUtilityOptions = <Options, Kind>(
  names: PostgresNames,
  state: Reader,
  statement: string,
  table: readonly (readonly [string, string, Kind])[],
  valueOf: (
    name: string,
    kind: Kind,
    argument: Argument | undefined,
  ) => { readonly value: boolean | number | string } | { readonly refused: string },
): Effect.Effect<Options, ParseError> =>
  Effect.gen(function* () {
    const found: Record<string, boolean | number | string> = {};
    do {
      const at = state.cursor;
      const name = yield* readOptionName(names, state);
      const text = yield* takeBooleanOrString(names, state);
      const argument = text === undefined ? yield* takeNumber(state) : textArgument(text);
      const entry = table.find(([written]) => written === name);
      if (entry === undefined) {
        return yield* rejectAt(at, `unrecognized ${statement} option "${name}"`);
      }
      const value = valueOf(name, entry[2], argument);
      if ("refused" in value) {
        return yield* rejectAt(at, value.refused);
      }
      found[entry[1]] = value.value;
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return found as Options;
  });

/** `defGetString`, for an argument that is there. */
export const textOf = (argument: Argument): string => {
  switch (argument.kind) {
    case "integer":
      return String(argument.value);
    case "list":
      return argument.items.join(".");
    case "star":
      return "*";
    default:
      return argument.text;
  }
};

/** `defGetBoolean`: no argument is true. */
export const booleanOf = (argument: Argument | undefined): boolean | undefined => {
  if (argument === undefined) {
    return true;
  }
  if (argument.kind === "integer") {
    return argument.value === 1 ? true : argument.value === 0 ? false : undefined;
  }
  const lower = textOf(argument).toLowerCase();
  return lower === "true" || lower === "on"
    ? true
    : lower === "false" || lower === "off"
      ? false
      : undefined;
};
