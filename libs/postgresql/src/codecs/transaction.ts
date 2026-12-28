// Transactions, savepoints, two-phase commit and `SET CONSTRAINTS` (ADR 0075 Decisions 3 and 4), as
// PostgreSQL 18's `TransactionStmt`, `ConstraintsSetStmt` and the transaction forms of
// `VariableSetStmt`. Noise words and synonyms are dropped from the canonical text.
import { Effect } from "effect";

import { encodeError, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError } from "@uncutsql/codec";

import {
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  flag,
  isFlag,
  need,
  needString,
  nonEmpty,
  peek,
  phrase,
  statementCodec,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { assigns } from "./settings.ts";

const isolationLevels = [
  "ISOLATION LEVEL READ COMMITTED",
  "ISOLATION LEVEL READ UNCOMMITTED",
  "ISOLATION LEVEL REPEATABLE READ",
  "ISOLATION LEVEL SERIALIZABLE",
] as const;

const modes = [
  ...isolationLevels,
  "DEFERRABLE",
  "NOT DEFERRABLE",
  "READ ONLY",
  "READ WRITE",
] as const;

/** One `transaction_mode_item`, as its canonical text. */
export type TransactionMode = (typeof modes)[number];

/** `BEGIN` and `START TRANSACTION`. */
export interface Begin {
  readonly _tag: "Begin";
  /** At least one mode when present, in written order. */
  readonly modes?: readonly TransactionMode[];
}

/** `COMMIT` and `END`. */
export interface Commit {
  readonly _tag: "Commit";
  readonly chain?: true;
}

/** `ROLLBACK` and `ABORT`, or `ROLLBACK TO [SAVEPOINT] name`. */
export type Rollback = { readonly _tag: "Rollback" } & (
  | { readonly chain?: true; readonly to?: never }
  | { readonly chain?: never; readonly to: string }
);

/** `SAVEPOINT name`. */
export interface Savepoint {
  readonly _tag: "Savepoint";
  readonly name: string;
}

/** `RELEASE [SAVEPOINT] name`. */
export interface Release {
  readonly _tag: "Release";
  readonly name: string;
}

/** `SET TRANSACTION modes` or `SET TRANSACTION SNAPSHOT 'id'`. */
export type SetTransaction = { readonly _tag: "SetTransaction" } & (
  | { readonly modes: readonly TransactionMode[]; readonly snapshot?: never }
  | { readonly modes?: never; readonly snapshot: string }
);

/** `SET [LOCAL] SESSION CHARACTERISTICS AS TRANSACTION modes`. */
export interface SetSessionCharacteristics {
  readonly _tag: "SetSessionCharacteristics";
  /** `SET LOCAL`: the defaults last until the transaction ends. */
  readonly local?: true;
  readonly modes: readonly TransactionMode[];
}

/** `SET CONSTRAINTS { ALL | [schema.]name, … } { DEFERRED | IMMEDIATE }`. */
export interface SetConstraints {
  readonly _tag: "SetConstraints";
  /** At least one name when not `ALL`. */
  readonly constraints: "ALL" | readonly QualifiedName[];
  readonly mode: "DEFERRED" | "IMMEDIATE";
}

/** `PREPARE TRANSACTION 'gid'`. */
export interface PrepareTransaction {
  readonly _tag: "PrepareTransaction";
  readonly gid: string;
}

/** `COMMIT PREPARED 'gid'`. */
export interface CommitPrepared {
  readonly _tag: "CommitPrepared";
  readonly gid: string;
}

/** `ROLLBACK PREPARED 'gid'`. */
export interface RollbackPrepared {
  readonly _tag: "RollbackPrepared";
  readonly gid: string;
}

export type CommitStatement = Commit | CommitPrepared;
export type RollbackStatement = Rollback | RollbackPrepared;
export type SetTransactionStatement = SetConstraints | SetSessionCharacteristics | SetTransaction;

const words = {
  abort: keyword("ABORT"),
  all: keyword("ALL"),
  andChain: phrase("AND CHAIN"),
  andNoChain: phrase("AND NO CHAIN"),
  begin: keyword("BEGIN"),
  commit: keyword("COMMIT"),
  constraints: keyword("CONSTRAINTS"),
  deferred: keyword("DEFERRED"),
  end: keyword("END"),
  immediate: keyword("IMMEDIATE"),
  local: keyword("LOCAL"),
  prepare: phrase("PREPARE TRANSACTION"),
  prepared: keyword("PREPARED"),
  release: keyword("RELEASE"),
  rollback: keyword("ROLLBACK"),
  savepoint: keyword("SAVEPOINT"),
  session: keyword("SESSION"),
  sessionCharacteristics: phrase("SESSION CHARACTERISTICS"),
  set: keyword("SET"),
  snapshot: keyword("SNAPSHOT"),
  start: keyword("START"),
  to: keyword("TO"),
  transaction: keyword("TRANSACTION"),
  work: keyword("WORK"),
};

/** Each mode with the reader of its words. */
const modeReaders = modes.map((mode) => [mode, phrase(mode)] as const);

const takeMode = (state: Reader) =>
  Effect.gen(function* () {
    for (const [mode, codec] of modeReaders) {
      if ((yield* take(state, codec)) !== undefined) {
        return mode;
      }
    }
    return undefined;
  });

const needMode = (state: Reader) =>
  Effect.gen(function* () {
    return (yield* takeMode(state)) ?? (yield* rejectAt(state.cursor, "a transaction mode"));
  });

/** PostgreSQL's `transaction_mode_list_or_empty`: modes separated by commas or spaces. */
const takeModes = (state: Reader) =>
  Effect.gen(function* () {
    const found: TransactionMode[] = [];
    let mode = yield* takeMode(state);
    while (mode !== undefined) {
      found.push(mode);
      mode =
        (yield* take(state, comma)) === undefined ? yield* takeMode(state) : yield* needMode(state);
    }
    return found;
  });

const needModes = (state: Reader, expected: string) =>
  Effect.gen(function* () {
    const found = yield* takeModes(state);
    return found.length === 0 ? yield* rejectAt(state.cursor, expected) : found;
  });

const encodeModes = (value: unknown): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const found = yield* nonEmpty(value as readonly TransactionMode[], "transaction mode");
    const unknown = found.find((mode) => !modes.includes(mode));
    return unknown === undefined
      ? found.join(", ")
      : yield* encodeError(`Unknown transaction mode ${String(unknown)}`);
  });

