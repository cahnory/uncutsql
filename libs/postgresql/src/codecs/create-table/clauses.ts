import { Effect } from "effect";

import { attempt, encodeError, expect, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";

import { trivia } from "../../lexer/trivia.ts";
import { rejectAt } from "../expression/members.ts";
import { keyword, numberValue, operator, punctuation, stringValue } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type {
  Deferrability,
  IdentityOption,
  ReferenceClause,
  ReferentialAction,
  SequenceOption,
} from "./types.ts";

/*
 * Clauses shared by CREATE SCHEMA, CREATE TABLE and its constraints. Every codec here is built
 * once, by the assembly or at module load, and holds no mutable state: a `Reader` lives for one
 * decode call only.
 */

/** `{ [key]: true }` when `on`, else nothing: a flag of a node is absent or `true`. */
export const flag = <K extends string>(key: K, on: boolean): { readonly [P in K]?: true } =>
  (on ? { [key]: true } : {}) as { readonly [P in K]?: true };

/** Whether a boolean flag of a node is absent or `true`. */
export const isFlag = (value: unknown): boolean => value === undefined || value === true;

/** Gives a statement codec a syntax node named after the tag of the value it reads. */
export const tagged = <A extends { readonly _tag: string }>(statement: Codec<A>): Codec<A> =>
  make<A>({
    decode: (cursor) =>
      Effect.map(statement.decode(cursor), (result) => ({
        ...result,
        nodes: [
          {
            children: result.nodes,
            end: result.next.offset,
            kind: result.value._tag,
            start: cursor.offset,
          },
        ],
      })),
    encode: statement.encode,
  });

/** The cursor and source nodes of one decode call. */
export interface Reader {
  cursor: Cursor;
  readonly nodes: SourceNode[];
}

export const reader = (cursor: Cursor): Reader => ({ cursor, nodes: [] });

const advance = <A>(state: Reader, found: Read<A>): Read<A> => {
  state.cursor = found.next;
  state.nodes.push(...found.nodes);
  return found;
};

/** Reads `codec` when it matches. An uncommitted failure gives `undefined` and reads nothing. */
export const take = <A>(
  state: Reader,
  codec: Codec<A>,
): Effect.Effect<Read<A> | undefined, ParseError> =>
  Effect.map(attempt(codec, state.cursor), (found) =>
    found === undefined ? undefined : advance(state, found),
  );

const dropBehaviors = { cascade: keyword("CASCADE"), restrict: keyword("RESTRICT") };

/**
 * Takes the `CASCADE` or `RESTRICT` that ends a drop: `{ cascade: true }` for `CASCADE`, and none
 * for `RESTRICT` (the default) and for neither.
 */
export const takeDropBehavior = (
  state: Reader,
): Effect.Effect<{ readonly cascade?: true }, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, dropBehaviors.cascade)) !== undefined) {
      return { cascade: true as const };
    }
    yield* take(state, dropBehaviors.restrict);
    return {};
  });

/** Reads `codec`, which must match: a failure is committed. */
export const need = <A>(state: Reader, codec: Codec<A>): Effect.Effect<A, ParseError> =>
  Effect.map(expect(codec, state.cursor), (found) => advance(state, found).value);

/** Whether `codec` matches at the reader, without reading it. */
export const peek = <A>(state: Reader, codec: Codec<A>): Effect.Effect<boolean, ParseError> =>
  Effect.map(attempt(codec, state.cursor), (found) => found !== undefined);

/** The read of `value` at the reader's position. */
export const finish = <A>(state: Reader, value: A): Read<A> =>
  read(value, state.cursor, state.nodes);

/** A codec of the statements that `body` reads, naming its syntax nodes after their tags. */
export const statementCodec = <A extends { readonly _tag: string }>(
  body: (state: Reader, start: Cursor) => Effect.Effect<A, ParseError>,
  encode: (value: A) => Effect.Effect<string, EncodeError>,
): Codec<A> =>
  tagged(
    make<A>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          return finish(state, yield* body(state, cursor));
        }),
      encode,
    }),
  );

/** PostgreSQL's `NonReservedWord_or_Sconst`: any name but a reserved word, or a string. */
export const takeWordOrString = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    return (
      (yield* take(state, stringValue)) ??
      (yield* take(state, names.columnId)) ??
      (yield* take(state, names.typeFunctionName))
    );
  });

