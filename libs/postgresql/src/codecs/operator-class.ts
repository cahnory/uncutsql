// `CREATE OPERATOR FAMILY`, `CREATE OPERATOR CLASS`, `ALTER OPERATOR FAMILY | CLASS` and `DROP
// OPERATOR FAMILY | CLASS` (ADR 0073 Decisions 4.1 and 4.2), as PostgreSQL 18's `opclass_item_list`,
// `opclass_drop_list`, `AlterOpFamilyStmt`, `DefineStmt` and the object forms of `ALTER` and `DROP`
// read them. An operator is written `op` or `schema.op` (`any_operator`). The `STORAGE` item is
// read in `ALTER OPERATOR FAMILY … ADD` too: PostgreSQL's grammar takes it and the command refuses it.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { routineReferenceCodec } from "./alter-function.ts";
import type { RoutineReference } from "./alter-function.ts";
import { encodeRole, roleSpec } from "./alter-table.ts";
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
  tagged,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, numberValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { decodeOperatorName } from "./operator.ts";
import type { OperandType, OperatorName } from "./operator.ts";
import type { TypeName } from "./type-name.ts";

/** `OPERATOR n op [(left, right)] [FOR SEARCH | FOR ORDER BY sort_family]`. */
export interface OperatorMember {
  readonly kind: "operator";
  readonly number: number;
  readonly operator: OperatorName;
  /** `FOR ORDER BY`: the sort family. */
  readonly orderBy?: QualifiedName;
  /** `FOR SEARCH`, written. */
  readonly search?: true;
  readonly types?: readonly [OperandType, OperandType];
}

/** `FUNCTION n [(left [, right])] function[(arguments)]`. */
export interface FunctionMember {
  readonly function: RoutineReference;
  readonly kind: "function";
  readonly number: number;
  readonly types?: readonly OperandType[];
}

/** `STORAGE type`. */
export interface StorageMember {
  readonly kind: "storage";
  readonly type: OperandType;
}

export type ClassItem = FunctionMember | OperatorMember | StorageMember;

/** `DROP OPERATOR | FUNCTION n (type [, type])` of `ALTER OPERATOR FAMILY … DROP`. */
export interface DroppedMember {
  readonly kind: "function" | "operator";
  readonly number: number;
  readonly types: readonly OperandType[];
}

/** `CREATE OPERATOR FAMILY [schema.]name USING method`. */
export interface CreateOperatorFamily extends QualifiedName {
  readonly _tag: "CreateOperatorFamily";
  readonly method: string;
}

/** `CREATE OPERATOR CLASS name [DEFAULT] FOR TYPE t USING method [FAMILY f] AS item, …`. */
export interface CreateOperatorClass extends QualifiedName {
  readonly _tag: "CreateOperatorClass";
  readonly default?: true;
  readonly family?: QualifiedName;
  readonly items: readonly ClassItem[];
  readonly method: string;
  readonly type: OperandType;
}

/** `ALTER OPERATOR FAMILY name USING method ADD item, …`. */
export interface AlterOperatorFamilyAdd extends QualifiedName {
  readonly _tag: "AlterOperatorFamilyAdd";
  readonly items: readonly ClassItem[];
  readonly method: string;
}

/** `ALTER OPERATOR FAMILY name USING method DROP member, …`. */
export interface AlterOperatorFamilyDrop extends QualifiedName {
  readonly _tag: "AlterOperatorFamilyDrop";
  readonly items: readonly DroppedMember[];
  readonly method: string;
}

/** `ALTER OPERATOR FAMILY | CLASS name USING method RENAME TO new`. */
export interface AlterOperatorRename extends QualifiedName {
  readonly _tag: "AlterOperatorClassRename" | "AlterOperatorFamilyRename";
  readonly method: string;
  readonly to: string;
}

/** `ALTER OPERATOR FAMILY | CLASS name USING method OWNER TO role`. */
export interface AlterOperatorOwnerTo extends QualifiedName {
  readonly _tag: "AlterOperatorClassOwner" | "AlterOperatorFamilyOwner";
  readonly method: string;
  readonly role: string;
}

/** `ALTER OPERATOR FAMILY | CLASS name USING method SET SCHEMA schema`. */
export interface AlterOperatorMove extends QualifiedName {
  readonly _tag: "AlterOperatorClassSetSchema" | "AlterOperatorFamilySetSchema";
  readonly method: string;
  readonly target: string;
}

