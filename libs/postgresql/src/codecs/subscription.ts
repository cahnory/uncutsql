// `CREATE SUBSCRIPTION`, `ALTER SUBSCRIPTION` and `DROP SUBSCRIPTION` (ADR 0073 Decision 12). The
// parameters are a closed set per statement, read and combined as PostgreSQL's
// `parse_subscription_options` does (subscriptioncmds.c, 18.7); the connection string and the
// publication names are kept as written.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, numberValue, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `WITH (…)` of `CREATE SUBSCRIPTION` and `SET (…)`: the parameters written, each at most once. */
export interface SubscriptionParameters {
  readonly binary?: boolean;
  /** `CREATE` only. */
  readonly connect?: boolean;
  /** `CREATE` only. */
  readonly copyData?: boolean;
  /** `CREATE` only. */
  readonly createSlot?: boolean;
  readonly disableOnError?: boolean;
  /** `CREATE` only. */
  readonly enabled?: boolean;
  readonly failover?: boolean;
  /** As written; PostgreSQL accepts `none` and `any`, in any case. */
  readonly origin?: string;
  readonly passwordRequired?: boolean;
  readonly runAsOwner?: boolean;
  /** `null` for `NONE` (and the string `'none'`). */
  readonly slotName?: string | null;
  /** `streaming` written without a value is `on`. */
  readonly streaming?: "off" | "on" | "parallel";
  /** As written. */
  readonly synchronousCommit?: string;
  readonly twoPhase?: boolean;
}

/** `CREATE SUBSCRIPTION name CONNECTION 'conninfo' PUBLICATION p, … [WITH (…)]`. */
export interface CreateSubscription {
  readonly _tag: "CreateSubscription";
  readonly connection: string;
  readonly name: string;
  readonly parameters?: SubscriptionParameters;
  readonly publications: readonly string[];
}

/** `ALTER SUBSCRIPTION name CONNECTION 'conninfo'`. */
export interface AlterSubscriptionConnection {
  readonly _tag: "AlterSubscriptionConnection";
  readonly connection: string;
  readonly name: string;
}

/** `ALTER SUBSCRIPTION name SET | ADD | DROP PUBLICATION p, … [WITH (refresh, copy_data)]`. */
export interface AlterSubscriptionPublications {
  readonly _tag: "AlterSubscriptionPublications";
  readonly action: "ADD" | "DROP" | "SET";
  readonly copyData?: boolean;
  readonly name: string;
  readonly publications: readonly string[];
  readonly refresh?: boolean;
}

/** `ALTER SUBSCRIPTION name REFRESH PUBLICATION [WITH (copy_data)]`. */
export interface AlterSubscriptionRefresh {
  readonly _tag: "AlterSubscriptionRefresh";
  readonly copyData?: boolean;
  readonly name: string;
}

/** `ALTER SUBSCRIPTION name ENABLE | DISABLE`. */
export interface AlterSubscriptionState {
  readonly _tag: "AlterSubscriptionState";
  readonly enabled: boolean;
  readonly name: string;
}

/** `ALTER SUBSCRIPTION name SET (…)`: `slot_name`, `binary`, `streaming`, `synchronous_commit`, … */
export interface AlterSubscriptionParameters {
  readonly _tag: "AlterSubscriptionParameters";
  readonly name: string;
  readonly parameters: SubscriptionParameters;
}

/** `ALTER SUBSCRIPTION name SKIP (lsn = 'x/y' | NONE)`; `lsn` is `null` for `NONE`. */
export interface AlterSubscriptionSkip {
  readonly _tag: "AlterSubscriptionSkip";
  readonly lsn: string | null;
  readonly name: string;
}

/** `ALTER SUBSCRIPTION name OWNER TO role`. */
export interface AlterSubscriptionOwner {
  readonly _tag: "AlterSubscriptionOwner";
  readonly name: string;
  readonly role: string;
}

/** `ALTER SUBSCRIPTION name RENAME TO new`. */
export interface AlterSubscriptionRename {
  readonly _tag: "AlterSubscriptionRename";
  readonly name: string;
  readonly to: string;
}

export type AlterSubscription =
  | AlterSubscriptionConnection
  | AlterSubscriptionOwner
  | AlterSubscriptionParameters
  | AlterSubscriptionPublications
  | AlterSubscriptionRefresh
  | AlterSubscriptionRename
  | AlterSubscriptionSkip
  | AlterSubscriptionState;