/** A string constant that must be here. */
export const needString = (state: Reader) =>
  Effect.map(need(state, stringValue), (found): string => found);

/** The expected-text of a committed rejection of an out-of-scope form. */
export const unsupported = (what: string): string => `supported syntax (${what} is not supported)`;

/** A committed rejection when one of `forms` starts at the reader. */
export const rejectForms = (
  state: Reader,
  forms: readonly (readonly [Codec<void>, string])[],
): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, what] of forms) {
      if (yield* peek(state, codec)) {
        return yield* rejectAt(state.cursor, unsupported(what));
      }
    }
  });

/** Tokens read in sequence; a partial match fails uncommitted and reads nothing. */
export const sequence = (text: string, parts: readonly Codec<void>[]): Codec<void> =>
  make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let next = cursor;
        for (const part of parts) {
          next = (yield* Effect.mapError(part.decode(next), (error) =>
            error.with({ committed: false }),
          )).next;
        }
        return read(undefined, next);
      }),
    encode: () => Effect.succeed(text),
  });

/** Key words read in sequence; a partial match fails uncommitted and reads nothing. */
export const phrase = (text: string): Codec<void> => sequence(text, text.split(" ").map(keyword));

export const openParen = punctuation("(");
export const closeParen = punctuation(")");
export const comma = punctuation(",");
export const dot = punctuation(".");

const onlyKeyword = keyword("ONLY");
const star = operator("*");

/** Requires a value to be a nonempty array. */
export const nonEmpty = <A>(
  values: readonly A[] | undefined,
  what: string,
): Effect.Effect<readonly A[], EncodeError> =>
  Array.isArray(values) && values.length > 0
    ? Effect.succeed(values)
    : encodeError(`Expected at least one ${what}`);

/** `[schema.]name`, a qualified name. A third part is rejected. */
export interface QualifiedName {
  readonly name: string;
  readonly schema?: string;
}

/**
 * Replaces the nodes read since index `from` by one `kind` node around them, from `start` to the
 * reader. Leading trivia is never part of a read, so the reader ends at the last token.
 */
export const wrapNodes = (state: Reader, from: number, kind: string, start: number): void => {
  const children = state.nodes.splice(from);
  state.nodes.push({ children, end: state.cursor.offset, kind, start });
};

/** The offset of the next token: the reader's position after leading trivia. */
const tokenStart = (state: Reader): Effect.Effect<number, ParseError> =>
  Effect.map(trivia.decode(state.cursor), ({ next }) => next.offset);

/**
 * Reads `[schema.]name`: `ColId`, then `ColLabel` after the dot, as PostgreSQL's `qualified_name`.
 * Emits one `QualifiedName` node whose children are the one or two `Identifier` nodes.
 */
export const decodeQualifiedName = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<QualifiedName, ParseError> =>
  Effect.gen(function* () {
    const from = state.nodes.length;
    const start = yield* tokenStart(state);
    const first = yield* need(state, names.columnId);
    if ((yield* take(state, dot)) === undefined) {
      wrapNodes(state, from, "QualifiedName", start);
      return { name: first };
    }
    const second = yield* need(state, names.columnLabel);
    if (yield* peek(state, dot)) {
      return yield* rejectAt(state.cursor, unsupported("a three-part name"));
    }
    wrapNodes(state, from, "QualifiedName", start);
    return { name: second, schema: first };
  });

/** A written `[schema.]collation`, as the AST of a column, attribute or index term keeps it. */
export interface CollationRef {
  readonly collation: string;
  readonly collationSchema?: string;
}

/** `[schema.]collation` after `COLLATE`. */
export const decodeCollationRef = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<CollationRef, ParseError> =>
  Effect.map(decodeQualifiedName(names, state), ({ name, schema }) => ({
    collation: name,
    ...(schema === undefined ? {} : { collationSchema: schema }),
  }));

/** `[schema.]collation` written back. */
export const encodeCollationRef = (
  names: PostgresNames,
  value: CollationRef,
): Effect.Effect<string, EncodeError> =>
  encodeQualifiedName(names, {
    name: value.collation,
    ...(value.collationSchema === undefined ? {} : { schema: value.collationSchema }),
  });

/** Runs `reading`, a read of `state`, and emits its nodes inside one `kind` node. */
export const wrapped = <A>(
  state: Reader,
  kind: string,
  reading: Effect.Effect<A, ParseError>,
): Effect.Effect<A, ParseError> =>
  Effect.gen(function* () {
    const from = state.nodes.length;
    const start = yield* tokenStart(state);
    const value = yield* reading;
    wrapNodes(state, from, kind, start);
    return value;
  });