export type AlterOperatorClass =
  | AlterOperatorFamilyAdd
  | AlterOperatorFamilyDrop
  | AlterOperatorMove
  | AlterOperatorOwnerTo
  | AlterOperatorRename;

/** `DROP OPERATOR CLASS | FAMILY [IF EXISTS] name USING method [CASCADE | RESTRICT]`. */
export interface DropOperatorClass extends QualifiedName {
  readonly _tag: "DropOperatorClass" | "DropOperatorFamily";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly method: string;
}

export interface OperatorClassRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const words = {
  add: keyword("ADD"),
  alter: keyword("ALTER"),
  as: keyword("AS"),
  class: keyword("CLASS"),
  create: keyword("CREATE"),
  default: keyword("DEFAULT"),
  drop: keyword("DROP"),
  family: keyword("FAMILY"),
  forOrderBy: phrase("FOR ORDER BY"),
  forSearch: phrase("FOR SEARCH"),
  forType: phrase("FOR TYPE"),
  function: keyword("FUNCTION"),
  ifExists: phrase("IF EXISTS"),
  operator: keyword("OPERATOR"),
  ownerTo: phrase("OWNER TO"),
  renameTo: phrase("RENAME TO"),
  setSchema: phrase("SET SCHEMA"),
  storage: keyword("STORAGE"),
  using: keyword("USING"),
};

const flag = (name: string, value: true | undefined) =>
  value !== undefined && value !== true ? encodeError(`${name} is true when present`) : Effect.void;

const target = ({ name, schema }: QualifiedName): QualifiedName =>
  schema === undefined ? { name } : { name, schema };

/** A strategy or support number: an unsigned integer constant that fits `int4`. */
const decodeNumber = (state: Reader): Effect.Effect<number, ParseError> =>
  Effect.gen(function* () {
    const at = state.cursor;
    const text = yield* need(state, numberValue);
    if (!/^\d{1,9}$/.test(text)) {
      return yield* rejectAt(at, "a strategy or support number");
    }
    return Number(text);
  });

const decodeType = (rules: OperatorClassRules, state: Reader) =>
  Effect.map(need(state, rules.typeName), (type): OperandType => ({ type }));

/** `( type [, type …] )`. */
const decodeTypeList = (
  rules: OperatorClassRules,
  state: Reader,
): Effect.Effect<readonly OperandType[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const types: OperandType[] = [yield* decodeType(rules, state)];
    while ((yield* take(state, comma)) !== undefined) {
      types.push(yield* decodeType(rules, state));
    }
    yield* need(state, closeParen);
    return types;
  });

const encodeTypes = (rules: OperatorClassRules, types: readonly OperandType[]) =>
  Effect.gen(function* () {
    if (!Array.isArray(types) || types.length === 0) {
      return yield* encodeError("A type list names at least one type");
    }
    const written: string[] = [];
    for (const item of types) {
      written.push(yield* rules.typeName.encode(item.type));
    }
    return `(${written.join(", ")})`;
  });

const encodeNumber = (value: number) =>
  Number.isInteger(value) && value >= 0
    ? Effect.succeed(String(value))
    : encodeError("A strategy or support number is an unsigned integer");

const encodeOperator = (names: PostgresNames, value: OperatorName) =>
  Effect.gen(function* () {
    const text = yield* encodeOperatorText(value.name);
    return value.schema === undefined
      ? text
      : `${yield* names.columnId.encode(value.schema)}.${text}`;
  });

const encodeOperatorText = (name: string) =>
  name.length > 0 ? Effect.succeed(name) : encodeError("An operator has a name");

