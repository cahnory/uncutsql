// `ALTER SEQUENCE` (ADR 0022 Decision 2, ADR 0036, ADR 0061 Decision 6.3): a list of options in any
// order as PostgreSQL's SeqOptList reads them, or one of `SET LOGGED | UNLOGGED`, `SET SCHEMA`,
// `RENAME TO` and `OWNER TO`; `IF EXISTS` on each.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, isKeyword, roleSpec, tokensAt } from "./alter-table.ts";
import { decodeAsOrOwnedBy, encodeSequenceOwner } from "./create-sequence.ts";
import type { SequenceAs, SequenceOwnedBy } from "./create-sequence.ts";
import {
  decodeQualifiedName,
  decodeSequenceOption,
  encodeQualifiedName,
  encodeSequenceOption,
  finish,
  need,
  phrase,
  reader,
  sequenceOptionGroup,
  signedInteger,
  take,
  unsupported,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import type { SequenceOption } from "./create-table/types.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

interface SequenceTarget {
  readonly name: string;
  readonly schema?: string;
}

/** `RESTART [[WITH] value]`: the value is absent for a restart at the start value. */
export interface SequenceRestart {
  readonly _tag: "Restart";
  readonly value?: string;
}

/** An option of `ALTER SEQUENCE`, as PostgreSQL's SeqOptElem. */
export type AlterSequenceOption = SequenceAs | SequenceOption | SequenceOwnedBy | SequenceRestart;

/**
 * `ALTER SEQUENCE [IF EXISTS] [schema.]name option …`. The options keep their written order.
 */
export interface AlterSequenceOptions extends SequenceTarget {
  readonly _tag: "AlterSequenceOptions";
  readonly ifExists: boolean;
  /** At least one. */
  readonly options: readonly AlterSequenceOption[];
}

/** `ALTER SEQUENCE [IF EXISTS] [schema.]name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterSequenceOwner extends SequenceTarget {
  readonly _tag: "AlterSequenceOwner";
  readonly ifExists: boolean;
  readonly role: string;
}

/** `ALTER SEQUENCE [IF EXISTS] [schema.]name RENAME TO target`. */
export interface AlterSequenceRename extends SequenceTarget {
  readonly _tag: "AlterSequenceRename";
  readonly ifExists: boolean;
  readonly target: string;
}

/** `ALTER SEQUENCE [IF EXISTS] [schema.]name SET LOGGED | SET UNLOGGED`. */
export interface AlterSequenceSetPersistence extends SequenceTarget {
  readonly _tag: "AlterSequenceSetPersistence";
  readonly ifExists: boolean;
  readonly unlogged: boolean;
}

/** `ALTER SEQUENCE [IF EXISTS] [schema.]name SET SCHEMA target`. */
export interface AlterSequenceSetSchema extends SequenceTarget {
  readonly _tag: "AlterSequenceSetSchema";
  readonly ifExists: boolean;
  /** The schema the sequence moves to. */
  readonly target: string;
}

export type AlterSequence =
  | AlterSequenceOptions
  | AlterSequenceOwner
  | AlterSequenceRename
  | AlterSequenceSetPersistence
  | AlterSequenceSetSchema;

const words = {
  alter: keyword("ALTER"),
  as: keyword("AS"),
  ifExists: phrase("IF EXISTS"),
  ownedBy: phrase("OWNED BY"),
  ownerTo: phrase("OWNER TO"),
  renameTo: phrase("RENAME TO"),
  restart: keyword("RESTART"),
  sequence: keyword("SEQUENCE"),
  setLogged: phrase("SET LOGGED"),
  setSchema: phrase("SET SCHEMA"),
  setUnlogged: phrase("SET UNLOGGED"),
  with: keyword("WITH"),
};

/** Options PostgreSQL refuses in `ALTER SEQUENCE`. */
const rejectedOptions: readonly (readonly [Codec<void>, string])[] = [
  [phrase("SEQUENCE NAME"), "SEQUENCE NAME"],
  [keyword("LOGGED"), "LOGGED"],
  [keyword("UNLOGGED"), "UNLOGGED"],
];

/** The action at the cursor as the corpus classifier's key names it, without operands. */
const actionKey = (tokens: readonly string[]): string => {
  const [first, second] = tokens;
  if (first === undefined) {
    return "ALTER SEQUENCE";
  }
  const named = first === "OWNER" ? [first, "TO"] : first === "SET" ? [first, second] : [first];
  return `ALTER SEQUENCE … ${named.filter((token) => token !== undefined && isKeyword(token)).join(" ")}`;
};

/** Builds `ALTER SEQUENCE`; any other action is a committed error that names it. */
export const alterSequenceRule = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
): Codec<AlterSequence> => {
  const decodeOption = (
    state: Reader,
  ): Effect.Effect<AlterSequenceOption | undefined, ParseError> =>
    Effect.gen(function* () {
      const head = yield* decodeAsOrOwnedBy(names, typeName, state);
      if (head !== undefined) {
        return head;
      }
      if ((yield* take(state, words.restart)) !== undefined) {
        const value =
          (yield* take(state, words.with)) !== undefined
            ? yield* need(state, signedInteger)
            : (yield* take(state, signedInteger))?.value;
        return { _tag: "Restart" as const, ...(value === undefined ? {} : { value }) };
      }
      return yield* decodeSequenceOption(state, rejectedOptions);
    });
  const groupOf = (option: AlterSequenceOption) =>
    option._tag === "As"
      ? "as"
      : option._tag === "OwnedBy"
        ? "owner"
        : option._tag === "Restart"
          ? "restart"
          : sequenceOptionGroup(option);
  const decodeOptions = (state: Reader) =>
    Effect.gen(function* () {
      const options: AlterSequenceOption[] = [];
      const groups = new Set<string>();
      while (true) {
        const at = state.cursor;
        const option = yield* decodeOption(state);
        if (option === undefined) {
          return options;
        }
        const group = groupOf(option);
        if (groups.has(group)) {
          return yield* rejectAt(at, "sequence options without conflicting or redundant options");
        }
        groups.add(group);
        options.push(option);
      }
    });
  /** Rejects a second action after the first. */
  const rejectMore = (state: Reader) =>
    Effect.gen(function* () {
      const [next] = yield* tokensAt(state.cursor, 1);
      if (next !== undefined && isKeyword(next)) {
        return yield* rejectAt(state.cursor, unsupported("multiple ALTER SEQUENCE options"));
      }
    });
  const encodeOption = (option: AlterSequenceOption): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (option._tag) {
        case "As":
          return `AS ${yield* typeName.encode(option.type)}`;
        case "OwnedBy":
          return option.owner === "NONE"
            ? "OWNED BY NONE"
            : `OWNED BY ${yield* encodeSequenceOwner(names, option.owner)}`;
        case "Restart":
          return option.value === undefined
            ? "RESTART"
            : `RESTART WITH ${yield* signedInteger.encode(option.value)}`;
        default:
          return yield* encodeSequenceOption(option);
      }
    });
  const encodeAction = (value: AlterSequence): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (value._tag) {
        case "AlterSequenceSetPersistence":
          return value.unlogged ? "SET UNLOGGED" : "SET LOGGED";
        case "AlterSequenceSetSchema":
          return `SET SCHEMA ${yield* names.columnId.encode(value.target)}`;
        case "AlterSequenceRename":
          return `RENAME TO ${yield* names.columnId.encode(value.target)}`;
        case "AlterSequenceOwner":
          return `OWNER TO ${yield* encodeRole(names, value.role)}`;
        case "AlterSequenceOptions": {
          if (!Array.isArray(value.options) || value.options.length === 0) {
            return yield* encodeError("An ALTER SEQUENCE needs at least one option");
          }
          const parts = yield* Effect.forEach(value.options, encodeOption);
          return parts.join(" ");
        }
      }
    });
  return located(
    "AlterSequence",
    make<AlterSequence>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.sequence)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER SEQUENCE"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const persistence =
            (yield* take(state, words.setLogged)) !== undefined
              ? false
              : (yield* take(state, words.setUnlogged)) !== undefined
                ? true
                : undefined;
          if (persistence !== undefined) {
            yield* rejectMore(state);
            return finish(state, {
              _tag: "AlterSequenceSetPersistence" as const,
              ...target,
              ifExists,
              unlogged: persistence,
            });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            const moved = yield* need(state, names.columnId);
            yield* rejectMore(state);
            return finish(state, {
              _tag: "AlterSequenceSetSchema" as const,
              ...target,
              ifExists,
              target: moved,
            });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const renamed = yield* need(state, names.columnId);
            yield* rejectMore(state);
            return finish(state, {
              _tag: "AlterSequenceRename" as const,
              ...target,
              ifExists,
              target: renamed,
            });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            yield* rejectMore(state);
            return finish(state, {
              _tag: "AlterSequenceOwner" as const,
              ...target,
              ifExists,
              role,
            });
          }
          const options = yield* decodeOptions(state);
          if (options.length === 0) {
            return yield* rejectAt(
              state.cursor,
              unsupported(actionKey(yield* tokensAt(state.cursor, 2))),
            );
          }
          yield* rejectMore(state);
          return finish(state, {
            _tag: "AlterSequenceOptions" as const,
            ...target,
            ifExists,
            options,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const guard = value.ifExists === true ? "IF EXISTS " : "";
          return `ALTER SEQUENCE ${guard}${target} ${yield* encodeAction(value)}`;
        }),
    }),
  );
};
