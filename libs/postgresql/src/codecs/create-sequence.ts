import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  decodeQualifiedName,
  decodeSequenceOption,
  dot,
  encodeQualifiedName,
  encodeSequenceOption,
  finish,
  need,
  phrase,
  reader,
  rejectForms,
  sequenceOptionGroup,
  take,
} from "./create-table/clauses.ts";
import type { OptionGroup, Reader } from "./create-table/clauses.ts";
import type { SequenceOption } from "./create-table/types.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** The column an `OWNED BY` clause names. */
export interface SequenceOwnerName {
  readonly column: string;
  readonly schema?: string;
  readonly table: string;
}

/** `AS type`. The model, not the parser, judges the type: PostgreSQL accepts three. */
export interface SequenceAs {
  readonly _tag: "As";
  readonly type: TypeName;
}

/** `OWNED BY [schema.]table.column`, or `OWNED BY NONE`. */
export interface SequenceOwnedBy {
  readonly _tag: "OwnedBy";
  readonly owner: SequenceOwnerName | "NONE";
}

/** An option of `CREATE SEQUENCE`: the identity options, `AS` and `OWNED BY`. */
export type CreateSequenceOption = SequenceAs | SequenceOption | SequenceOwnedBy;

/**
 * `CREATE SEQUENCE [IF NOT EXISTS] [schema.]name [option …]` (ADR 0022 Decision 2). The options
 * keep their written order.
 */
export interface CreateSequence {
  readonly _tag: "CreateSequence";
  readonly ifNotExists: boolean;
  readonly name: string;
  readonly options: readonly CreateSequenceOption[];
  readonly schema?: string;
}

/** The codecs CREATE SEQUENCE is built from. */
export interface CreateSequenceRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const words = {
  as: keyword("AS"),
  create: keyword("CREATE"),
  ifNotExists: phrase("IF NOT EXISTS"),
  none: keyword("NONE"),
  ownedBy: phrase("OWNED BY"),
  sequence: keyword("SEQUENCE"),
};

/** Forms between CREATE and SEQUENCE, outside the subset. */
const rejectedPersistence: readonly (readonly [Codec<void>, string])[] = [
  [keyword("TEMPORARY"), "TEMPORARY"],
  [keyword("TEMP"), "TEMPORARY"],
  [keyword("UNLOGGED"), "UNLOGGED"],
];

/** Options PostgreSQL rejects or that change nothing in a declaration. */
const rejectedOptions: readonly (readonly [Codec<void>, string])[] = [
  [phrase("SEQUENCE NAME"), "SEQUENCE NAME"],
  [keyword("RESTART"), "RESTART"],
  [keyword("LOGGED"), "LOGGED"],
  [keyword("UNLOGGED"), "UNLOGGED"],
];

const optionGroup = (option: CreateSequenceOption): OptionGroup | "as" | "owner" =>
  option._tag === "As" ? "as" : option._tag === "OwnedBy" ? "owner" : sequenceOptionGroup(option);

/** Reads the target of `OWNED BY`: `NONE` or `[schema.]table.column`. Shared with `ALTER SEQUENCE`. */
export const decodeSequenceOwner = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<SequenceOwnedBy["owner"], ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.none)) !== undefined) {
      return "NONE" as const;
    }
    const parts = [yield* need(state, names.columnId)];
    while ((yield* take(state, dot)) !== undefined) {
      if (parts.length === 3) {
        return yield* rejectAt(state.cursor, "[schema.]table.column");
      }
      parts.push(yield* need(state, names.columnLabel));
    }
    if (parts.length < 2) {
      return yield* rejectAt(state.cursor, "[schema.]table.column");
    }
    const [first, second, third] = parts as [string, string, string | undefined];
    return third === undefined
      ? { column: second, table: first }
      : { column: third, schema: first, table: second };
  });

/** Writes `[schema.]table.column`. */
export const encodeSequenceOwner = (
  names: PostgresNames,
  owner: SequenceOwnerName,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const table = yield* encodeQualifiedName(
      names,
      owner.schema === undefined
        ? { name: owner.table }
        : { name: owner.table, schema: owner.schema },
    );
    return `${table}.${yield* names.columnLabel.encode(owner.column)}`;
  });

/** Builds `CREATE SEQUENCE`; the forms outside ADR 0022 Decision 2 are rejected by name. */
export const createSequenceRule = ({
  names,
  typeName,
}: CreateSequenceRules): Codec<CreateSequence> => {
  const decodeOwner = (state: Reader) => decodeSequenceOwner(names, state);
  const decodeOption = (
    state: Reader,
  ): Effect.Effect<CreateSequenceOption | undefined, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.as)) !== undefined) {
        return { _tag: "As" as const, type: yield* need(state, typeName) };
      }
      if ((yield* take(state, words.ownedBy)) !== undefined) {
        return { _tag: "OwnedBy" as const, owner: yield* decodeOwner(state) };
      }
      return yield* decodeSequenceOption(state, rejectedOptions);
    });
  const encodeOption = (option: CreateSequenceOption): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (option._tag === "As") {
        return `AS ${yield* typeName.encode(option.type)}`;
      }
      if (option._tag === "OwnedBy") {
        if (option.owner === "NONE") {
          return "OWNED BY NONE";
        }
        return `OWNED BY ${yield* encodeSequenceOwner(names, option.owner)}`;
      }
      return yield* encodeSequenceOption(option);
    });
  return located(
    "CreateSequence",
    make<CreateSequence>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE SEQUENCE"));
          }
          yield* rejectForms(state, rejectedPersistence);
          if ((yield* take(state, words.sequence)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE SEQUENCE"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const { name, schema } = yield* decodeQualifiedName(names, state);
          const options: CreateSequenceOption[] = [];
          const groups = new Set<string>();
          while (true) {
            const at = state.cursor;
            const option = yield* decodeOption(state);
            if (option === undefined) {
              break;
            }
            const group = optionGroup(option);
            if (groups.has(group)) {
              return yield* rejectAt(
                at,
                "sequence options without conflicting or redundant options",
              );
            }
            groups.add(group);
            options.push(option);
          }
          return finish(state, {
            _tag: "CreateSequence" as const,
            ifNotExists,
            name,
            options,
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.options)) {
            return yield* encodeError("CREATE SEQUENCE needs an option list");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const parts = [
            `CREATE SEQUENCE ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${target}`,
          ];
          for (const option of value.options) {
            parts.push(yield* encodeOption(option));
          }
          return parts.join(" ");
        }),
    }),
  );
};