/**
 * PostgreSQL's `relation_expr` around the name `target` reads: `name [*]`, `ONLY name` or
 * `ONLY (name)`. `*` is the default and is not kept.
 */
export const decodeRelationExpr = <A>(
  state: Reader,
  target: Effect.Effect<A, ParseError>,
): Effect.Effect<{ readonly only: boolean; readonly value: A }, ParseError> =>
  Effect.gen(function* () {
    const only = (yield* take(state, onlyKeyword)) !== undefined;
    const parenthesized = only && (yield* take(state, openParen)) !== undefined;
    const value = yield* target;
    if (parenthesized) {
      yield* need(state, closeParen);
    } else if (!only) {
      yield* take(state, star);
    }
    return { only, value };
  });

/** Reads a required `codec` and emits its nodes inside one `kind` node (the list is not renamed). */
export const needWrapped = <A>(
  state: Reader,
  codec: Codec<A>,
  kind: string,
): Effect.Effect<A, ParseError> => wrapped(state, kind, need(state, codec));

export const encodeQualifiedName = (
  names: PostgresNames,
  value: QualifiedName,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const name = yield* names.columnId.encode(value.name);
    return value.schema === undefined
      ? name
      : `${yield* names.columnId.encode(value.schema)}.${name}`;
  });

/** `( column [, …] )`, at least one. */
export const columnList = (names: PostgresNames): Codec<readonly string[]> =>
  make<readonly string[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader((yield* openParen.decode(cursor)).next);
        const columns: string[] = [];
        do {
          columns.push(yield* need(state, names.columnId));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
        return finish(state, columns);
      }),
    encode: (columns) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        for (const column of yield* nonEmpty(columns, "column")) {
          parts.push(yield* names.columnId.encode(column));
        }
        return `(${parts.join(", ")})`;
      }),
  });

/**
 * A column list whose last column is marked: `columns` holds every column, and `marked` says the
 * last one is the temporal one (`col WITHOUT OVERLAPS` of a key, `, PERIOD col` of a foreign key).
 */
export interface MarkedColumns {
  readonly columns: readonly string[];
  readonly marked: boolean;
}

const withoutOverlapsWords = phrase("WITHOUT OVERLAPS");
const periodWord = keyword("PERIOD");

/**
 * `( column [, …] [WITHOUT OVERLAPS] )` of `mark` `"WITHOUT OVERLAPS"`, `( column [, …] [, PERIOD
 * column] )` of `"PERIOD"`. PERIOD is an unreserved key word: it marks a column only before another
 * column name, so `period` alone is still a column name.
 */
export const markedColumnList = (
  names: PostgresNames,
  mark: "PERIOD" | "WITHOUT OVERLAPS",
): Codec<MarkedColumns> => {
  const periodLead = make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if (
          (yield* take(state, periodWord)) === undefined ||
          !(yield* peek(state, names.columnId))
        ) {
          return yield* Effect.fail(parseError(cursor, "PERIOD"));
        }
        return finish(state, undefined);
      }),
    encode: () => Effect.succeed("PERIOD"),
  });
  return make<MarkedColumns>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader((yield* openParen.decode(cursor)).next);
        const columns: string[] = [yield* need(state, names.columnId)];
        let marked = false;
        while ((yield* take(state, comma)) !== undefined) {
          if (mark === "PERIOD" && (yield* take(state, periodLead)) !== undefined) {
            columns.push(yield* need(state, names.columnId));
            marked = true;
            break;
          }
          columns.push(yield* need(state, names.columnId));
        }
        if (
          mark === "WITHOUT OVERLAPS" &&
          (yield* take(state, withoutOverlapsWords)) !== undefined
        ) {
          marked = true;
        }
        yield* need(state, closeParen);
        return finish(state, { columns, marked });
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const listed = yield* nonEmpty(value.columns, "column");
        // `WITHOUT OVERLAPS` on one column reads and is refused by replay, as PostgreSQL refuses it.
        if (value.marked && mark === "PERIOD" && listed.length < 2) {
          return yield* encodeError("PERIOD needs a column before it");
        }
        const parts: string[] = [];
        for (const column of listed) {
          parts.push(yield* names.columnId.encode(column));
        }
        const last = parts.length - 1;
        if (value.marked) {
          parts[last] =
            mark === "PERIOD" ? `PERIOD ${parts[last]}` : `${parts[last]} WITHOUT OVERLAPS`;
        }
        return `(${parts.join(", ")})`;
      }),
  });
};