/** One item of `AS …` or `ADD …`. */
const decodeItem = (
  rules: OperatorClassRules,
  reference: ReturnType<typeof routineReferenceCodec>,
  state: Reader,
): Effect.Effect<ClassItem, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.storage)) !== undefined) {
      return { kind: "storage" as const, type: yield* decodeType(rules, state) };
    }
    if ((yield* take(state, words.function)) !== undefined) {
      const number = yield* decodeNumber(state);
      const types = (yield* peek(state, openParen))
        ? yield* decodeTypeList(rules, state)
        : undefined;
      const fn = yield* reference.decode(state);
      return {
        function: fn,
        kind: "function" as const,
        number,
        ...(types === undefined ? {} : { types }),
      };
    }
    if ((yield* take(state, words.operator)) === undefined) {
      return yield* rejectAt(state.cursor, "OPERATOR, FUNCTION or STORAGE");
    }
    const number = yield* decodeNumber(state);
    const operator = yield* decodeOperatorName(rules.names, state);
    let types: readonly [OperandType, OperandType] | undefined;
    if (yield* peek(state, openParen)) {
      const at = state.cursor;
      const list = yield* decodeTypeList(rules, state);
      if (list.length !== 2) {
        return yield* rejectAt(
          at,
          "supported syntax (missing argument: write both operand types, as (left, right))",
        );
      }
      types = [list[0]!, list[1]!];
    }
    if ((yield* take(state, words.forSearch)) !== undefined) {
      return {
        kind: "operator" as const,
        number,
        operator,
        search: true as const,
        ...(types === undefined ? {} : { types }),
      };
    }
    if ((yield* take(state, words.forOrderBy)) !== undefined) {
      return {
        kind: "operator" as const,
        number,
        operator,
        orderBy: target(yield* decodeQualifiedName(rules.names, state)),
        ...(types === undefined ? {} : { types }),
      };
    }
    return {
      kind: "operator" as const,
      number,
      operator,
      ...(types === undefined ? {} : { types }),
    };
  });

const encodeItem = (
  rules: OperatorClassRules,
  reference: ReturnType<typeof routineReferenceCodec>,
  item: ClassItem,
) =>
  Effect.gen(function* () {
    switch (item.kind) {
      case "storage":
        return `STORAGE ${yield* rules.typeName.encode(item.type.type)}`;
      case "function":
        return `FUNCTION ${yield* encodeNumber(item.number)}${
          item.types === undefined ? "" : ` ${yield* encodeTypes(rules, item.types)}`
        } ${yield* reference.encode(item.function)}`;
      case "operator": {
        yield* flag("search", item.search);
        if (item.search === true && item.orderBy !== undefined) {
          return yield* encodeError("An operator is for search or for order by, not both");
        }
        const types = item.types === undefined ? "" : ` ${yield* encodeTypes(rules, item.types)}`;
        const purpose =
          item.orderBy !== undefined
            ? ` FOR ORDER BY ${yield* encodeQualifiedName(rules.names, item.orderBy)}`
            : item.search === true
              ? " FOR SEARCH"
              : "";
        return `OPERATOR ${yield* encodeNumber(item.number)} ${yield* encodeOperator(rules.names, item.operator)}${types}${purpose}`;
      }
      default:
        return yield* encodeError(
          "An operator class item is an operator, a function or a storage type",
        );
    }
  });

const decodeItems = (
  rules: OperatorClassRules,
  reference: ReturnType<typeof routineReferenceCodec>,
  state: Reader,
): Effect.Effect<readonly ClassItem[], ParseError> =>
  Effect.gen(function* () {
    const items: ClassItem[] = [yield* decodeItem(rules, reference, state)];
    while ((yield* take(state, comma)) !== undefined) {
      items.push(yield* decodeItem(rules, reference, state));
    }
    return items;
  });

const encodeItems = (
  rules: OperatorClassRules,
  reference: ReturnType<typeof routineReferenceCodec>,
  items: readonly ClassItem[],
) =>
  Effect.gen(function* () {
    if (!Array.isArray(items) || items.length === 0) {
      return yield* encodeError("An operator class or family change has at least one item");
    }
    const written: string[] = [];
    for (const item of items) {
      written.push(yield* encodeItem(rules, reference, item));
    }
    return written.join(", ");
  });

const decodeDropped = (
  rules: OperatorClassRules,
  state: Reader,
): Effect.Effect<DroppedMember, ParseError> =>
  Effect.gen(function* () {
    const kind =
      (yield* take(state, words.operator)) !== undefined
        ? ("operator" as const)
        : (yield* take(state, words.function)) !== undefined
          ? ("function" as const)
          : undefined;
    if (kind === undefined) {
      return yield* rejectAt(state.cursor, "OPERATOR or FUNCTION");
    }
    const number = yield* decodeNumber(state);
    return { kind, number, types: yield* decodeTypeList(rules, state) };
  });