/** `DROP SUBSCRIPTION [IF EXISTS] name [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropSubscription {
  readonly _tag: "DropSubscription";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly name: string;
}

/** PostgreSQL's messages (`parse_subscription_options`), SQLSTATE 42601. */
const messages = {
  boolean: (name: string) => `${name} requires a Boolean value`,
  mutual: (left: string, right: string) => `${left} and ${right} are mutually exclusive options`,
  needsParameter: (name: string) => `${name} requires a parameter`,
  redundant: "conflicting or redundant options",
  slotNone: (option: string, value: string) =>
    `subscription with slot_name = NONE must also set ${option} = ${value}`,
  streaming: 'streaming requires a Boolean value or "parallel"',
  unknown: (name: string) => `unrecognized subscription parameter: ${JSON.stringify(name)}`,
};

type Kind = "boolean" | "slot" | "streaming" | "string";

/** The parameters of `CREATE`, in the order they are written. */
const parameterList: readonly (readonly [string, keyof SubscriptionParameters, Kind])[] = [
  ["connect", "connect", "boolean"],
  ["create_slot", "createSlot", "boolean"],
  ["enabled", "enabled", "boolean"],
  ["slot_name", "slotName", "slot"],
  ["binary", "binary", "boolean"],
  ["copy_data", "copyData", "boolean"],
  ["streaming", "streaming", "streaming"],
  ["synchronous_commit", "synchronousCommit", "string"],
  ["two_phase", "twoPhase", "boolean"],
  ["disable_on_error", "disableOnError", "boolean"],
  ["password_required", "passwordRequired", "boolean"],
  ["run_as_owner", "runAsOwner", "boolean"],
  ["origin", "origin", "string"],
  ["failover", "failover", "boolean"],
];

/** What `ALTER SUBSCRIPTION … SET (…)` accepts (`AlterSubscription`, subscriptioncmds.c). */
const setParameters = new Set([
  "slot_name",
  "binary",
  "streaming",
  "synchronous_commit",
  "two_phase",
  "disable_on_error",
  "password_required",
  "run_as_owner",
  "origin",
  "failover",
]);
const createParameters = new Set(parameterList.map(([name]) => name));

const words = {
  add: keyword("ADD"),
  alter: keyword("ALTER"),
  connection: keyword("CONNECTION"),
  create: keyword("CREATE"),
  disable: keyword("DISABLE"),
  drop: keyword("DROP"),
  enable: keyword("ENABLE"),
  ifExists: phrase("IF EXISTS"),
  ownerTo: phrase("OWNER TO"),
  publication: keyword("PUBLICATION"),
  refresh: keyword("REFRESH"),
  renameTo: phrase("RENAME TO"),
  set: keyword("SET"),
  skip: keyword("SKIP"),
  subscription: keyword("SUBSCRIPTION"),
  with: keyword("WITH"),
};
const equalsSign = operator("=");

/** The value of a parameter: its kind, because only an integer is a Boolean there. */
interface Value {
  readonly kind: "number" | "string" | "word";
  readonly text: string;
}

const takeValue = (names: PostgresNames, state: ReturnType<typeof reader>) =>
  Effect.gen(function* () {
    const quoted = yield* take(state, stringValue);
    if (quoted !== undefined) {
      return { kind: "string", text: quoted.value } satisfies Value;
    }
    const number = yield* take(state, numberValue);
    if (number !== undefined) {
      return { kind: "number", text: number.value } satisfies Value;
    }
    return { kind: "word", text: yield* need(state, names.columnLabel) } satisfies Value;
  });

/** `defGetBoolean`: `true`, `false`, `on`, `off` in any case, or the integers 0 and 1. */
const booleanOf = (value: Value): boolean | undefined => {
  if (value.kind === "number") {
    return value.text === "1" ? true : value.text === "0" ? false : undefined;
  }
  const lower = value.text.toLowerCase();
  return lower === "true" || lower === "on"
    ? true
    : lower === "false" || lower === "off"
      ? false
      : undefined;
};

type Options = { [key: string]: boolean | string | null | undefined };

