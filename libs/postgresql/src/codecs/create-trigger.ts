import { Effect, Result } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, SourceNode } from "@uncutsql/codec";

import { lowercaseAscii } from "../lexer/characters.ts";
import { quotedIdentifier, scanWord } from "../lexer/identifier.ts";
import { trivia } from "../lexer/trivia.ts";
import {
  closeParen,
  comma,
  decodeDeferrability,
  decodeQualifiedName,
  deferrabilityOf,
  encodeDeferrability,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import type { Deferrability } from "./create-table/types.ts";
import { encodeError, rejectAt, tokenStart } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, numberValue, operator, punctuation, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

export type TriggerTiming = "AFTER" | "BEFORE" | "INSTEAD OF";

/** One event; `columns` are those of `UPDATE OF`, in written order. */
export type TriggerEvent =
  | { readonly kind: "DELETE" | "INSERT" | "TRUNCATE" }
  | { readonly columns?: readonly string[]; readonly kind: "UPDATE" };

/** `{OLD | NEW} TABLE [AS] name`; `as` is present when `AS` was written. */
export interface TriggerTransition {
  readonly as?: true;
  readonly kind: "NEW" | "OLD";
  readonly name: string;
}

/** `FOR [EACH] {ROW | STATEMENT}`. */
export interface TriggerLevel {
  readonly each: boolean;
  readonly level: "ROW" | "STATEMENT";
}

/**
 * An argument as written: a string constant, an unsigned number kept as its text, or a name or
 * key word, which is folded unless `quoted`.
 */
export type TriggerArgument =
  | { readonly kind: "identifier"; readonly quoted?: true; readonly value: string }
  | { readonly kind: "number" | "string"; readonly value: string };

/**
 * `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER` (ADR 0027 Decision 1). The AST keeps the written
 * form, so formatting is a fixed point. `schema` and `table` name the relation.
 */
export interface CreateTrigger {
  readonly _tag: "CreateTrigger";
  readonly arguments: readonly TriggerArgument[];
  readonly constraint: boolean;
  /** The written deferral clauses of a constraint trigger. */
  readonly deferral?: Deferrability;
  readonly events: readonly TriggerEvent[];
  readonly execute: "FUNCTION" | "PROCEDURE";
  readonly forEach?: TriggerLevel;
  readonly function: QualifiedName;
  readonly name: string;
  readonly orReplace: boolean;
  /** One or two items, in written order. */
  readonly referencing?: readonly TriggerTransition[];
  readonly schema?: string;
  readonly table: string;
  readonly timing: TriggerTiming;
  readonly when?: Expression;
}

/** The codecs CREATE TRIGGER is built from. */
export interface CreateTriggerRules {
  readonly names: PostgresNames;
  /** The `WHEN` condition: a full expression without subqueries. */
  readonly whenExpression: Codec<Expression>;
}

const words = {
  after: keyword("AFTER"),
  as: keyword("AS"),
  before: keyword("BEFORE"),
  constraint: keyword("CONSTRAINT"),
  create: keyword("CREATE"),
  deferrable: keyword("DEFERRABLE"),
  delete: keyword("DELETE"),
  each: keyword("EACH"),
  execute: keyword("EXECUTE"),
  for: keyword("FOR"),
  from: keyword("FROM"),
  function: keyword("FUNCTION"),
  initially: keyword("INITIALLY"),
  insert: keyword("INSERT"),
  insteadOf: phrase("INSTEAD OF"),
  new: keyword("NEW"),
  notDeferrable: phrase("NOT DEFERRABLE"),
  of: keyword("OF"),
  old: keyword("OLD"),
  on: keyword("ON"),
  or: keyword("OR"),
  orReplace: phrase("OR REPLACE"),
  procedure: keyword("PROCEDURE"),
  referencing: keyword("REFERENCING"),
  row: keyword("ROW"),
  statement: keyword("STATEMENT"),
  table: keyword("TABLE"),
  trigger: keyword("TRIGGER"),
  truncate: keyword("TRUNCATE"),
  update: keyword("UPDATE"),
  when: keyword("WHEN"),
};

const minus = operator("-");
const dot = punctuation(".");

/** The expected-text of a form PostgreSQL rejects too, with its reason. */
const invalid = (reason: string): string => `InvalidTrigger: ${reason}`;

const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

const wholeRow =
  "supported syntax (whole-row OLD and NEW references in WHEN are not supported yet)";

const isRowName = (name: string): boolean => name === "old" || name === "new";

const messages = {
  constraintLevel: invalid("a constraint trigger must be FOR EACH ROW"),
  constraintReferencing: invalid("a constraint trigger cannot have a REFERENCING clause"),
  constraintReplace: invalid("PostgreSQL does not support CREATE OR REPLACE CONSTRAINT TRIGGER"),
  constraintTiming: invalid("a constraint trigger must be AFTER"),
  duplicateColumn: (column: string) =>
    invalid(`column ${JSON.stringify(column)} specified more than once`),
  duplicateEvent: invalid("duplicate trigger events specified"),
  duplicateTransition: (kind: string) =>
    invalid(`${kind} TABLE cannot be specified multiple times`),
  negative: invalid("a trigger argument cannot be negative"),
  plainDeferral: invalid("only a constraint trigger can be DEFERRABLE or INITIALLY"),
  rowTransition: invalid("ROW variable naming in the REFERENCING clause is not supported"),
};

/** The offset of the first `OLD.*` or `NEW.*` before the closing parenthesis of `WHEN (`. */
const findRowStar = (
  names: PostgresNames,
  from: Cursor,
): Effect.Effect<Cursor | undefined, never> =>
  Effect.gen(function* () {
    let at = from;
    let depth = 0;
    const next = <A>(codec: Codec<A>, cursor: Cursor) => Effect.result(codec.decode(cursor));
    while (true) {
      const skipped = yield* Effect.result(trivia.decode(at));
      if (Result.isFailure(skipped)) {
        return undefined;
      }
      at = skipped.success.next;
      const char = at.source[at.offset];
      if (char === undefined || char === ";" || (char === ")" && depth === 0)) {
        return undefined;
      }
      const string = yield* next(stringValue, at);
      if (Result.isSuccess(string)) {
        at = string.success.next;
        continue;
      }
      const word = yield* next(names.columnLabel, at);
      if (Result.isFailure(word)) {
        depth += char === "(" ? 1 : char === ")" ? -1 : 0;
        at = { ...at, offset: at.offset + 1 };
        continue;
      }
      if (isRowName(word.success.value)) {
        const separator = yield* next(dot, word.success.next);
        if (Result.isSuccess(separator)) {
          const star = yield* next(operator("*"), separator.success.next);
          if (Result.isSuccess(star)) {
            return at;
          }
        }
      }
      at = word.success.next;
    }
  });

/** The first column reference node that is a bare `OLD` or `NEW`. */
const findBareRow = (
  names: PostgresNames,
  source: string,
  nodes: readonly SourceNode[],
): Effect.Effect<Cursor | undefined, ParseError> =>
  Effect.gen(function* () {
    for (const node of nodes) {
      const [only, ...others] = node.children;
      if (node.kind === "ColumnReference" && only !== undefined && others.length === 0) {
        const at = { offset: only.start, source };
        const name = yield* names.columnId.decode(at);
        if (isRowName(name.value)) {
          return at;
        }
      }
      const found: Cursor | undefined = yield* findBareRow(names, source, node.children);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  });

const holdsBareRow = (node: unknown): boolean => {
  if (typeof node !== "object" || node === null) {
    return false;
  }
  const value = node as { readonly _tag?: unknown; readonly column?: unknown; table?: unknown };
  return value._tag === "ColumnReference" && value.table === undefined
    ? isRowName(String(value.column))
    : Object.values(node).some(holdsBareRow);
};

/** Why `value` cannot be written, as the decoder would reject its text. */
const encodingProblem = (value: CreateTrigger): string | undefined => {
  if (!Array.isArray(value.events) || value.events.length === 0) {
    return "CREATE TRIGGER needs at least one event";
  }
  if (new Set(value.events.map((event) => event.kind)).size !== value.events.length) {
    return messages.duplicateEvent;
  }
  if (!["AFTER", "BEFORE", "INSTEAD OF"].includes(value.timing)) {
    return "Unknown trigger timing";
  }
  if (value.execute !== "FUNCTION" && value.execute !== "PROCEDURE") {
    return "A trigger executes a FUNCTION or a PROCEDURE";
  }
  if (value.referencing !== undefined) {
    const kinds = value.referencing.map((item) => item.kind);
    if (kinds.length === 0 || kinds.some((kind) => kind !== "NEW" && kind !== "OLD")) {
      return "REFERENCING needs OLD TABLE or NEW TABLE items";
    }
    if (new Set(kinds).size !== kinds.length) {
      return messages.duplicateTransition(kinds[0]!);
    }
  }
  if (value.forEach !== undefined && !["ROW", "STATEMENT"].includes(value.forEach.level)) {
    return "A trigger is FOR EACH ROW or STATEMENT";
  }
  if (value.when !== undefined && holdsBareRow(value.when)) {
    return wholeRow;
  }
  if (!value.constraint) {
    return value.deferral === undefined ? undefined : messages.plainDeferral;
  }
  if (value.orReplace) {
    return messages.constraintReplace;
  }
  if (value.timing !== "AFTER") {
    return messages.constraintTiming;
  }
  if (value.referencing !== undefined) {
    return messages.constraintReferencing;
  }
  if (value.forEach?.level !== "ROW") {
    return messages.constraintLevel;
  }
  return value.deferral?.initially === "DEFERRED" && value.deferral.deferrable === false
    ? invalid("INITIALLY DEFERRED requires DEFERRABLE")
    : undefined;
};

/** Builds `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER`. */
export const createTriggerRule = ({
  names,
  whenExpression,
}: CreateTriggerRules): Codec<CreateTrigger> => {
  const decodeColumns = (state: Reader): Effect.Effect<readonly string[], ParseError> =>
    Effect.gen(function* () {
      const columns: string[] = [];
      do {
        const at = yield* tokenStart(state.cursor);
        const column = yield* need(state, names.columnId);
        if (columns.includes(column)) {
          return yield* rejectAt(at, messages.duplicateColumn(column));
        }
        columns.push(column);
      } while ((yield* take(state, comma)) !== undefined);
      return columns;
    });

  const decodeEvents = (state: Reader): Effect.Effect<readonly TriggerEvent[], ParseError> =>
    Effect.gen(function* () {
      const events: TriggerEvent[] = [];
      do {
        const at = yield* tokenStart(state.cursor);
        let event: TriggerEvent;
        if ((yield* take(state, words.insert)) !== undefined) {
          event = { kind: "INSERT" };
        } else if ((yield* take(state, words.delete)) !== undefined) {
          event = { kind: "DELETE" };
        } else if ((yield* take(state, words.truncate)) !== undefined) {
          event = { kind: "TRUNCATE" };
        } else if ((yield* take(state, words.update)) !== undefined) {
          event =
            (yield* take(state, words.of)) === undefined
              ? { kind: "UPDATE" }
              : { columns: yield* decodeColumns(state), kind: "UPDATE" };
        } else {
          return yield* rejectAt(at, "INSERT, UPDATE, DELETE or TRUNCATE");
        }
        if (events.some((other) => other.kind === event.kind)) {
          return yield* rejectAt(at, messages.duplicateEvent);
        }
        events.push(event);
      } while ((yield* take(state, words.or)) !== undefined);
      return events;
    });

  const peekDeferral = (state: Reader): Effect.Effect<boolean, ParseError> =>
    Effect.gen(function* () {
      return (
        (yield* peek(state, words.deferrable)) ||
        (yield* peek(state, words.notDeferrable)) ||
        (yield* peek(state, words.initially))
      );
    });

  const rejectPlainDeferral = (
    state: Reader,
    constraint: boolean,
  ): Effect.Effect<void, ParseError> =>
    Effect.gen(function* () {
      if (!constraint && (yield* peekDeferral(state))) {
        return yield* rejectAt(state.cursor, messages.plainDeferral);
      }
    });

  const decodeDeferral = (state: Reader): Effect.Effect<Deferrability | undefined, ParseError> =>
    Effect.gen(function* () {
      if (!(yield* peekDeferral(state))) {
        return undefined;
      }
      const at = state.cursor;
      const initiallyFirst = yield* peek(state, words.initially);
      const value = yield* decodeDeferrability(state);
      if (initiallyFirst && value.deferrable !== undefined) {
        return yield* rejectAt(at, notYet("INITIALLY before DEFERRABLE or NOT DEFERRABLE"));
      }
      return deferrabilityOf(value);
    });

  const decodeReferencing = (
    state: Reader,
  ): Effect.Effect<readonly TriggerTransition[], ParseError> =>
    Effect.gen(function* () {
      const items: TriggerTransition[] = [];
      while (true) {
        const at = yield* tokenStart(state.cursor);
        const kind =
          (yield* take(state, words.old)) !== undefined
            ? ("OLD" as const)
            : (yield* take(state, words.new)) !== undefined
              ? ("NEW" as const)
              : undefined;
        if (kind === undefined) {
          return items.length > 0 ? items : yield* rejectAt(at, "OLD TABLE or NEW TABLE");
        }
        if (yield* peek(state, words.row)) {
          return yield* rejectAt(at, messages.rowTransition);
        }
        yield* need(state, words.table);
        if (items.some((item) => item.kind === kind)) {
          return yield* rejectAt(at, messages.duplicateTransition(kind));
        }
        const as = (yield* take(state, words.as)) !== undefined;
        const name = yield* need(state, names.columnId);
        items.push({ ...(as ? { as: true as const } : {}), kind, name });
      }
    });

  const decodeWhen = (state: Reader): Effect.Effect<Expression, ParseError> =>
    Effect.gen(function* () {
      yield* need(state, openParen);
      const inside = state.cursor;
      const from = state.nodes.length;
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const expression = yield* need(state, whenExpression);
          yield* need(state, closeParen);
          return expression;
        }),
      );
      if (Result.isFailure(result)) {
        // `OLD.*` is no expression of the grammar: name it instead of the generic failure.
        const star = yield* findRowStar(names, inside);
        return yield* star === undefined ? Effect.fail(result.failure) : rejectAt(star, wholeRow);
      }
      const bare = yield* findBareRow(names, inside.source, state.nodes.slice(from));
      return bare === undefined ? result.success : yield* rejectAt(bare, wholeRow);
    });

  const decodeArgument = (state: Reader): Effect.Effect<TriggerArgument, ParseError> =>
    Effect.gen(function* () {
      const at = yield* tokenStart(state.cursor);
      const string = yield* take(state, stringValue);
      if (string !== undefined) {
        return { kind: "string" as const, value: string.value };
      }
      if (yield* peek(state, minus)) {
        return yield* rejectAt(at, messages.negative);
      }
      const number = yield* take(state, numberValue);
      if (number !== undefined) {
        return /[eE]/.test(number.value)
          ? yield* rejectAt(at, notYet("a trigger argument with an exponent"))
          : { kind: "number" as const, value: number.value };
      }
      const value = yield* need(state, names.columnLabel);
      return {
        kind: "identifier" as const,
        ...(at.source[at.offset] === '"' ? { quoted: true as const } : {}),
        value,
      };
    });

  const encodeArgument = (argument: TriggerArgument): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (argument.kind) {
        case "string":
          return yield* stringValue.encode(argument.value);
        case "number":
          return /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(argument.value)
            ? argument.value
            : yield* encodeError(`Invalid trigger argument number: ${argument.value}`);
        case "identifier": {
          if (argument.quoted === true) {
            return yield* quotedIdentifier.encode(argument.value);
          }
          // A bare word is written bare, key words included, when it reads back unchanged.
          const { value } = argument;
          return scanWord(value, 0) === value.length && lowercaseAscii(value) === value
            ? value
            : yield* encodeError(`A bare trigger argument must be a folded word: ${value}`);
        }
        default:
          return yield* encodeError("Unknown trigger argument");
      }
    });

  const encodeEvent = (event: TriggerEvent): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (!["DELETE", "INSERT", "TRUNCATE", "UPDATE"].includes(event.kind)) {
        return yield* encodeError("Unknown trigger event");
      }
      if (event.kind !== "UPDATE" || event.columns === undefined) {
        return event.kind;
      }
      if (event.columns.length === 0) {
        return yield* encodeError("UPDATE OF needs at least one column");
      }
      const columns: string[] = [];
      for (const [index, column] of event.columns.entries()) {
        if (event.columns.indexOf(column) !== index) {
          return yield* encodeError(messages.duplicateColumn(column));
        }
        columns.push(yield* names.columnId.encode(column));
      }
      return `UPDATE OF ${columns.join(", ")}`;
    });

  return located(
    "CreateTrigger",
    make<CreateTrigger>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TRIGGER"));
          }
          const replaceAt = yield* tokenStart(state.cursor);
          const orReplace = (yield* take(state, words.orReplace)) !== undefined;
          const constraint = (yield* take(state, words.constraint)) !== undefined;
          if ((yield* take(state, words.trigger)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TRIGGER"));
          }
          if (orReplace && constraint) {
            return yield* rejectAt(replaceAt, messages.constraintReplace);
          }
          const name = yield* need(state, names.columnId);
          const timingAt = yield* tokenStart(state.cursor);
          const timing: TriggerTiming | undefined =
            (yield* take(state, words.before)) !== undefined
              ? "BEFORE"
              : (yield* take(state, words.after)) !== undefined
                ? "AFTER"
                : (yield* take(state, words.insteadOf)) !== undefined
                  ? "INSTEAD OF"
                  : undefined;
          if (timing === undefined) {
            return yield* rejectAt(timingAt, "BEFORE, AFTER or INSTEAD OF");
          }
          if (constraint && timing !== "AFTER") {
            return yield* rejectAt(timingAt, messages.constraintTiming);
          }
          const events = yield* decodeEvents(state);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          if (constraint && (yield* peek(state, words.from))) {
            return yield* rejectAt(state.cursor, notYet("CREATE CONSTRAINT TRIGGER … FROM"));
          }
          yield* rejectPlainDeferral(state, constraint);
          const deferral = constraint ? yield* decodeDeferral(state) : undefined;
          let referencing: readonly TriggerTransition[] | undefined;
          const referencingAt = yield* tokenStart(state.cursor);
          if ((yield* take(state, words.referencing)) !== undefined) {
            if (constraint) {
              return yield* rejectAt(referencingAt, messages.constraintReferencing);
            }
            referencing = yield* decodeReferencing(state);
          }
          yield* rejectPlainDeferral(state, constraint);
          let forEach: TriggerLevel | undefined;
          const forAt = yield* tokenStart(state.cursor);
          if ((yield* take(state, words.for)) !== undefined) {
            const each = (yield* take(state, words.each)) !== undefined;
            const row = (yield* take(state, words.row)) !== undefined;
            if (!row) {
              yield* need(state, words.statement);
            }
            forEach = { each, level: row ? "ROW" : "STATEMENT" };
          }
          if (constraint && forEach?.level !== "ROW") {
            return yield* rejectAt(forAt, messages.constraintLevel);
          }
          yield* rejectPlainDeferral(state, constraint);
          const when =
            (yield* take(state, words.when)) === undefined ? undefined : yield* decodeWhen(state);
          yield* rejectPlainDeferral(state, constraint);
          yield* need(state, words.execute);
          const procedure = (yield* take(state, words.procedure)) !== undefined;
          if (!procedure) {
            yield* need(state, words.function);
          }
          const target = yield* decodeQualifiedName(names, state);
          yield* need(state, openParen);
          const parameters: TriggerArgument[] = [];
          if ((yield* take(state, closeParen)) === undefined) {
            do {
              parameters.push(yield* decodeArgument(state));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          return finish(state, {
            _tag: "CreateTrigger" as const,
            arguments: parameters,
            constraint,
            ...(deferral === undefined ? {} : { deferral }),
            events,
            execute: procedure ? ("PROCEDURE" as const) : ("FUNCTION" as const),
            ...(forEach === undefined ? {} : { forEach }),
            function: target,
            name,
            orReplace,
            ...(referencing === undefined ? {} : { referencing }),
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
            timing,
            ...(when === undefined ? {} : { when }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const problem = encodingProblem(value);
          if (problem !== undefined) {
            return yield* encodeError(problem);
          }
          const events: string[] = [];
          for (const event of value.events) {
            events.push(yield* encodeEvent(event));
          }
          const relation = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          const parts = [
            `CREATE ${value.orReplace ? "OR REPLACE " : ""}${value.constraint ? "CONSTRAINT " : ""}TRIGGER ${yield* names.columnId.encode(value.name)}`,
            `${value.timing} ${events.join(" OR ")} ON ${relation}`,
          ];
          if (value.deferral !== undefined) {
            parts.push(encodeDeferrability(value.deferral).trim());
          }
          if (value.referencing !== undefined) {
            parts.push("REFERENCING");
            for (const item of value.referencing) {
              parts.push(
                `${item.kind} TABLE ${item.as === true ? "AS " : ""}${yield* names.columnId.encode(item.name)}`,
              );
            }
          }
          if (value.forEach !== undefined) {
            parts.push(`FOR ${value.forEach.each ? "EACH " : ""}${value.forEach.level}`);
          }
          if (value.when !== undefined) {
            parts.push(`WHEN (${yield* whenExpression.encode(value.when)})`);
          }
          const args: string[] = [];
          for (const argument of value.arguments) {
            args.push(yield* encodeArgument(argument));
          }
          const target = yield* encodeQualifiedName(names, value.function);
          parts.push(`EXECUTE ${value.execute} ${target}(${args.join(", ")})`);
          return parts.filter((part) => part !== "").join(" ");
        }),
    }),
  );
};

