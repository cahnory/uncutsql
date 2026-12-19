// `ALTER FUNCTION`, `ALTER PROCEDURE` and `ALTER ROUTINE` (ADR 0061 Decisions 7.1, 7.3 and 7.7):
// one rule for the three, reading PostgreSQL's `AlterFunctionStmt`, `RenameStmt`,
// `AlterObjectSchemaStmt`, `AlterOwnerStmt` and `AlterObjectDependsStmt` of a routine.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import { aggregateSignatureCodec } from "./create-aggregate.ts";
import type { AggregateSignature } from "./create-aggregate.ts";
import {
  commonOptionCodecs,
  decodeArgumentMode,
  encodeArgumentHead,
  functionType,
  groupLabel,
  readArgument,
} from "./create-function.ts";
import type {
  CommonFunctionOption,
  FunctionArgumentMode,
  FunctionType,
  SetDefaultOption,
} from "./create-function.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  openParen,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** The word after `ALTER` or `DROP`, as written. */
export type RoutineWord = "AGGREGATE" | "FUNCTION" | "PROCEDURE" | "ROUTINE";

/** `[argmode] [argname] argtype` of a routine's argument list. */
export interface RoutineArgument {
  readonly mode?: FunctionArgumentMode;
  readonly name?: string;
  readonly type: FunctionType;
}

/** `RESET name`: removes the setting, as `SET name TO DEFAULT` does. */
export interface ResetOption {
  readonly _tag: "Reset";
  readonly name: string;
}

/** `RESET ALL`. */
export interface ResetAllOption {
  readonly _tag: "ResetAll";
}

/** An action of `ALTER FUNCTION | PROCEDURE | ROUTINE`, in written order. */
export type AlterFunctionOption =
  | CommonFunctionOption
  | ResetAllOption
  | ResetOption
  | SetDefaultOption;

/**
 * The routine a statement names: `arguments` is absent when no list is written (the name must then
 * be unique), and present, possibly empty, when it is. An aggregate has a `signature` instead, which
 * is always written.
 */
interface RoutineTarget {
  readonly arguments?: readonly RoutineArgument[];
  readonly name: string;
  readonly routine: RoutineWord;
  readonly schema?: string;
  readonly signature?: AggregateSignature;
}

/** `ALTER {FUNCTION | PROCEDURE | ROUTINE} name [(args)] option [...] [RESTRICT]`. */
export interface AlterFunction extends RoutineTarget {
  readonly _tag: "AlterFunction";
  /** At least one, in written order. */
  readonly options: readonly AlterFunctionOption[];
  /** `RESTRICT`, written; it changes nothing. */
  readonly restrict?: true;
}

/** `ALTER … name [(args)] RENAME TO target`. */
export interface AlterFunctionRename extends RoutineTarget {
  readonly _tag: "AlterFunctionRename";
  readonly target: string;
}

/** `ALTER … name [(args)] OWNER TO role`: a role is a folded name or a word for the running role. */
export interface AlterFunctionOwner extends RoutineTarget {
  readonly _tag: "AlterFunctionOwner";
  readonly role: string;
}

/** `ALTER … name [(args)] SET SCHEMA schema`. */
export interface AlterFunctionSetSchema extends RoutineTarget {
  readonly _tag: "AlterFunctionSetSchema";
  readonly target: string;
}

/** `ALTER … name [(args)] [NO] DEPENDS ON EXTENSION extension`: `depends` is false for `NO`. */
export interface AlterFunctionDependsOn extends RoutineTarget {
  readonly _tag: "AlterFunctionDependsOn";
  readonly depends: boolean;
  readonly extension: string;
}

export type AlterFunctionStatement =
  | AlterFunction
  | AlterFunctionDependsOn
  | AlterFunctionOwner
  | AlterFunctionRename
  | AlterFunctionSetSchema;

const words = {
  aggregate: keyword("AGGREGATE"),
  alter: keyword("ALTER"),
  dependsOn: phrase("DEPENDS ON EXTENSION"),
  function: keyword("FUNCTION"),
  noDependsOn: phrase("NO DEPENDS ON EXTENSION"),
  ownerTo: phrase("OWNER TO"),
  procedure: keyword("PROCEDURE"),
  renameTo: phrase("RENAME TO"),
  reset: keyword("RESET"),
  resetAll: phrase("RESET ALL"),
  restrict: keyword("RESTRICT"),
  routine: keyword("ROUTINE"),
  setSchema: phrase("SET SCHEMA"),
};