/** Reads `(name [= value], …)` with the parameters of `allowed` (PostgreSQL names), each once. */
const decodeOptions = (
  names: PostgresNames,
  state: ReturnType<typeof reader>,
  allowed: ReadonlySet<string>,
  extra: ReadonlyMap<string, Kind> = new Map(),
) =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const found: Options = {};
    const kinds = new Map<string, readonly [string, Kind]>([
      ...parameterList.map(([name, key, kind]) => [name, [key, kind]] as const),
      ...[...extra].map(([name, kind]) => [name, [name, kind]] as const),
    ]);
    do {
      const at: Cursor = state.cursor;
      const name = yield* need(state, names.columnLabel);
      const entry = kinds.get(name);
      if (entry === undefined || !(allowed.has(name) || extra.has(name))) {
        return yield* rejectAt(at, messages.unknown(name));
      }
      const [key, kind] = entry;
      // A bare name is the value `true` for a Boolean, `on` for `streaming`; the others need one.
      const value =
        (yield* take(state, equalsSign)) === undefined ? undefined : yield* takeValue(names, state);
      if (Object.hasOwn(found, key)) {
        return yield* rejectAt(at, messages.redundant);
      }
      switch (kind) {
        case "boolean": {
          const flag = value === undefined ? true : booleanOf(value);
          if (flag === undefined) {
            return yield* rejectAt(at, messages.boolean(name));
          }
          found[key] = flag;
          break;
        }
        case "streaming": {
          const lower = value?.text.toLowerCase();
          const mode =
            value === undefined
              ? "on"
              : value.kind !== "number" && lower === "parallel"
                ? "parallel"
                : booleanOf(value) === undefined
                  ? undefined
                  : booleanOf(value)
                    ? "on"
                    : "off";
          if (mode === undefined) {
            return yield* rejectAt(at, messages.streaming);
          }
          found[key] = mode;
          break;
        }
        case "slot":
        case "string": {
          if (value === undefined) {
            return yield* rejectAt(at, messages.needsParameter(name));
          }
          // `NONE`, and the string 'none', mean no slot name; `lsn = NONE` means no LSN.
          found[key] = kind === "slot" && value.text === "none" ? null : value.text;
          break;
        }
      }
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return found;
  });

/** The reason PostgreSQL refuses a combination of `CREATE` parameters (SQLSTATE 42601), if any. */
const subscriptionCombination = (parameters: SubscriptionParameters): string | undefined => {
  const connecting = parameters.connect !== false;
  if (!connecting) {
    if (parameters.enabled === true) {
      return messages.mutual("connect = false", "enabled = true");
    }
    if (parameters.createSlot === true) {
      return messages.mutual("connect = false", "create_slot = true");
    }
    if (parameters.copyData === true) {
      return messages.mutual("connect = false", "copy_data = true");
    }
  }
  if (parameters.slotName === null) {
    if (connecting && parameters.enabled !== false) {
      return parameters.enabled === true
        ? messages.mutual("slot_name = NONE", "enabled = true")
        : messages.slotNone("enabled", "false");
    }
    if (connecting && parameters.createSlot !== false) {
      return parameters.createSlot === true
        ? messages.mutual("slot_name = NONE", "create_slot = true")
        : messages.slotNone("create_slot", "false");
    }
  }
  return undefined;
};

/** The typed parameters of the options read, for the names of `list`. */
const parametersOf = (found: Options): SubscriptionParameters => {
  const result: { -readonly [Key in keyof SubscriptionParameters]: SubscriptionParameters[Key] } =
    {};
  for (const [, key] of parameterList) {
    if (found[key] !== undefined) {
      (result as Record<string, unknown>)[key] = found[key];
    }
  }
  return result;
};