// Constraint attributes.

const deferrable = keyword("DEFERRABLE");
const notDeferrable = phrase("NOT DEFERRABLE");
const initially = keyword("INITIALLY");
const deferred = keyword("DEFERRED");
const immediate = keyword("IMMEDIATE");
const notValidWords = phrase("NOT VALID");
const noInheritWords = phrase("NO INHERIT");
const enforcedWord = keyword("ENFORCED");
const notEnforcedWords = phrase("NOT ENFORCED");

/** The attributes of PostgreSQL's `ConstraintAttributeSpec` that one kind of constraint accepts. */
export interface AttributeWords {
  /** `[NOT] DEFERRABLE` and `INITIALLY …`. */
  readonly deferrable?: true;
  /** `ENFORCED` and `NOT ENFORCED`. */
  readonly enforced?: true;
  readonly noInherit?: true;
  readonly notValid?: true;
}

/** The attributes read after a constraint, each present exactly when written. */
export interface ConstraintAttributes extends Deferrability {
  /** `true` for `ENFORCED`, `false` for `NOT ENFORCED`. */
  readonly enforced?: boolean;
  readonly noInherit?: true;
  readonly notValid?: true;
}

/**
 * The attributes after a constraint of `kind`, in any order: `[NOT] DEFERRABLE`, `INITIALLY
 * DEFERRED | IMMEDIATE`, `NOT VALID`, `NO INHERIT`, `ENFORCED | NOT ENFORCED`. An attribute the
 * kind does not accept is refused, as PostgreSQL refuses it; `INITIALLY DEFERRED NOT DEFERRABLE`
 * and `ENFORCED NOT ENFORCED` are refused as it refuses them.
 */
export const decodeAttributes = (
  state: Reader,
  kind: string,
  allowed: AttributeWords,
): Effect.Effect<ConstraintAttributes, ParseError> =>
  Effect.gen(function* () {
    let isDeferrable: boolean | undefined;
    let mode: "DEFERRED" | "IMMEDIATE" | undefined;
    let enforced: boolean | undefined;
    let noInherit = false;
    let notValid = false;
    while (true) {
      const start = state.cursor;
      const word = (codec: Codec<void>, text: string, accepted: true | undefined) =>
        Effect.gen(function* () {
          if (!(yield* peek(state, codec))) {
            return false;
          }
          if (accepted !== true) {
            return yield* rejectAt(start, `a ${kind} constraint without ${text}`);
          }
          yield* take(state, codec);
          return true;
        });
      const found =
        (yield* take(state, deferrable)) !== undefined
          ? true
          : (yield* take(state, notDeferrable)) !== undefined
            ? false
            : undefined;
      if (found !== undefined || (yield* peek(state, initially))) {
        if (allowed.deferrable !== true) {
          return yield* rejectAt(start, `a ${kind} constraint without DEFERRABLE`);
        }
      }
      if (found !== undefined) {
        // PostgreSQL accepts the same clause twice and refuses two that conflict.
        if (isDeferrable !== undefined && isDeferrable !== found) {
          return yield* rejectAt(start, "a single DEFERRABLE or NOT DEFERRABLE clause");
        }
        isDeferrable = found;
        continue;
      }
      if ((yield* take(state, initially)) !== undefined) {
        const written =
          (yield* take(state, deferred)) !== undefined
            ? ("DEFERRED" as const)
            : (yield* need(state, immediate), "IMMEDIATE" as const);
        if (mode !== undefined && mode !== written) {
          return yield* rejectAt(start, "a single INITIALLY clause");
        }
        mode = written;
        continue;
      }
      if (yield* word(notValidWords, "NOT VALID", allowed.notValid)) {
        notValid = true;
        continue;
      }
      if (yield* word(noInheritWords, "NO INHERIT", allowed.noInherit)) {
        noInherit = true;
        continue;
      }
      const written = (yield* peek(state, notEnforcedWords))
        ? false
        : (yield* peek(state, enforcedWord))
          ? true
          : undefined;
      if (written !== undefined) {
        yield* word(
          written ? enforcedWord : notEnforcedWords,
          written ? "ENFORCED" : "NOT ENFORCED",
          allowed.enforced,
        );
        if (enforced !== undefined && enforced !== written) {
          return yield* rejectAt(start, "a single ENFORCED or NOT ENFORCED clause");
        }
        enforced = written;
        continue;
      }
      break;
    }
    if (mode === "DEFERRED" && isDeferrable === false) {
      return yield* rejectAt(state.cursor, "DEFERRABLE (INITIALLY DEFERRED requires it)");
    }
    return {
      ...(isDeferrable === undefined ? {} : { deferrable: isDeferrable }),
      ...(mode === undefined ? {} : { initially: mode }),
      ...(enforced === undefined ? {} : { enforced }),
      ...(noInherit ? { noInherit: true as const } : {}),
      ...(notValid ? { notValid: true as const } : {}),
    };
  });