const encodeChain = (keyword: string, chain: unknown): Effect.Effect<string, EncodeError> =>
  isFlag(chain)
    ? Effect.succeed(chain === true ? `${keyword} AND CHAIN` : keyword)
    : encodeError("chain is true or absent");

const encodeString = (value: string): Effect.Effect<string, EncodeError> =>
  stringValue.encode(value);

const unknownTag = (value: unknown) =>
  encodeError(`Unknown transaction statement ${String((value as { _tag?: unknown })._tag)}`);

/** Takes the optional `WORK` or `TRANSACTION` noise word. */
const skipNoise = (state: Reader) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.work)) === undefined) {
      yield* take(state, words.transaction);
    }
  });

/** Takes `AND [NO] CHAIN`: `true` for `AND CHAIN`. */
const takeChain = (state: Reader) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.andNoChain)) !== undefined) {
      return false;
    }
    return (yield* take(state, words.andChain)) !== undefined;
  });

/** `BEGIN [WORK | TRANSACTION] [modes]` and `START TRANSACTION [modes]`. */
export const beginRule = (): Codec<Begin> =>
  statementCodec<Begin>(
    (state, cursor) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.begin)) !== undefined) {
          yield* skipNoise(state);
        } else if ((yield* take(state, words.start)) !== undefined) {
          yield* need(state, words.transaction);
        } else {
          return yield* Effect.fail(parseError(cursor, "BEGIN"));
        }
        const found = yield* takeModes(state);
        return { _tag: "Begin", ...(found.length === 0 ? {} : { modes: found }) };
      }),
    (value) =>
      value._tag !== "Begin"
        ? unknownTag(value)
        : value.modes === undefined
          ? Effect.succeed("BEGIN")
          : Effect.map(encodeModes(value.modes), (found) => `BEGIN ${found}`),
  );