const encodeParameters = (
  value: SubscriptionParameters,
  allowed: ReadonlySet<string>,
): Effect.Effect<string, import("@uncutsql/codec").EncodeError> =>
  Effect.gen(function* () {
    const parts: string[] = [];
    for (const [name, key, kind] of parameterList) {
      const item = value[key];
      if (item === undefined) {
        continue;
      }
      if (!allowed.has(name)) {
        return yield* encodeError(`${name} is not a parameter here`);
      }
      switch (kind) {
        case "boolean":
          if (typeof item !== "boolean") {
            return yield* encodeError(`${name} is a Boolean`);
          }
          parts.push(`${name} = ${item ? "true" : "false"}`);
          break;
        case "streaming":
          if (item !== "off" && item !== "on" && item !== "parallel") {
            return yield* encodeError("streaming is off, on or parallel");
          }
          parts.push(`${name} = ${item}`);
          break;
        case "slot":
          if (item !== null && typeof item !== "string") {
            return yield* encodeError("slot_name is a name or NONE");
          }
          parts.push(`${name} = ${item === null ? "NONE" : yield* stringValue.encode(item)}`);
          break;
        case "string":
          if (typeof item !== "string") {
            return yield* encodeError(`${name} is a string`);
          }
          parts.push(`${name} = ${yield* stringValue.encode(item)}`);
          break;
      }
    }
    if (parts.length === 0) {
      return yield* encodeError("A subscription's parameters are omitted when empty");
    }
    return `(${parts.join(", ")})`;
  });

const decodeNames = (names: PostgresNames, state: ReturnType<typeof reader>) =>
  Effect.gen(function* () {
    const listed: string[] = [];
    do {
      listed.push(yield* need(state, names.columnId));
    } while ((yield* take(state, comma)) !== undefined);
    return listed;
  });

const encodeNames = (names: PostgresNames, listed: readonly string[], what: string) =>
  Effect.gen(function* () {
    if (listed.length === 0) {
      return yield* encodeError(`${what} names at least one publication`);
    }
    const written: string[] = [];
    for (const item of listed) {
      written.push(yield* names.columnId.encode(item));
    }
    return written.join(", ");
  });

const refreshOptions = new Map<string, Kind>([
  ["refresh", "boolean"],
  ["copy_data", "boolean"],
]);