/** The options that PostgreSQL refuses in a procedure; replay refuses them (42P13). */
export const functionOnlyActions: ReadonlySet<string> = new Set([
  "Cost",
  "Leakproof",
  "Parallel",
  "Rows",
  "Strictness",
  "Support",
  "Volatility",
]);

/** The group of options that exclude one another; `SET` and `RESET` repeat freely. */
const group = (option: AlterFunctionOption): string | undefined =>
  option._tag === "Set" ||
  option._tag === "SetFromCurrent" ||
  option._tag === "SetDefault" ||
  option._tag === "Reset" ||
  option._tag === "ResetAll"
    ? undefined
    : option._tag;

/** The words after `ALTER` and `DROP`, in the order they are tried (shared with `DROP`). */
export const routineWords: readonly (readonly [RoutineWord, Codec<void>])[] = [
  ["FUNCTION", words.function],
  ["PROCEDURE", words.procedure],
  ["ROUTINE", words.routine],
  ["AGGREGATE", words.aggregate],
];

/**
 * `[schema.]name [([argmode] [argname] argtype, …)]`: the routine that a statement names, or
 * `[schema.]name (signature)` for an aggregate.
 */
export interface RoutineReference {
  readonly arguments?: readonly RoutineArgument[];
  readonly name: string;
  readonly schema?: string;
  readonly signature?: AggregateSignature;
}