/** `[NOT] DEFERRABLE` and `INITIALLY DEFERRED | IMMEDIATE`, in either order, each at most once. */
export const decodeDeferrability = (
  state: Reader,
  kind = "constraint",
): Effect.Effect<Deferrability, ParseError> => decodeAttributes(state, kind, { deferrable: true });

export const encodeDeferrability = (value: Deferrability): string =>
  [
    value.deferrable === undefined ? "" : value.deferrable ? " DEFERRABLE" : " NOT DEFERRABLE",
    value.initially === undefined ? "" : ` INITIALLY ${value.initially}`,
  ].join("");

/** ` ENFORCED` or ` NOT ENFORCED` when written. */
export const encodeEnforcement = (value: { readonly enforced?: boolean }): string =>
  value.enforced === undefined ? "" : value.enforced ? " ENFORCED" : " NOT ENFORCED";

/** The deferrability, `NOT VALID` and enforcement of a constraint, as written after it. */
export const encodeAttributes = (value: ConstraintAttributes): string =>
  `${encodeDeferrability(value)}${value.notValid === true ? " NOT VALID" : ""}${encodeEnforcement(value)}`;

/** The deferrability fields of a constraint, for spreading into its AST node. */
export const deferrabilityOf = (value: Deferrability): Deferrability => ({
  ...(value.deferrable === undefined ? {} : { deferrable: value.deferrable }),
  ...(value.initially === undefined ? {} : { initially: value.initially }),
});

// REFERENCES.

const match = keyword("MATCH");
const full = keyword("FULL");
const simple = keyword("SIMPLE");
const partial = keyword("PARTIAL");
const onDelete = phrase("ON DELETE");
const onUpdate = phrase("ON UPDATE");
const actions: readonly (readonly [Codec<void>, ReferentialAction])[] = [
  [phrase("NO ACTION"), "NO ACTION"],
  [keyword("RESTRICT"), "RESTRICT"],
  [keyword("CASCADE"), "CASCADE"],
  [phrase("SET NULL"), "SET NULL"],
  [phrase("SET DEFAULT"), "SET DEFAULT"],
];

/**
 * One referential action. `SET NULL` and `SET DEFAULT` of `ON DELETE` may list the referencing
 * columns they apply to; PostgreSQL refuses a list on `ON UPDATE`.
 */
const decodeAction = (
  names: PostgresNames,
  state: Reader,
  event: "DELETE" | "UPDATE",
): Effect.Effect<
  { readonly action: ReferentialAction; readonly columns?: readonly string[] },
  ParseError
> =>
  Effect.gen(function* () {
    for (const [codec, action] of actions) {
      if ((yield* take(state, codec)) !== undefined) {
        if (
          (action === "SET NULL" || action === "SET DEFAULT") &&
          (yield* peek(state, openParen))
        ) {
          if (event === "UPDATE") {
            return yield* rejectAt(
              state.cursor,
              `${action} without a column list (a column list is only supported for ON DELETE actions)`,
            );
          }
          return { action, columns: yield* needWrapped(state, columnList(names), "ActionColumns") };
        }
        return { action };
      }
    }
    return yield* rejectAt(state.cursor, "NO ACTION, RESTRICT, CASCADE, SET NULL or SET DEFAULT");
  });

/**
 * Reads `REFERENCES [schema.]table`, then `columns` (the referenced columns, read by the caller's
 * codec), then `[MATCH FULL | SIMPLE]` and the actions in either order, each at most once.
 * Emits a `ReferencesClause` node from the target to the end of the clause, whose children are
 * the `QualifiedName` node, a `ReferencedColumns` node around the referenced columns when
 * present, and the remaining clause nodes.
 */