/** `COMMIT`, `END` and `COMMIT PREPARED`. */
export const commitRule = (): Codec<CommitStatement> =>
  statementCodec<CommitStatement>(
    (state, cursor) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.commit)) !== undefined) {
          if ((yield* take(state, words.prepared)) !== undefined) {
            return { _tag: "CommitPrepared", gid: yield* needString(state) };
          }
        } else if ((yield* take(state, words.end)) === undefined) {
          return yield* Effect.fail(parseError(cursor, "COMMIT"));
        }
        yield* skipNoise(state);
        return { _tag: "Commit", ...flag("chain", yield* takeChain(state)) };
      }),
    (value) => {
      switch (value._tag) {
        case "Commit":
          return encodeChain("COMMIT", value.chain);
        case "CommitPrepared":
          return Effect.map(encodeString(value.gid), (gid) => `COMMIT PREPARED ${gid}`);
        default:
          return unknownTag(value);
      }
    },
  );

/**
 * Takes the savepoint name after an optional `SAVEPOINT`, which is itself the name when nothing
 * that can be one follows it.
 */
const savepointName = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const start = state.cursor;
    const read = state.nodes.length;
    if ((yield* take(state, words.savepoint)) !== undefined) {
      const name = yield* take(state, names.columnId);
      if (name !== undefined) {
        return name.value;
      }
      state.cursor = start;
      state.nodes.length = read;
    }
    return yield* need(state, names.columnId);
  });

/** `ROLLBACK`, `ABORT`, `ROLLBACK TO` and `ROLLBACK PREPARED`. */
export const rollbackRule = (names: PostgresNames): Codec<RollbackStatement> =>
  statementCodec<RollbackStatement>(
    (state, cursor) =>
      Effect.gen(function* () {
        const rollback = (yield* take(state, words.rollback)) !== undefined;
        if (!rollback && (yield* take(state, words.abort)) === undefined) {
          return yield* Effect.fail(parseError(cursor, "ROLLBACK"));
        }
        if (rollback && (yield* take(state, words.prepared)) !== undefined) {
          return { _tag: "RollbackPrepared", gid: yield* needString(state) };
        }
        yield* skipNoise(state);
        if (rollback && (yield* take(state, words.to)) !== undefined) {
          return { _tag: "Rollback", to: yield* savepointName(names, state) };
        }
        return { _tag: "Rollback", ...flag("chain", yield* takeChain(state)) };
      }),
    (value) =>
      Effect.gen(function* () {
        switch (value._tag) {
          case "Rollback":
            if (value.to === undefined) {
              return yield* encodeChain("ROLLBACK", value.chain);
            }
            return (value.chain as unknown) === undefined
              ? `ROLLBACK TO ${yield* names.columnId.encode(value.to)}`
              : yield* encodeError("ROLLBACK TO takes no chain");
          case "RollbackPrepared":
            return `ROLLBACK PREPARED ${yield* encodeString(value.gid)}`;
          default:
            return yield* unknownTag(value);
        }
      }),
  );

/** `SAVEPOINT name`. */
export const savepointRule = (names: PostgresNames): Codec<Savepoint> =>
  statementCodec<Savepoint>(
    (state) =>
      Effect.gen(function* () {
        yield* need(state, words.savepoint);
        return { _tag: "Savepoint", name: yield* need(state, names.columnId) };
      }),
    (value) =>
      value._tag === "Savepoint"
        ? Effect.map(names.columnId.encode(value.name), (name) => `SAVEPOINT ${name}`)
        : unknownTag(value),
  );

/** `RELEASE [SAVEPOINT] name`. */
export const releaseRule = (names: PostgresNames): Codec<Release> =>
  statementCodec<Release>(
    (state) =>
      Effect.gen(function* () {
        yield* need(state, words.release);
        return { _tag: "Release", name: yield* savepointName(names, state) };
      }),
    (value) =>
      value._tag === "Release"
        ? Effect.map(names.columnId.encode(value.name), (name) => `RELEASE ${name}`)
        : unknownTag(value),
  );

/** `PREPARE TRANSACTION 'gid'`. Without a string, `PREPARE` names a prepared statement. */
export const prepareTransactionRule = (): Codec<PrepareTransaction> =>
  statementCodec<PrepareTransaction>(
    (state, cursor) =>
      Effect.gen(function* () {
        if (
          (yield* take(state, words.prepare)) === undefined ||
          !(yield* peek(state, stringValue))
        ) {
          return yield* Effect.fail(parseError(cursor, "PREPARE TRANSACTION"));
        }
        return { _tag: "PrepareTransaction", gid: yield* needString(state) };
      }),
    (value) =>
      value._tag === "PrepareTransaction"
        ? Effect.map(encodeString(value.gid), (gid) => `PREPARE TRANSACTION ${gid}`)
        : unknownTag(value),
  );

