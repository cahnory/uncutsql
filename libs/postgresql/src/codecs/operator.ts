// `CREATE OPERATOR`, `ALTER OPERATOR` and `DROP OPERATOR` (ADR 0073 Decisions 3.1 and 3.2), as
// PostgreSQL 18's `DefineStmt`, `AlterOperatorStmt` and the object forms of `ALTER` and `DROP` read
// them. `PROCEDURE` is the synonym of `FUNCTION` and the obsolete `SORT1`, `SORT2`, `LTCMP` and
// `GTCMP` read as `MERGES`, as `DefineOperator` treats them: the AST keeps the canonical word. An
// attribute that PostgreSQL warns about and ignores is a parse error here (no generic option list).
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  dot,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  tagged,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { anyOperator, keyword, operator } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** An operator as written: `name` or `schema.name` (`OPERATOR(schema.name)` where a value is). */
export interface OperatorName {
  readonly name: string;
  readonly schema?: string;
}

/** An operand type. The `type` key is where the replay resolves type names. */
export interface OperandType {
  readonly type: TypeName;
}

/** `name ( left | NONE, right )`: an operator with its operand types; a prefix operator has no left. */
export interface OperatorSignature extends OperatorName {
  readonly left?: OperandType;
  readonly right: OperandType;
}

/**
 * `CREATE OPERATOR [schema.]name ( attribute [, …] )`. `function` is absent when no `FUNCTION` or
 * `PROCEDURE` is written (the replay refuses it, as PostgreSQL does); the types likewise.
 */
export interface CreateOperator extends OperatorName {
  readonly _tag: "CreateOperator";
  readonly commutator?: OperatorName;
  readonly function?: QualifiedName;
  readonly hashes?: true;
  readonly join?: QualifiedName;
  readonly left?: OperandType;
  readonly merges?: true;
  readonly negator?: OperatorName;
  readonly restrict?: QualifiedName;
  readonly right?: OperandType;
}

/** `ALTER OPERATOR signature OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterOperatorOwner extends OperatorSignature {
  readonly _tag: "AlterOperatorOwner";
  readonly role: string;
}

/** `ALTER OPERATOR signature SET SCHEMA schema`. */
export interface AlterOperatorSetSchema extends OperatorSignature {
  readonly _tag: "AlterOperatorSetSchema";
  readonly target: string;
}

/** `ALTER OPERATOR signature SET ( … )`; `null` is `NONE`. At least one attribute is written. */
export interface AlterOperatorSet extends OperatorSignature {
  readonly _tag: "AlterOperatorSet";
  readonly commutator?: OperatorName;
  readonly hashes?: true;
  readonly join?: QualifiedName | null;
  readonly merges?: true;
  readonly negator?: OperatorName;
  readonly restrict?: QualifiedName | null;
}

export type AlterOperator = AlterOperatorOwner | AlterOperatorSet | AlterOperatorSetSchema;

/** `DROP OPERATOR [IF EXISTS] signature [, …] [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropOperator {
  readonly _tag: "DropOperator";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly operators: readonly OperatorSignature[];
}

/** What the rules need of the grammar. */
export interface OperatorRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const words = {
  alter: keyword("ALTER"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  equals: operator("="),
  ifExists: phrase("IF EXISTS"),
  none: keyword("NONE"),
  operator: keyword("OPERATOR"),
  ownerTo: phrase("OWNER TO"),
  set: keyword("SET"),
  setSchema: phrase("SET SCHEMA"),
};

const target = ({ name, schema }: QualifiedName): QualifiedName =>
  schema === undefined ? { name } : { name, schema };

/** `any_operator`: an operator, optionally after `schema.`. */
export const decodeOperatorName = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<OperatorName, ParseError> =>
  Effect.gen(function* () {
    const bare = yield* take(state, anyOperator);
    if (bare !== undefined) {
      return { name: bare.value };
    }
    const schema = yield* need(state, names.columnId);
    yield* need(state, dot);
    return { name: yield* need(state, anyOperator), schema };
  });

const encodeOperatorName = (names: PostgresNames, value: OperatorName) =>
  Effect.gen(function* () {
    const text = yield* anyOperator.encode(value.name);
    return value.schema === undefined
      ? text
      : `${yield* names.columnId.encode(value.schema)}.${text}`;
  });

/** The value of `COMMUTATOR` and `NEGATOR`: an operator, or `OPERATOR(schema.op)`. */
const decodeOperatorValue = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<OperatorName, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.operator)) === undefined) {
      return yield* need(state, anyOperator).pipe(Effect.map((name) => ({ name })));
    }
    yield* need(state, openParen);
    const found = yield* decodeOperatorName(names, state);
    yield* need(state, closeParen);
    return found;
  });