export const decodeReferences = <Columns>(
  names: PostgresNames,
  state: Reader,
  columns: Codec<Columns>,
): Effect.Effect<ReferenceClause & { readonly columns?: Columns }, ParseError> =>
  Effect.gen(function* () {
    const from = state.nodes.length;
    const start = yield* tokenStart(state);
    const value = yield* decodeReferenceParts(names, state, columns);
    wrapNodes(state, from, "ReferencesClause", start);
    return value;
  });

const decodeReferenceParts = <Columns>(
  names: PostgresNames,
  state: Reader,
  columns: Codec<Columns>,
): Effect.Effect<ReferenceClause & { readonly columns?: Columns }, ParseError> =>
  Effect.gen(function* () {
    const target = yield* decodeQualifiedName(names, state);
    const columnsFrom = state.nodes.length;
    const columnsStart = yield* tokenStart(state);
    const referenced = yield* take(state, columns);
    if (referenced !== undefined) {
      wrapNodes(state, columnsFrom, "ReferencedColumns", columnsStart);
    }
    let matchType: "FULL" | "SIMPLE" | undefined;
    if ((yield* take(state, match)) !== undefined) {
      if (yield* peek(state, partial)) {
        return yield* rejectAt(state.cursor, unsupported("MATCH PARTIAL"));
      }
      matchType = (yield* take(state, full)) !== undefined ? "FULL" : undefined;
      if (matchType === undefined) {
        yield* need(state, simple);
        matchType = "SIMPLE";
      }
    }
    let deleteAction: ReferentialAction | undefined;
    let deleteColumns: readonly string[] | undefined;
    let updateAction: ReferentialAction | undefined;
    while (true) {
      const start = state.cursor;
      if ((yield* take(state, onDelete)) !== undefined) {
        if (deleteAction !== undefined) {
          return yield* rejectAt(start, "a single ON DELETE clause");
        }
        const read = yield* decodeAction(names, state, "DELETE");
        deleteAction = read.action;
        deleteColumns = read.columns;
      } else if ((yield* take(state, onUpdate)) !== undefined) {
        if (updateAction !== undefined) {
          return yield* rejectAt(start, "a single ON UPDATE clause");
        }
        updateAction = (yield* decodeAction(names, state, "UPDATE")).action;
      } else {
        break;
      }
    }
    return {
      ...(referenced === undefined ? {} : { columns: referenced.value }),
      ...(matchType === undefined ? {} : { match: matchType }),
      ...(deleteAction === undefined ? {} : { onDelete: deleteAction }),
      ...(deleteColumns === undefined ? {} : { onDeleteColumns: deleteColumns }),
      ...(updateAction === undefined ? {} : { onUpdate: updateAction }),
      ...(target.schema === undefined ? {} : { schema: target.schema }),
      table: target.name,
    };
  });

/** Writes `REFERENCES …` after the referenced-column text `columns` ("" when absent). */
export const encodeReferences = (
  names: PostgresNames,
  value: ReferenceClause,
  columns: string,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const target = yield* encodeQualifiedName(
      names,
      value.schema === undefined
        ? { name: value.table }
        : { name: value.table, schema: value.schema },
    );
    const deleteColumns =
      value.onDeleteColumns === undefined
        ? ""
        : ` ${yield* columnList(names).encode(value.onDeleteColumns)}`;
    return [
      `REFERENCES ${target}`,
      columns === "" ? "" : ` ${columns}`,
      value.match === undefined ? "" : ` MATCH ${value.match}`,
      value.onDelete === undefined ? "" : ` ON DELETE ${value.onDelete}${deleteColumns}`,
      value.onUpdate === undefined ? "" : ` ON UPDATE ${value.onUpdate}`,
    ].join("");
  });

// Identity sequence options.

const minus = operator("-");
const plus = operator("+");

/** A signed integer constant, kept as its text without a leading `+`. */
export const signedInteger: Codec<string> = make<string>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const state = reader(cursor);
      const negative = (yield* take(state, minus)) !== undefined;
      const signed = negative || (yield* take(state, plus)) !== undefined;
      const start = state.cursor;
      const digits = yield* take(state, numberValue);
      if (digits === undefined) {
        return yield* signed
          ? rejectAt(start, "an integer")
          : Effect.fail(parseError(start, "an integer"));
      }
      const text = digits.value;
      if (!/^[0-9]+$/.test(text)) {
        return yield* rejectAt(start, "an integer");
      }
      return finish(state, negative ? `-${text}` : text);
    }),
  encode: (value) =>
    typeof value === "string" && /^-?[0-9]+$/.test(value)
      ? Effect.succeed(value)
      : encodeError(`${String(value)} is not an integer`),
});