/**
 * `SET TRANSACTION`, `SET SESSION CHARACTERISTICS` and `SET CONSTRAINTS`. Another `SET` fails
 * uncommitted, for the next rule.
 */
export const setTransactionRule = (names: PostgresNames): Codec<SetTransactionStatement> => {
  const decodeConstraints = (state: Reader) =>
    Effect.gen(function* () {
      let constraints: "ALL" | QualifiedName[] = "ALL";
      if ((yield* take(state, words.all)) === undefined) {
        constraints = [];
        do {
          constraints.push(yield* decodeQualifiedName(names, state));
        } while ((yield* take(state, comma)) !== undefined);
      }
      if ((yield* take(state, words.deferred)) !== undefined) {
        return { _tag: "SetConstraints" as const, constraints, mode: "DEFERRED" as const };
      }
      if ((yield* take(state, words.immediate)) === undefined) {
        return yield* rejectAt(state.cursor, "DEFERRED or IMMEDIATE");
      }
      return { _tag: "SetConstraints" as const, constraints, mode: "IMMEDIATE" as const };
    });
  return statementCodec<SetTransactionStatement>(
    (state, cursor) =>
      Effect.gen(function* () {
        const other = Effect.fail(parseError(cursor, "SET TRANSACTION"));
        if ((yield* take(state, words.set)) === undefined) {
          return yield* other;
        }
        // `SET CONSTRAINTS` takes no scope, and `constraints` is also a parameter name.
        if ((yield* take(state, words.constraints)) !== undefined) {
          return (yield* assigns(state)) ? yield* other : yield* decodeConstraints(state);
        }
        const local = (yield* take(state, words.local)) !== undefined;
        // `SESSION` is the scope unless it starts `SESSION CHARACTERISTICS`.
        if (!local && !(yield* peek(state, words.sessionCharacteristics))) {
          yield* take(state, words.session);
        }
        if ((yield* take(state, words.sessionCharacteristics)) !== undefined) {
          yield* need(state, phrase("AS TRANSACTION"));
          const found = yield* needModes(state, "a transaction mode");
          return { _tag: "SetSessionCharacteristics", ...flag("local", local), modes: found };
        }
        if ((yield* take(state, words.transaction)) === undefined || (yield* assigns(state))) {
          return yield* other;
        }
        const snapshotAt = state.cursor;
        if ((yield* take(state, words.snapshot)) !== undefined) {
          if (local) {
            return yield* rejectAt(
              snapshotAt,
              "modes (SET LOCAL TRANSACTION SNAPSHOT is not implemented)",
            );
          }
          return { _tag: "SetTransaction", snapshot: yield* needString(state) };
        }
        const found = yield* needModes(state, "a transaction mode or SNAPSHOT");
        return { _tag: "SetTransaction", modes: found };
      }),
    (value) =>
      Effect.gen(function* () {
        switch (value._tag) {
          case "SetTransaction":
            if (value.snapshot === undefined) {
              return `SET TRANSACTION ${yield* encodeModes(value.modes)}`;
            }
            return (value.modes as unknown) === undefined
              ? `SET TRANSACTION SNAPSHOT ${yield* encodeString(value.snapshot)}`
              : yield* encodeError("SET TRANSACTION takes modes or a snapshot");
          case "SetSessionCharacteristics": {
            if (!isFlag(value.local)) {
              return yield* encodeError("local is true or absent");
            }
            const scope = value.local === true ? "LOCAL " : "";
            return `SET ${scope}SESSION CHARACTERISTICS AS TRANSACTION ${yield* encodeModes(value.modes)}`;
          }
          case "SetConstraints": {
            if (value.mode !== "DEFERRED" && value.mode !== "IMMEDIATE") {
              return yield* encodeError("Expected DEFERRED or IMMEDIATE");
            }
            const constraints =
              value.constraints === "ALL"
                ? "ALL"
                : (yield* Effect.forEach(yield* nonEmpty(value.constraints, "constraint"), (item) =>
                    encodeQualifiedName(names, item),
                  )).join(", ");
            return `SET CONSTRAINTS ${constraints} ${value.mode}`;
          }
          default:
            return yield* unknownTag(value);
        }
      }),
  );
};