const encodeOperatorValue = (names: PostgresNames, value: OperatorName) =>
  Effect.gen(function* () {
    return value.schema === undefined
      ? yield* anyOperator.encode(value.name)
      : `OPERATOR(${yield* encodeOperatorName(names, value)})`;
  });

/** `( left | NONE , right )`: `(type, NONE)` and a single type are not accepted. */
const decodeOperands = (
  { typeName }: OperatorRules,
  state: Reader,
): Effect.Effect<{ readonly left?: OperandType; readonly right: OperandType }, ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const none = (yield* take(state, words.none)) !== undefined;
    const left = none ? undefined : { type: yield* need(state, typeName) };
    if ((yield* take(state, comma)) === undefined) {
      return yield* rejectAt(
        state.cursor,
        "supported syntax (missing argument: use NONE to denote the missing argument of a unary operator)",
      );
    }
    if (yield* peek(state, words.none)) {
      return yield* rejectAt(
        state.cursor,
        "supported syntax (postfix operators are not supported)",
      );
    }
    const right = { type: yield* need(state, typeName) };
    yield* need(state, closeParen);
    return left === undefined ? { right } : { left, right };
  });

const decodeSignature = (
  rules: OperatorRules,
  state: Reader,
): Effect.Effect<OperatorSignature, ParseError> =>
  Effect.gen(function* () {
    const name = yield* decodeOperatorName(rules.names, state);
    return { ...name, ...(yield* decodeOperands(rules, state)) };
  });

const encodeSignature = (rules: OperatorRules, value: OperatorSignature) =>
  Effect.gen(function* () {
    const left = value.left === undefined ? "NONE" : yield* rules.typeName.encode(value.left.type);
    return `${yield* encodeOperatorName(rules.names, value)}(${left}, ${yield* rules.typeName.encode(value.right.type)})`;
  });

const sameFlag = (name: string, value: true | undefined) =>
  value !== undefined && value !== true ? encodeError(`${name} is true when present`) : Effect.void;

/** The attributes of `CREATE OPERATOR` and `ALTER OPERATOR … SET`, read into one record. */
const attributeLoop = (
  rules: OperatorRules,
  state: Reader,
  alter: boolean,
): Effect.Effect<Record<string, unknown>, ParseError> =>
  Effect.gen(function* () {
    const { names, typeName } = rules;
    const found: Record<string, unknown> = {};
    yield* need(state, openParen);
    for (;;) {
      const at = state.cursor;
      const label = yield* need(state, names.columnLabel);
      if (label === "hashes" || label === "merges") {
        found[label] = true;
      } else if (alter ? !alterLabels.has(label) : !createLabels.has(label)) {
        return yield* rejectAt(
          at,
          alter
            ? "an attribute that ALTER OPERATOR can change: RESTRICT, JOIN, COMMUTATOR, NEGATOR, HASHES or MERGES"
            : "an operator attribute: FUNCTION, PROCEDURE, LEFTARG, RIGHTARG, COMMUTATOR, NEGATOR, RESTRICT, JOIN, HASHES or MERGES",
        );
      } else {
        yield* need(state, words.equals);
        if (label === "sort1" || label === "sort2" || label === "ltcmp" || label === "gtcmp") {
          yield* decodeOperatorValue(names, state);
          found["merges"] = true;
        } else if (label === "leftarg" || label === "rightarg") {
          found[label === "leftarg" ? "left" : "right"] = { type: yield* need(state, typeName) };
        } else if (label === "commutator" || label === "negator") {
          found[label] = yield* decodeOperatorValue(names, state);
        } else if (alter && (yield* take(state, words.none)) !== undefined) {
          found[label] = null;
        } else {
          const fn = target(yield* decodeQualifiedName(names, state));
          found[label === "procedure" ? "function" : label] = fn;
        }
      }
      if ((yield* take(state, comma)) === undefined) {
        break;
      }
    }
    yield* need(state, closeParen);
    return found;
  });