const int32Max = 2147483647n;

/** The target of `SET STATISTICS`: a signed integer of 32 bits, kept as its canonical decimal text. */
export const statisticsTarget: Codec<string> = make<string>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const state = reader(cursor);
      const start = state.cursor;
      const value = BigInt(yield* need(state, signedInteger));
      if (value > int32Max || value < -int32Max) {
        return yield* rejectAt(start, "an integer of 32 bits");
      }
      return finish(state, String(value));
    }),
  encode: (value) =>
    typeof value === "string" && /^-?[0-9]+$/.test(value)
      ? Effect.succeed(value)
      : encodeError(`${String(value)} is not an integer`),
});

const defaultWord = keyword("DEFAULT");

/** The storage modes `STORAGE` names, as PostgreSQL's `GetAttributeStorage` reads them. */
const storageModes = ["plain", "external", "extended", "main"] as const;

/**
 * The name after `STORAGE` or `COMPRESSION`: the `DEFAULT` keyword, kept as `default`, or an
 * identifier. PostgreSQL checks the name when it runs the statement.
 */
export const decodeColumnSetting = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<string, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, defaultWord)) !== undefined) {
      return "default";
    }
    return yield* need(state, names.columnId);
  });

/** `value` as written after `STORAGE` (`compression` false) or `COMPRESSION`. */
export const encodeColumnSetting = (
  names: PostgresNames,
  value: string,
  compression: boolean,
): Effect.Effect<string, EncodeError> =>
  value === "default"
    ? Effect.succeed("DEFAULT")
    : !compression && (storageModes as readonly string[]).includes(value)
      ? Effect.succeed(value.toUpperCase())
      : names.columnId.encode(value);

export type OptionGroup = "cache" | "cycle" | "increment" | "max" | "min" | "start";

/** The group of an option: each group may appear once in a list. */
export const sequenceOptionGroup = (option: SequenceOption): OptionGroup => {
  switch (option._tag) {
    case "Cache":
      return "cache";
    case "Cycle":
      return "cycle";
    case "Increment":
      return "increment";
    case "MaxValue":
    case "NoMaxValue":
      return "max";
    case "MinValue":
    case "NoMinValue":
      return "min";
    case "Start":
      return "start";
  }
};

const start = keyword("START");
const withWord = keyword("WITH");
const increment = keyword("INCREMENT");
const by = keyword("BY");
const minValue = keyword("MINVALUE");
const maxValue = keyword("MAXVALUE");
const cache = keyword("CACHE");
const cycle = keyword("CYCLE");
const noWord = keyword("NO");

/** Identity options outside the subset. */
const rejectedSequenceOptions: readonly (readonly [Codec<void>, string])[] = [
  [keyword("AS"), "AS type"],
  [phrase("OWNED BY"), "OWNED BY"],
];

const loggedWord = keyword("LOGGED");
const unloggedWord = keyword("UNLOGGED");
const sequenceNameWords = phrase("SEQUENCE NAME");

/**
 * Reads `SEQUENCE NAME [schema.]name`, `LOGGED`, `UNLOGGED` or an identity sequence option, or
 * `undefined` when none starts here.
 */
export const decodeIdentityOption = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<IdentityOption | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, loggedWord)) !== undefined) {
      return { _tag: "Persistence", unlogged: false };
    }
    if ((yield* take(state, unloggedWord)) !== undefined) {
      return { _tag: "Persistence", unlogged: true };
    }
    if ((yield* take(state, sequenceNameWords)) !== undefined) {
      const { name, schema } = yield* decodeQualifiedName(names, state);
      return { _tag: "SequenceName", name, ...(schema === undefined ? {} : { schema }) };
    }
    return yield* decodeSequenceOption(state, rejectedSequenceOptions);
  });