/** `name USING method`, the head of every `ALTER` and `DROP` of a class or family. */
const decodeNamed = (
  rules: OperatorClassRules,
  state: Reader,
): Effect.Effect<QualifiedName & { readonly method: string }, ParseError> =>
  Effect.gen(function* () {
    const name = target(yield* decodeQualifiedName(rules.names, state));
    yield* need(state, words.using);
    return { ...name, method: yield* need(state, rules.names.columnId) };
  });

const encodeNamed = (
  rules: OperatorClassRules,
  value: QualifiedName & { readonly method: string },
) =>
  Effect.gen(function* () {
    return `${yield* encodeQualifiedName(rules.names, value)} USING ${yield* rules.names.columnId.encode(value.method)}`;
  });

/** Builds `CREATE OPERATOR FAMILY`. */
export const createOperatorFamilyRule = (rules: OperatorClassRules): Codec<CreateOperatorFamily> =>
  tagged(
    make<CreateOperatorFamily>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.operator)) === undefined ||
            (yield* take(state, words.family)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE OPERATOR FAMILY"));
          }
          const named = yield* decodeNamed(rules, state);
          return finish(state, { _tag: "CreateOperatorFamily" as const, ...named });
        }),
      encode: (value) =>
        Effect.map(encodeNamed(rules, value), (head) => `CREATE OPERATOR FAMILY ${head}`),
    }),
  );

/** Builds `CREATE OPERATOR CLASS`. */
export const createOperatorClassRule = (rules: OperatorClassRules): Codec<CreateOperatorClass> => {
  const reference = routineReferenceCodec(rules.names, rules.typeName);
  return tagged(
    make<CreateOperatorClass>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.operator)) === undefined ||
            (yield* take(state, words.class)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE OPERATOR CLASS"));
          }
          const name = target(yield* decodeQualifiedName(rules.names, state));
          const isDefault = (yield* take(state, words.default)) !== undefined;
          yield* need(state, words.forType);
          const type = yield* decodeType(rules, state);
          yield* need(state, words.using);
          const method = yield* need(state, rules.names.columnId);
          const family =
            (yield* take(state, words.family)) === undefined
              ? undefined
              : target(yield* decodeQualifiedName(rules.names, state));
          yield* need(state, words.as);
          const items = yield* decodeItems(rules, reference, state);
          return finish(state, {
            _tag: "CreateOperatorClass" as const,
            ...(isDefault ? { default: true as const } : {}),
            ...(family === undefined ? {} : { family }),
            items,
            method,
            ...name,
            type,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          yield* flag("default", value.default);
          const family =
            value.family === undefined
              ? ""
              : ` FAMILY ${yield* encodeQualifiedName(rules.names, value.family)}`;
          return `CREATE OPERATOR CLASS ${yield* encodeQualifiedName(rules.names, value)}${
            value.default === true ? " DEFAULT" : ""
          } FOR TYPE ${yield* rules.typeName.encode(value.type.type)} USING ${yield* rules.names.columnId.encode(value.method)}${family} AS ${yield* encodeItems(rules, reference, value.items)}`;
        }),
    }),
  );
};