/** Reads and writes a routine name with its optional argument list (shared with `DROP`). */
export const routineReferenceCodec = (names: PostgresNames, typeName: Codec<TypeName>) => {
  const argumentType = functionType(typeName);
  const aggregate = aggregateSignatureCodec(names, typeName);
  const decodeArgument = (state: Reader): Effect.Effect<RoutineArgument, ParseError> =>
    Effect.gen(function* () {
      const mode = yield* decodeArgumentMode(state);
      const { name, type } = yield* readArgument(state, names, argumentType);
      return {
        ...(mode === undefined ? {} : { mode }),
        ...(name === undefined ? {} : { name }),
        type,
      };
    });
  const encodeArgument = (value: RoutineArgument) =>
    Effect.gen(function* () {
      const parts = yield* encodeArgumentHead(names, value);
      parts.push(yield* argumentType.encode(value.type));
      return parts.join(" ");
    });
  return {
    decode: (state: Reader, isAggregate = false): Effect.Effect<RoutineReference, ParseError> =>
      Effect.gen(function* () {
        const { name, schema } = yield* decodeQualifiedName(names, state);
        if (isAggregate) {
          yield* need(state, openParen);
          const signature = yield* aggregate.decode(state);
          yield* need(state, closeParen);
          return { name, ...(schema === undefined ? {} : { schema }), signature };
        }
        let args: RoutineArgument[] | undefined;
        if ((yield* take(state, openParen)) !== undefined) {
          args = [];
          if ((yield* take(state, closeParen)) === undefined) {
            do {
              args.push(yield* decodeArgument(state));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
        }
        return {
          ...(args === undefined ? {} : { arguments: args }),
          name,
          ...(schema === undefined ? {} : { schema }),
        };
      }),
    encode: (value: RoutineReference) =>
      Effect.gen(function* () {
        let list = "";
        if (value.signature !== undefined) {
          list = `(${yield* aggregate.encode(value.signature)})`;
        } else if (value.arguments !== undefined) {
          const written: string[] = [];
          if (!Array.isArray(value.arguments)) {
            return yield* encodeError("A routine's arguments are a list");
          }
          for (const argument of value.arguments) {
            written.push(yield* encodeArgument(argument));
          }
          list = `(${written.join(", ")})`;
        }
        return `${yield* encodeQualifiedName(
          names,
          value.schema === undefined
            ? { name: value.name }
            : { name: value.name, schema: value.schema },
        )}${list}`;
      }),
  };
};

/** Builds `ALTER FUNCTION`, `ALTER PROCEDURE` and `ALTER ROUTINE`: each form to its own node. */
export const alterFunctionRule = ({
  names,
  typeName,
}: {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}): Codec<AlterFunctionStatement> => {
  const common = commonOptionCodecs(names);
  const reference = routineReferenceCodec(names, typeName);

  /** One action, or `undefined` when the next word starts none. */
  const decodeAction = (
    state: Reader,
  ): Effect.Effect<AlterFunctionOption | undefined, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.resetAll)) !== undefined) {
        return { _tag: "ResetAll" as const };
      }
      if ((yield* take(state, words.reset)) !== undefined) {
        return { _tag: "Reset" as const, name: yield* common.decodeSettingName(state) };
      }
      return yield* common.decode(state, true);
    });

  const encodeAction = (action: AlterFunctionOption) =>
    Effect.gen(function* () {
      switch (action._tag) {
        case "Reset":
          return `RESET ${yield* common.encodeSettingName(action.name)}`;
        case "ResetAll":
          return "RESET ALL";
        default:
          return (
            (yield* common.encode(action)) ??
            (yield* encodeError(
              `Unknown ALTER routine action ${String((action as { _tag?: unknown })._tag)}`,
            ))
          );
      }
    });

  return located(
    "AlterFunction",
    make<AlterFunctionStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER FUNCTION"));
          }
          let routine: RoutineWord | undefined;
          for (const [word, codec] of routineWords) {
            if (routine === undefined && (yield* take(state, codec)) !== undefined) {
              routine = word;
            }
          }
          if (routine === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER FUNCTION"));
          }
          const target: RoutineTarget = {
            ...(yield* reference.decode(state, routine === "AGGREGATE")),
            routine,
          };
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterFunctionRename" as const,
              ...target,
              target: yield* need(state, names.columnId),
            });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterFunctionOwner" as const,
              ...target,
              role: yield* roleSpec(names, state),
            });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            return finish(state, {
              _tag: "AlterFunctionSetSchema" as const,
              ...target,
              target: yield* need(state, names.columnId),
            });
          }
          // An aggregate takes the three renaming forms only.
          if (routine === "AGGREGATE") {
            return yield* rejectAt(state.cursor, "RENAME TO, OWNER TO or SET SCHEMA");
          }
          const no = (yield* take(state, words.noDependsOn)) !== undefined;
          if (no || (yield* take(state, words.dependsOn)) !== undefined) {
            return finish(state, {
              _tag: "AlterFunctionDependsOn" as const,
              ...target,
              depends: !no,
              extension: yield* need(state, names.columnId),
            });
          }
          const options: AlterFunctionOption[] = [];
          const groups = new Set<string>();
          while (true) {
            const at = yield* tokenStart(state.cursor);
            const option = yield* decodeAction(state);
            if (option === undefined) {
              if (options.length === 0) {
                return yield* rejectAt(state.cursor, "an ALTER routine action");
              }
              break;
            }
            const kind = group(option);
            if (kind !== undefined) {
              if (groups.has(kind)) {
                return yield* Effect.fail(
                  parseError(
                    at,
                    `ConflictingFunctionOptions: conflicting or redundant options (${groupLabel[kind] ?? kind})`,
                    true,
                  ),
                );
              }
              groups.add(kind);
            }
            options.push(option);
          }
          const restrict = (yield* take(state, words.restrict)) !== undefined;
          return finish(state, {
            _tag: "AlterFunction" as const,
            ...target,
            options,
            ...(restrict ? { restrict: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!routineWords.some(([word]) => word === value.routine)) {
            return yield* encodeError("Unknown routine word");
          }
          if ((value.routine === "AGGREGATE") !== (value.signature !== undefined)) {
            return yield* encodeError("Only an aggregate has a signature, and it always has one");
          }
          const head = `ALTER ${value.routine} ${yield* reference.encode(value)}`;
          switch (value._tag) {
            case "AlterFunctionRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.target)}`;
            case "AlterFunctionOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterFunctionSetSchema":
              return `${head} SET SCHEMA ${yield* names.columnId.encode(value.target)}`;
            case "AlterFunctionDependsOn":
              return `${head} ${value.depends ? "" : "NO "}DEPENDS ON EXTENSION ${yield* names.columnId.encode(value.extension)}`;
            case "AlterFunction": {
              const actions = yield* nonEmpty(value.options, "ALTER routine action");
              const written: string[] = [];
              for (const action of actions) {
                written.push(yield* encodeAction(action));
              }
              return `${head} ${written.join(" ")}${value.restrict === true ? " RESTRICT" : ""}`;
            }
            default:
              return yield* encodeError("Unknown ALTER routine statement");
          }
        }),
    }),
  );
};