/** Reads one option, or `undefined` when none starts here. `rejected` are the forms refused first. */
export const decodeSequenceOption = (
  state: Reader,
  rejected: readonly (readonly [Codec<void>, string])[] = rejectedSequenceOptions,
): Effect.Effect<SequenceOption | undefined, ParseError> =>
  Effect.gen(function* () {
    yield* rejectForms(state, rejected);
    if ((yield* take(state, start)) !== undefined) {
      yield* take(state, withWord);
      return { _tag: "Start", value: yield* need(state, signedInteger) };
    }
    if ((yield* take(state, increment)) !== undefined) {
      yield* take(state, by);
      return { _tag: "Increment", value: yield* need(state, signedInteger) };
    }
    if ((yield* take(state, minValue)) !== undefined) {
      return { _tag: "MinValue", value: yield* need(state, signedInteger) };
    }
    if ((yield* take(state, maxValue)) !== undefined) {
      return { _tag: "MaxValue", value: yield* need(state, signedInteger) };
    }
    if ((yield* take(state, cache)) !== undefined) {
      return { _tag: "Cache", value: yield* need(state, signedInteger) };
    }
    if ((yield* take(state, cycle)) !== undefined) {
      return { _tag: "Cycle", cycle: true };
    }
    if ((yield* take(state, noWord)) !== undefined) {
      if ((yield* take(state, minValue)) !== undefined) {
        return { _tag: "NoMinValue" };
      }
      if ((yield* take(state, maxValue)) !== undefined) {
        return { _tag: "NoMaxValue" };
      }
      yield* need(state, cycle);
      return { _tag: "Cycle", cycle: false };
    }
    return undefined;
  });

/** The text of one option. */
export const encodeSequenceOption = (option: SequenceOption): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (option._tag) {
      case "Start":
        return `START WITH ${yield* signedInteger.encode(option.value)}`;
      case "Increment":
        return `INCREMENT BY ${yield* signedInteger.encode(option.value)}`;
      case "MinValue":
        return `MINVALUE ${yield* signedInteger.encode(option.value)}`;
      case "NoMinValue":
        return "NO MINVALUE";
      case "MaxValue":
        return `MAXVALUE ${yield* signedInteger.encode(option.value)}`;
      case "NoMaxValue":
        return "NO MAXVALUE";
      case "Cache":
        return `CACHE ${yield* signedInteger.encode(option.value)}`;
      case "Cycle":
        return option.cycle ? "CYCLE" : "NO CYCLE";
      default:
        return yield* encodeError(
          `Unknown sequence option ${String((option as { _tag?: unknown })._tag)}`,
        );
    }
  });

/** The text of one identity option. */
export const encodeIdentityOption = (
  names: PostgresNames,
  option: IdentityOption,
): Effect.Effect<string, EncodeError> =>
  option._tag === "SequenceName"
    ? Effect.map(
        encodeQualifiedName(names, {
          name: option.name,
          ...(option.schema === undefined ? {} : { schema: option.schema }),
        }),
        (name) => `SEQUENCE NAME ${name}`,
      )
    : option._tag === "Persistence"
      ? Effect.succeed(option.unlogged ? "UNLOGGED" : "LOGGED")
      : encodeSequenceOption(option);

/** The group of an identity option: `SEQUENCE NAME` and `LOGGED | UNLOGGED` are one group each. */
export const identityOptionGroup = (
  option: IdentityOption,
): OptionGroup | "name" | "persistence" =>
  option._tag === "SequenceName"
    ? "name"
    : option._tag === "Persistence"
      ? "persistence"
      : sequenceOptionGroup(option);

/** `( option … )`: at least one option, each kind at most once, without commas. */
export const identityOptions = (names: PostgresNames): Codec<readonly IdentityOption[]> =>
  make<readonly IdentityOption[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader((yield* openParen.decode(cursor)).next);
        const options: IdentityOption[] = [];
        const groups = new Set<ReturnType<typeof identityOptionGroup>>();
        while (true) {
          const at = state.cursor;
          const option = yield* decodeIdentityOption(names, state);
          if (option === undefined) {
            break;
          }
          const group = identityOptionGroup(option);
          if (groups.has(group)) {
            return yield* rejectAt(at, "sequence options without conflicting or redundant options");
          }
          groups.add(group);
          options.push(option);
        }
        if (options.length === 0) {
          return yield* rejectAt(state.cursor, "a sequence option");
        }
        yield* need(state, closeParen);
        return finish(state, options);
      }),
    encode: (options) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        for (const option of yield* nonEmpty(options, "sequence option")) {
          parts.push(yield* encodeIdentityOption(names, option));
        }
        return `(${parts.join(" ")})`;
      }),
  });