/** Builds `ALTER OPERATOR FAMILY` and `ALTER OPERATOR CLASS`. */
export const alterOperatorClassRule = (rules: OperatorClassRules): Codec<AlterOperatorClass> => {
  const reference = routineReferenceCodec(rules.names, rules.typeName);
  return tagged(
    make<AlterOperatorClass>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.operator)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER OPERATOR FAMILY or CLASS"));
          }
          const isFamily = (yield* take(state, words.family)) !== undefined;
          if (!isFamily && (yield* take(state, words.class)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER OPERATOR FAMILY or CLASS"));
          }
          const named = yield* decodeNamed(rules, state);
          const kind = isFamily ? "Family" : "Class";
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const to = yield* need(state, rules.names.columnId);
            return finish(state, { _tag: `AlterOperator${kind}Rename` as const, ...named, to });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(rules.names, state);
            return finish(state, { _tag: `AlterOperator${kind}Owner` as const, ...named, role });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            const to = yield* need(state, rules.names.columnId);
            return finish(state, {
              _tag: `AlterOperator${kind}SetSchema` as const,
              ...named,
              target: to,
            });
          }
          if (isFamily && (yield* take(state, words.add)) !== undefined) {
            const items = yield* decodeItems(rules, reference, state);
            return finish(state, { _tag: "AlterOperatorFamilyAdd" as const, ...named, items });
          }
          if (isFamily && (yield* take(state, words.drop)) !== undefined) {
            const items: DroppedMember[] = [yield* decodeDropped(rules, state)];
            while ((yield* take(state, comma)) !== undefined) {
              items.push(yield* decodeDropped(rules, state));
            }
            return finish(state, { _tag: "AlterOperatorFamilyDrop" as const, ...named, items });
          }
          return yield* rejectAt(
            state.cursor,
            isFamily
              ? "ADD, DROP, RENAME TO, OWNER TO or SET SCHEMA"
              : "RENAME TO, OWNER TO or SET SCHEMA",
          );
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const kind = value._tag.startsWith("AlterOperatorFamily") ? "FAMILY" : "CLASS";
          const head = `ALTER OPERATOR ${kind} ${yield* encodeNamed(rules, value)}`;
          switch (value._tag) {
            case "AlterOperatorClassRename":
            case "AlterOperatorFamilyRename":
              return `${head} RENAME TO ${yield* rules.names.columnId.encode(value.to)}`;
            case "AlterOperatorClassOwner":
            case "AlterOperatorFamilyOwner":
              return `${head} OWNER TO ${yield* encodeRole(rules.names, value.role)}`;
            case "AlterOperatorClassSetSchema":
            case "AlterOperatorFamilySetSchema":
              return `${head} SET SCHEMA ${yield* rules.names.columnId.encode(value.target)}`;
            case "AlterOperatorFamilyAdd":
              return `${head} ADD ${yield* encodeItems(rules, reference, value.items)}`;
            case "AlterOperatorFamilyDrop": {
              if (!Array.isArray(value.items) || value.items.length === 0) {
                return yield* encodeError("ALTER OPERATOR FAMILY … DROP has at least one member");
              }
              const written: string[] = [];
              for (const item of value.items) {
                written.push(
                  `${item.kind === "operator" ? "OPERATOR" : "FUNCTION"} ${yield* encodeNumber(item.number)} ${yield* encodeTypes(rules, item.types)}`,
                );
              }
              return `${head} DROP ${written.join(", ")}`;
            }
          }
        }),
    }),
  );
};

/** Builds `DROP OPERATOR CLASS` and `DROP OPERATOR FAMILY`. */
export const dropOperatorClassRule = (rules: OperatorClassRules): Codec<DropOperatorClass> =>
  tagged(
    make<DropOperatorClass>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.operator)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP OPERATOR FAMILY or CLASS"));
          }
          const isFamily = (yield* take(state, words.family)) !== undefined;
          if (!isFamily && (yield* take(state, words.class)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP OPERATOR FAMILY or CLASS"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const named = yield* decodeNamed(rules, state);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: isFamily ? ("DropOperatorFamily" as const) : ("DropOperatorClass" as const),
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            ...named,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          yield* flag("ifExists", value.ifExists);
          yield* flag("cascade", value.cascade);
          return `DROP OPERATOR ${value._tag === "DropOperatorFamily" ? "FAMILY" : "CLASS"} ${
            value.ifExists === true ? "IF EXISTS " : ""
          }${yield* encodeNamed(rules, value)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );

/**
 * One codec for the statements that share a key with `operator`: when `CLASS` or `FAMILY` follows
 * `lead` (`CREATE OPERATOR`, `ALTER OPERATOR`, `DROP OPERATOR`), `special` reads the statement,
 * and `plain` otherwise. A value is written by the codec that owns its tag.
 */
export const operatorKinds = <
  A extends { readonly _tag: string },
  B extends { readonly _tag: string },
>(
  lead: Codec<void>,
  follows: readonly Codec<void>[],
  plain: Codec<A>,
  special: Codec<B>,
  isSpecial: (value: A | B) => value is B,
): Codec<A | B> =>
  make<A | B>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, lead)) !== undefined) {
          for (const follow of follows) {
            if (yield* peek(state, follow)) {
              return yield* special.decode(cursor);
            }
          }
        }
        return yield* plain.decode(cursor);
      }),
    encode: (value) => (isSpecial(value) ? special.encode(value) : plain.encode(value as A)),
  });

export const operatorWords = {
  alter: phrase("ALTER OPERATOR"),
  class: words.class,
  create: phrase("CREATE OPERATOR"),
  drop: phrase("DROP OPERATOR"),
  family: words.family,
};