const createLabels: ReadonlySet<string> = new Set([
  "function",
  "procedure",
  "leftarg",
  "rightarg",
  "commutator",
  "negator",
  "restrict",
  "join",
  "sort1",
  "sort2",
  "ltcmp",
  "gtcmp",
]);
const alterLabels: ReadonlySet<string> = new Set(["restrict", "join", "commutator", "negator"]);

/** Builds `CREATE OPERATOR`. */
export const createOperatorRule = (rules: OperatorRules): Codec<CreateOperator> =>
  tagged(
    make<CreateOperator>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.operator)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE OPERATOR"));
          }
          const name = yield* decodeOperatorName(rules.names, state);
          const found = yield* attributeLoop(rules, state, false);
          return finish(state, {
            _tag: "CreateOperator" as const,
            ...(found["commutator"] === undefined
              ? {}
              : { commutator: found["commutator"] as OperatorName }),
            ...(found["function"] === undefined
              ? {}
              : { function: found["function"] as QualifiedName }),
            ...(found["hashes"] === undefined ? {} : { hashes: true as const }),
            ...(found["join"] === undefined ? {} : { join: found["join"] as QualifiedName }),
            ...(found["left"] === undefined ? {} : { left: found["left"] as OperandType }),
            ...(found["merges"] === undefined ? {} : { merges: true as const }),
            ...name,
            ...(found["negator"] === undefined
              ? {}
              : { negator: found["negator"] as OperatorName }),
            ...(found["restrict"] === undefined
              ? {}
              : { restrict: found["restrict"] as QualifiedName }),
            ...(found["right"] === undefined ? {} : { right: found["right"] as OperandType }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          yield* sameFlag("hashes", value.hashes);
          yield* sameFlag("merges", value.merges);
          const parts: string[] = [];
          if (value.function !== undefined) {
            parts.push(`FUNCTION = ${yield* encodeQualifiedName(rules.names, value.function)}`);
          }
          if (value.left !== undefined) {
            parts.push(`LEFTARG = ${yield* rules.typeName.encode(value.left.type)}`);
          }
          if (value.right !== undefined) {
            parts.push(`RIGHTARG = ${yield* rules.typeName.encode(value.right.type)}`);
          }
          if (value.commutator !== undefined) {
            parts.push(`COMMUTATOR = ${yield* encodeOperatorValue(rules.names, value.commutator)}`);
          }
          if (value.negator !== undefined) {
            parts.push(`NEGATOR = ${yield* encodeOperatorValue(rules.names, value.negator)}`);
          }
          if (value.restrict !== undefined) {
            parts.push(`RESTRICT = ${yield* encodeQualifiedName(rules.names, value.restrict)}`);
          }
          if (value.join !== undefined) {
            parts.push(`JOIN = ${yield* encodeQualifiedName(rules.names, value.join)}`);
          }
          if (value.hashes === true) {
            parts.push("HASHES");
          }
          if (value.merges === true) {
            parts.push("MERGES");
          }
          if (parts.length === 0) {
            return yield* encodeError("CREATE OPERATOR needs an attribute");
          }
          return `CREATE OPERATOR ${yield* encodeOperatorName(rules.names, value)} (${parts.join(", ")})`;
        }),
    }),
  );