/** Builds `CREATE SUBSCRIPTION`. */
export const createSubscriptionRule = (names: PostgresNames): Codec<CreateSubscription> =>
  located(
    "CreateSubscription",
    make<CreateSubscription>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.subscription)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE SUBSCRIPTION"));
          }
          const name = yield* need(state, names.columnId);
          yield* need(state, words.connection);
          const connection = yield* need(state, stringValue);
          yield* need(state, words.publication);
          const publications = yield* decodeNames(names, state);
          let parameters: SubscriptionParameters | undefined;
          if ((yield* take(state, words.with)) !== undefined) {
            const at: Cursor = state.cursor;
            parameters = parametersOf(yield* decodeOptions(names, state, createParameters));
            const problem = subscriptionCombination(parameters);
            if (problem !== undefined) {
              return yield* rejectAt(at, problem);
            }
          }
          return finish(state, {
            _tag: "CreateSubscription" as const,
            connection,
            name,
            ...(parameters === undefined ? {} : { parameters }),
            publications,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.parameters !== undefined) {
            const problem = subscriptionCombination(value.parameters);
            if (problem !== undefined) {
              return yield* encodeError(problem);
            }
          }
          const parts = [
            `CREATE SUBSCRIPTION ${yield* names.columnId.encode(value.name)} CONNECTION ${yield* stringValue.encode(value.connection)} PUBLICATION ${yield* encodeNames(names, value.publications, "CREATE SUBSCRIPTION")}`,
          ];
          if (value.parameters !== undefined) {
            parts.push(`WITH ${yield* encodeParameters(value.parameters, createParameters)}`);
          }
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER SUBSCRIPTION`. */
export const alterSubscriptionRule = (names: PostgresNames): Codec<AlterSubscription> =>
  located(
    "AlterSubscription",
    make<AlterSubscription>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.subscription)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER SUBSCRIPTION"));
          }
          const name = yield* need(state, names.columnId);
          const publications = (action: "ADD" | "DROP" | "SET") =>
            Effect.gen(function* () {
              yield* need(state, words.publication);
              const listed = yield* decodeNames(names, state);
              let found: Options = {};
              if ((yield* take(state, words.with)) !== undefined) {
                found = yield* decodeOptions(names, state, new Set(), refreshOptions);
              }
              return finish(state, {
                _tag: "AlterSubscriptionPublications" as const,
                action,
                ...(found["copy_data"] === undefined
                  ? {}
                  : { copyData: found["copy_data"] as boolean }),
                name,
                publications: listed,
                ...(found["refresh"] === undefined ? {} : { refresh: found["refresh"] as boolean }),
              });
            });
          if ((yield* take(state, words.connection)) !== undefined) {
            const connection = yield* need(state, stringValue);
            return finish(state, {
              _tag: "AlterSubscriptionConnection" as const,
              connection,
              name,
            });
          }
          if ((yield* take(state, words.add)) !== undefined) {
            return yield* publications("ADD");
          }
          if ((yield* take(state, words.drop)) !== undefined) {
            return yield* publications("DROP");
          }
          if ((yield* take(state, words.set)) !== undefined) {
            if (yield* peek(state, openParen)) {
              const parameters = parametersOf(yield* decodeOptions(names, state, setParameters));
              return finish(state, {
                _tag: "AlterSubscriptionParameters" as const,
                name,
                parameters,
              });
            }
            return yield* publications("SET");
          }
          if ((yield* take(state, words.refresh)) !== undefined) {
            yield* need(state, words.publication);
            let copyData: boolean | undefined;
            if ((yield* take(state, words.with)) !== undefined) {
              const found = yield* decodeOptions(
                names,
                state,
                new Set(),
                new Map([["copy_data", "boolean"]]),
              );
              copyData = found["copy_data"] as boolean | undefined;
            }
            return finish(state, {
              _tag: "AlterSubscriptionRefresh" as const,
              ...(copyData === undefined ? {} : { copyData }),
              name,
            });
          }
          for (const [word, enabled] of [
            [words.enable, true],
            [words.disable, false],
          ] as const) {
            if ((yield* take(state, word)) !== undefined) {
              return finish(state, { _tag: "AlterSubscriptionState" as const, enabled, name });
            }
          }
          if ((yield* take(state, words.skip)) !== undefined) {
            const found = yield* decodeOptions(names, state, new Set(), new Map([["lsn", "slot"]]));
            // `lsn` is required: the only parameter SKIP reads.
            return finish(state, {
              _tag: "AlterSubscriptionSkip" as const,
              lsn: found["lsn"] as string | null,
              name,
            });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterSubscriptionOwner" as const, name, role });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterSubscriptionRename" as const,
              name,
              to: yield* need(state, names.columnId),
            });
          }
          return yield* rejectAt(
            state.cursor,
            "CONNECTION, SET, ADD, DROP, REFRESH, ENABLE, DISABLE, SKIP, OWNER TO or RENAME TO",
          );
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER SUBSCRIPTION ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterSubscriptionConnection":
              return `${head} CONNECTION ${yield* stringValue.encode(value.connection)}`;
            case "AlterSubscriptionPublications": {
              if (!["ADD", "DROP", "SET"].includes(value.action)) {
                return yield* encodeError(
                  "A subscription's publications change is ADD, SET or DROP",
                );
              }
              const options: string[] = [];
              if (value.refresh !== undefined) {
                options.push(`refresh = ${value.refresh ? "true" : "false"}`);
              }
              if (value.copyData !== undefined) {
                options.push(`copy_data = ${value.copyData ? "true" : "false"}`);
              }
              return `${head} ${value.action} PUBLICATION ${yield* encodeNames(names, value.publications, "ALTER SUBSCRIPTION")}${options.length === 0 ? "" : ` WITH (${options.join(", ")})`}`;
            }
            case "AlterSubscriptionRefresh":
              return `${head} REFRESH PUBLICATION${value.copyData === undefined ? "" : ` WITH (copy_data = ${value.copyData ? "true" : "false"})`}`;
            case "AlterSubscriptionState":
              return `${head} ${value.enabled ? "ENABLE" : "DISABLE"}`;
            case "AlterSubscriptionParameters":
              return `${head} SET ${yield* encodeParameters(value.parameters, setParameters)}`;
            case "AlterSubscriptionSkip":
              return `${head} SKIP (lsn = ${value.lsn === null ? "NONE" : yield* stringValue.encode(value.lsn)})`;
            case "AlterSubscriptionOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterSubscriptionRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
          }
        }),
    }),
  );

/** Builds `DROP SUBSCRIPTION`. */
export const dropSubscriptionRule = (names: PostgresNames): Codec<DropSubscription> =>
  located(
    "DropSubscription",
    make<DropSubscription>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.subscription)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP SUBSCRIPTION"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropSubscription" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A subscription drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A subscription drop's cascade flag is true when present");
          }
          return `DROP SUBSCRIPTION ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