/**
 * Rejects `ALTER TRIGGER name ON relation action`, naming the action. `at` is the `TRIGGER` word,
 * where a statement without a known action is rejected.
 */
export const rejectAlterTrigger = (at: Cursor): Effect.Effect<never, ParseError> =>
  Effect.gen(function* () {
    /** The next name or word, folded when bare, with its start and the cursor after it. */
    const token = (cursor: Cursor) =>
      Effect.gen(function* () {
        const start = (yield* trivia.decode(cursor)).next;
        if (start.source[start.offset] === '"') {
          return { next: (yield* quotedIdentifier.decode(start)).next, start, word: undefined };
        }
        const end = scanWord(start.source, start.offset);
        return end === undefined
          ? { next: start, start, word: undefined }
          : {
              next: { ...start, offset: end },
              start,
              word: lowercaseAscii(start.source.slice(start.offset, end)),
            };
      });
    const trigger = yield* token(at);
    const on = yield* token((yield* token(trigger.next)).next);
    let relation = yield* token(on.next);
    const separator = (yield* trivia.decode(relation.next)).next;
    if (separator.source[separator.offset] === ".") {
      relation = yield* token({ ...separator, offset: separator.offset + 1 });
    }
    const action = yield* token(relation.next);
    const form =
      on.word !== "on"
        ? undefined
        : action.word === "rename"
          ? "RENAME TO"
          : action.word === "depends"
            ? "DEPENDS ON EXTENSION"
            : action.word === "no"
              ? "NO DEPENDS ON EXTENSION"
              : undefined;
    return yield* form === undefined
      ? rejectAt(trigger.start, notYet("ALTER TRIGGER"))
      : rejectAt(action.start, notYet(`ALTER TRIGGER … ${form}`));
  });