/** Builds `ALTER OPERATOR`. */
export const alterOperatorRule = (rules: OperatorRules): Codec<AlterOperator> =>
  tagged(
    make<AlterOperator>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.operator)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER OPERATOR"));
          }
          const signature = yield* decodeSignature(rules, state);
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(rules.names, state);
            return finish(state, { _tag: "AlterOperatorOwner" as const, ...signature, role });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            const to = yield* need(state, rules.names.columnId);
            return finish(state, {
              _tag: "AlterOperatorSetSchema" as const,
              ...signature,
              target: to,
            });
          }
          if ((yield* take(state, words.set)) !== undefined) {
            const found = yield* attributeLoop(rules, state, true);
            return finish(state, {
              _tag: "AlterOperatorSet" as const,
              ...signature,
              ...(found["commutator"] === undefined
                ? {}
                : { commutator: found["commutator"] as OperatorName }),
              ...(found["hashes"] === undefined ? {} : { hashes: true as const }),
              ...(found["join"] === undefined
                ? {}
                : { join: found["join"] as QualifiedName | null }),
              ...(found["merges"] === undefined ? {} : { merges: true as const }),
              ...(found["negator"] === undefined
                ? {}
                : { negator: found["negator"] as OperatorName }),
              ...(found["restrict"] === undefined
                ? {}
                : { restrict: found["restrict"] as QualifiedName | null }),
            });
          }
          return yield* rejectAt(state.cursor, "OWNER TO, SET SCHEMA or SET (");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER OPERATOR ${yield* encodeSignature(rules, value)}`;
          switch (value._tag) {
            case "AlterOperatorOwner":
              return `${head} OWNER TO ${yield* encodeRole(rules.names, value.role)}`;
            case "AlterOperatorSetSchema":
              return `${head} SET SCHEMA ${yield* rules.names.columnId.encode(value.target)}`;
            case "AlterOperatorSet": {
              yield* sameFlag("hashes", value.hashes);
              yield* sameFlag("merges", value.merges);
              const estimator = (name: string, found: QualifiedName | null | undefined) =>
                found === undefined
                  ? Effect.succeed([])
                  : found === null
                    ? Effect.succeed([`${name} = NONE`])
                    : Effect.map(encodeQualifiedName(rules.names, found), (text) => [
                        `${name} = ${text}`,
                      ]);
              const parts = [
                ...(yield* estimator("RESTRICT", value.restrict)),
                ...(yield* estimator("JOIN", value.join)),
                ...(value.commutator === undefined
                  ? []
                  : [`COMMUTATOR = ${yield* encodeOperatorValue(rules.names, value.commutator)}`]),
                ...(value.negator === undefined
                  ? []
                  : [`NEGATOR = ${yield* encodeOperatorValue(rules.names, value.negator)}`]),
                ...(value.hashes === true ? ["HASHES"] : []),
                ...(value.merges === true ? ["MERGES"] : []),
              ];
              if (parts.length === 0) {
                return yield* encodeError("ALTER OPERATOR … SET needs an attribute");
              }
              return `${head} SET (${parts.join(", ")})`;
            }
          }
        }),
    }),
  );

/** Builds `DROP OPERATOR`. */
export const dropOperatorRule = (rules: OperatorRules): Codec<DropOperator> =>
  tagged(
    make<DropOperator>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.operator)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP OPERATOR"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const operators: OperatorSignature[] = [yield* decodeSignature(rules, state)];
          while ((yield* take(state, comma)) !== undefined) {
            operators.push(yield* decodeSignature(rules, state));
          }
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropOperator" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            operators,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            (value.ifExists !== undefined && value.ifExists !== true) ||
            (value.cascade !== undefined && value.cascade !== true) ||
            value.operators.length === 0
          ) {
            return yield* encodeError("A drop of operators names one and its flags are true");
          }
          const written: string[] = [];
          for (const item of value.operators) {
            written.push(yield* encodeSignature(rules, item));
          }
          return `DROP OPERATOR ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
