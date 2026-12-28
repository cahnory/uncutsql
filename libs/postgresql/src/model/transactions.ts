// The transaction state of each document (ADR 0075 Decisions 3 and 4, planner decisions T1, T2
// and T9). Whether a transaction is open, which savepoints exist, what a rollback undoes, which
// gids are held and the
// modes depend only on the statements, so they are read from them. Each document starts with no
// transaction and the session's default modes.
import type { Cluster, Reindex } from "../codecs/maintenance.ts";
import type { Statement } from "../codecs/schema.ts";
import type { TransactionMode } from "../codecs/transaction.ts";
import { statementLocation } from "../documents.ts";
import { maintenanceOptionRefusal } from "./maintenance.ts";
import { selectIntoTable } from "./query-result-types.ts";
import { transactionModes } from "./role-settings.ts";
import { isDiscardAll, settingEffects } from "./setting-changes.ts";
import { parseBoolean } from "./setting-values.ts";

/** The modes of a transaction, or the session's defaults for the next ones. */
interface Modes {
  readonly deferrable: boolean;
  readonly isolation: string;
  readonly readOnly: boolean;
}

const startModes: Modes = {
  deferrable: false,
  isolation: "ISOLATION LEVEL READ COMMITTED",
  readOnly: false,
};

const withMode = (modes: Modes, mode: TransactionMode): Modes =>
  mode === "READ ONLY" || mode === "READ WRITE"
    ? { ...modes, readOnly: mode === "READ ONLY" }
    : mode === "DEFERRABLE" || mode === "NOT DEFERRABLE"
      ? { ...modes, deferrable: mode === "DEFERRABLE" }
      : { ...modes, isolation: mode };

/** The mode that giving a parameter of `prefix` a value sets; `value` is valid or absent. */
const modeOf = (name: string, value: string | undefined): TransactionMode => {
  if (name.endsWith("_isolation")) {
    return `ISOLATION LEVEL ${(value ?? "read committed").toUpperCase()}` as TransactionMode;
  }
  const on = value !== undefined && parseBoolean(value) === true;
  if (name.endsWith("_read_only")) {
    return on ? "READ ONLY" : "READ WRITE";
  }
  return on ? "DEFERRABLE" : "NOT DEFERRABLE";
};

/** The parameters after `transaction_`: `isolation`, `read_only` and `deferrable`. */
const parameters = [...transactionModes].map((name) => name.slice("transaction_".length));

/**
 * The modes that the setting changes of `statement` give the parameters of `prefix`:
 * `default_transaction_`, the session defaults of later transactions of the document, or
 * `transaction_`, those of the open one. `SET LOCAL` of a default ends with the current
 * transaction, whose modes the defaults do not change. `RESET ALL` leaves `transaction_*`.
 */
const changedModes = (
  statement: Statement,
  prefix: "default_transaction_" | "transaction_",
): readonly TransactionMode[] => {
  const defaults = prefix === "default_transaction_";
  return settingEffects(statement).changes.flatMap(({ local, name, value }) => {
    if (defaults && local) {
      return [];
    }
    if (name === null) {
      return defaults ? parameters.map((suffix) => modeOf(prefix + suffix, undefined)) : [];
    }
    // A value that is not known is refused.
    const mode = name.startsWith(prefix) && name.slice(prefix.length);
    return mode && parameters.includes(mode) && value !== null ? [modeOf(name, value)] : [];
  });
};

/**
 * The session defaults that `statement` sets: `SET SESSION CHARACTERISTICS`, `SET`, `RESET` or
 * `set_config` of `default_transaction_*`. The one entry point for what sets them.
 */
const defaultModes = (statement: Statement): readonly TransactionMode[] =>
  changedModes(statement, "default_transaction_");

/** The modes `statement` sets on the open transaction: `SET TRANSACTION` or `transaction_*`. */
const openModes = (statement: Statement): readonly TransactionMode[] =>
  statement._tag === "SetTransaction"
    ? (statement.modes ?? [])
    : changedModes(statement, "transaction_");

/**
 * Whether PostgreSQL takes the transaction's snapshot for `statement`, which makes it a query for
 * `SET TRANSACTION` (`PlannedStmtRequiresSnapshot`). `DECLARE EXTERNAL` does not run.
 */
const takesSnapshot = (statement: Statement): boolean => {
  switch (statement._tag) {
    case "Begin":
    case "Checkpoint":
    case "Commit":
    case "CommitPrepared":
    case "Fetch":
    case "Listen":
    case "LockTable":
    case "Notify":
    case "PrepareTransaction":
    case "Release":
    case "ResetAllSettings":
    case "ResetRole":
    case "ResetSessionAuthorization":
    case "ResetSetting":
    case "Rollback":
    case "RollbackPrepared":
    case "Savepoint":
    case "SetConstraints":
    case "SetRole":
    case "SetSessionAuthorization":
    case "SetSessionCharacteristics":
    case "SetSetting":
    case "SetTransaction":
    case "ShowAllSettings":
    case "ShowSetting":
    case "Unlisten":
      return false;
    default:
      return !statement._tag.startsWith("DeclareExternal");
  }
};

/**
 * Applies one mode of `SET TRANSACTION` to an open transaction; the message of PostgreSQL's
 * refusal, with the modes unchanged, when it gives one (`variable.c`).
 */
const setMode = (
  modes: Modes,
  mode: TransactionMode,
  { nested, queried }: { readonly nested: boolean; readonly queried: boolean },
): Modes | string => {
  const next = withMode(modes, mode);
  if (mode === "READ WRITE" && modes.readOnly) {
    if (nested) {
      return "cannot set transaction read-write mode inside a read-only transaction";
    }
    return queried ? "transaction read-write mode must be set before any query" : next;
  }
  if (next.isolation !== modes.isolation) {
    if (queried) {
      return "SET TRANSACTION ISOLATION LEVEL must be called before any query";
    }
    return nested ? "SET TRANSACTION ISOLATION LEVEL must not be called in a subtransaction" : next;
  }
  if (mode === "DEFERRABLE" || mode === "NOT DEFERRABLE") {
    if (nested) {
      return "SET TRANSACTION [NOT] DEFERRABLE cannot be called within a subtransaction";
    }
    return queried ? "SET TRANSACTION [NOT] DEFERRABLE must be called before any query" : next;
  }
  return next;
};

/** The transaction state at one statement. */
export interface TransactionPosition {
  /** The `PREPARE TRANSACTION` whose held state this `COMMIT PREPARED` applies. */
  readonly applies?: number;
  /**
   * The `COMMIT PREPARED` that applies this statement: one of the transaction it commits, or the
   * `PREPARE TRANSACTION` itself, whose reached state the walk then holds.
   */
  readonly committedBy?: number;
  /** Whether a transaction is open before the statement. */
  readonly open: boolean;
  /** Whether the statement runs in a read-only transaction, its own one outside a block. */
  readonly readOnly: boolean;
  /** Why a two-phase statement is refused, for a reason the statements alone give. */
  readonly refused?: {
    readonly code: "IncompatibleChange" | "OpaqueStatement";
    readonly message: string;
  };
  /** Why PostgreSQL refuses the modes of a `SET TRANSACTION` or `transaction_*` (25001). */
  readonly refusedModes?: string;
  /** Whether a later statement of the document restores the state found after this one. */
  readonly saved: boolean;
  /**
   * The position of the `BEGIN`, `AND CHAIN` or `SAVEPOINT` that started the current subtransaction
   * before the statement, absent outside a block. What follows it and is not rolled back is the work
   * of that subtransaction, released savepoints included.
   */
  readonly since?: number;
  /**
   * The position of the start or savepoint that a `ROLLBACK`, `ROLLBACK TO` or `RELEASE` reaches;
   * the start is a `BEGIN` or an `AND CHAIN`.
   */
  readonly target?: number;
  /** Whether a later rollback of the document undoes the statement. */
  readonly undone: boolean;
  /** Why the statement matches no transaction or savepoint, in PostgreSQL's words. */
  readonly unmatched?: string;
}

/**
 * The statements that change no structure: data, session and transaction ones (planner decision
 * T11). `SELECT … INTO`, which creates a table, is structural.
 */
const nonStructural: ReadonlySet<Statement["_tag"]> = new Set([
  "Analyze",
  "Begin",
  // `CALL` and `DO` are refused, and change nothing in replay.
  "Call",
  "Checkpoint",
  "CloseAllCursors",
  "CloseCursor",
  "Commit",
  "CommitPrepared",
  "CopyFrom",
  "CopyTo",
  "Deallocate",
  "DeallocateAll",
  "DeclareCursor",
  "Delete",
  "Discard",
  "Do",
  "Execute",
  "Fetch",
  "Insert",
  "Listen",
  "Load",
  "LockTable",
  "Merge",
  "Notify",
  "Prepare",
  "PrepareTransaction",
  "RefreshMaterializedView",
  "Release",
  "ResetAllSettings",
  "ResetRole",
  "ResetSessionAuthorization",
  "ResetSetting",
  "Rollback",
  "RollbackPrepared",
  "Savepoint",
  "SequencePositionCopy",
  "SetConstraints",
  "SetRole",
  "SetSessionAuthorization",
  "SetSessionCharacteristics",
  "SetSetting",
  "SetTransaction",
  "ShowAllSettings",
  "ShowSetting",
  "Truncate",
  "Unlisten",
  "Update",
  "Vacuum",
]);

const isStructural = (statement: Statement): boolean => {
  switch (statement._tag) {
    // Only `ANALYZE` runs the statement.
    case "Explain":
      return statement.options?.analyze === true && isStructural(statement.statement as Statement);
    case "QueryStatement":
      return selectIntoTable(statement) !== undefined;
    // `CLUSTER … USING` and `REINDEX (TABLESPACE …)` change a property of the model (M6).
    case "Cluster":
      return statement.index !== undefined;
    case "Reindex":
      return statement.tablespace !== undefined;
    default:
      return !nonStructural.has(statement._tag);
  }
};

/** The statements that only move the transaction: they have nothing to hold. */
const transactionControl: ReadonlySet<Statement["_tag"]> = new Set([
  "Begin",
  "Commit",
  "CommitPrepared",
  "PrepareTransaction",
  "Release",
  "Rollback",
  "RollbackPrepared",
  "Savepoint",
  "SetSessionCharacteristics",
  "SetTransaction",
]);

/** A transaction prepared under a gid: its `PREPARE TRANSACTION` and what it did. */
interface Hold {
  readonly prepare: number;
  readonly statements: readonly number[];
}

/** An open transaction (no name) or savepoint, with what a rollback to it gives back. */
interface Frame {
  readonly at: number;
  readonly defaults: Modes;
  readonly name?: string;
  /** `RELEASE` gives it back too: a subtransaction ends with its parent's read-only state. */
  readonly readOnly: boolean;
}

const none = "there is no transaction in progress";

/** PostgreSQL's refusal of a statement it runs only inside a transaction block (25P01). */
const onlyInBlocks = (what: string) => `${what} can only be used in transaction blocks`;

export const transactionsOf = (
  statements: readonly Statement[],
): readonly TransactionPosition[] => {
  const found: { -readonly [K in keyof TransactionPosition]: TransactionPosition[K] }[] = [];
  let document: number | undefined;
  let frames: Frame[] = [];
  let defaults = startModes;
  // The modes of the open transaction, and whether it has taken its snapshot.
  let modes = startModes;
  let queried = false;
  // The prepared transactions by gid, and the positions that changed the structure.
  let holds = new Map<string, Hold>();
  const changes = new Set<number>();
  // The document's `LISTEN` statements.
  let listens: number[] = [];
  /**
   * Whether `PREPARE TRANSACTION` refuses the statement at `held` (planner decision M9 of PGS-06).
   * PostgreSQL ignores `UNLISTEN` in a session that never listened (`Async_Unlisten`).
   */
  const notifies = (held: number) => {
    const tag = statements[held]!._tag;
    return (
      tag === "Listen" ||
      tag === "Notify" ||
      (tag === "Unlisten" && listens.some((listen) => listen < held && !found[listen]!.undone))
    );
  };
  for (const [position, statement] of statements.entries()) {
    const own = statementLocation(statements, position).document ?? 0;
    if (own !== document) {
      document = own;
      frames = [];
      defaults = startModes;
      holds = new Map();
      listens = [];
    }
    const open = frames.length > 0;
    const at: (typeof found)[number] = {
      open,
      readOnly: open ? modes.readOnly : defaults.readOnly,
      saved: false,
      ...(open ? { since: frames.at(-1)!.at } : {}),
      undone: false,
    };
    found.push(at);
    if (statement._tag === "Listen") {
      listens.push(position);
    }
    if (isStructural(statement)) {
      changes.add(position);
    }
    if (!(open && isDiscardAll(statement))) {
      defaults = defaultModes(statement).reduce(withMode, defaults);
    }
    if (open && takesSnapshot(statement)) {
      queried = true;
    }
    /** Starts a transaction at this statement, with the current modes. */
    const start = () => {
      queried = false;
      frames = [{ at: position, defaults, readOnly: modes.readOnly }];
    };
    /** Reaches the start or savepoint `frame`; a rollback to it undoes what follows it. */
    const reach = (frame: Frame, rollback: boolean) => {
      at.target = frame.at;
      if (rollback) {
        found[frame.at]!.saved = true;
        for (let undone = frame.at + 1; undone < position; undone += 1) {
          found[undone]!.undone = true;
        }
      }
    };
    const savepoint = (name: string) => {
      const index = frames.findLastIndex((frame) => frame.name === name);
      if (index < 0) {
        at.unmatched = `savepoint "${name}" does not exist`;
      }
      return index;
    };
    /**
     * Ends the hold of `gid` outside a transaction block; refused when this document holds none,
     * or when the structure changed since it was prepared.
     */
    const release = (gid: string): Hold | undefined => {
      if (at.open) {
        return undefined;
      }
      const hold = holds.get(gid);
      holds.delete(gid);
      const stale =
        hold !== undefined &&
        [...changes].some((changed) => changed > hold.prepare && !found[changed]!.undone);
      if (hold === undefined || stale) {
        at.refused = {
          code: "OpaqueStatement",
          message: `${
            stale
              ? `the structure changed since PREPARE TRANSACTION '${gid}'`
              : `this document holds no prepared transaction '${gid}': another session holds changes no check can see`
          }; write the statements in a plain transaction`,
        };
        return undefined;
      }
      return hold;
    };
    switch (statement._tag) {
      case "PrepareTransaction": {
        if (!at.open) {
          at.unmatched = none;
          break;
        }
        const { gid } = statement;
        const start = frames[0]!.at;
        const notified = found.some(
          (item, held) => held > start && held < position && !item.undone && notifies(held),
        );
        // PostgreSQL reserves the gid before it looks at the notifications.
        if (holds.has(gid)) {
          at.refused = {
            code: "IncompatibleChange",
            message: `transaction identifier "${gid}" is already in use`,
          };
        } else if (notified) {
          at.refused = {
            code: "IncompatibleChange",
            message: "cannot PREPARE a transaction that has executed LISTEN, UNLISTEN, or NOTIFY",
          };
        } else {
          holds.set(gid, {
            prepare: position,
            statements: found.flatMap((item, held) =>
              held > start &&
              held < position &&
              !item.undone &&
              !transactionControl.has(statements[held]!._tag)
                ? [held]
                : [],
            ),
          });
        }
        // The state is restored as by a rollback; the session's defaults stay, as after a commit.
        reach(frames[0]!, true);
        frames = [];
        break;
      }
      case "CommitPrepared": {
        const hold = release(statement.gid);
        if (hold !== undefined) {
          at.applies = hold.prepare;
          for (const held of [...hold.statements, hold.prepare]) {
            found[held]!.committedBy = position;
          }
          if (hold.statements.some((held) => changes.has(held))) {
            changes.add(position);
          }
        }
        break;
      }
      case "RollbackPrepared": {
        release(statement.gid);
        break;
      }
      case "Begin": {
        if (at.open) {
          at.unmatched = "there is already a transaction in progress";
        } else {
          modes = (statement.modes ?? []).reduce(withMode, defaults);
          start();
        }
        break;
      }
      case "LockTable": {
        if (!at.open) {
          at.unmatched = onlyInBlocks("LOCK TABLE");
        }
        break;
      }
      case "DeclareCursor": {
        if (!at.open && statement.hold !== true) {
          at.unmatched = onlyInBlocks("DECLARE CURSOR");
        }
        break;
      }
      case "Commit": {
        if (!at.open) {
          at.unmatched = statement.chain === true ? onlyInBlocks("COMMIT AND CHAIN") : none;
        } else if (statement.chain === true) {
          start();
        } else {
          frames = [];
        }
        break;
      }
      case "Savepoint": {
        if (!at.open) {
          at.unmatched = onlyInBlocks("SAVEPOINT");
        } else {
          frames.push({
            at: position,
            defaults,
            name: statement.name,
            readOnly: modes.readOnly,
          });
        }
        break;
      }
      case "Release": {
        if (!at.open) {
          at.unmatched = onlyInBlocks("RELEASE SAVEPOINT");
          break;
        }
        const index = savepoint(statement.name);
        if (index >= 0) {
          reach(frames[index]!, false);
          modes = { ...modes, readOnly: frames[index]!.readOnly };
          frames.length = index;
        }
        break;
      }
      case "Rollback": {
        if (statement.to !== undefined) {
          if (!at.open) {
            at.unmatched = onlyInBlocks("ROLLBACK TO SAVEPOINT");
            break;
          }
          const index = savepoint(statement.to);
          if (index >= 0) {
            reach(frames[index]!, true);
            ({ defaults } = frames[index]!);
            modes = { ...modes, readOnly: frames[index]!.readOnly };
            frames.length = index + 1;
          }
        } else if (!at.open) {
          at.unmatched = statement.chain === true ? onlyInBlocks("ROLLBACK AND CHAIN") : none;
        } else {
          reach(frames[0]!, true);
          ({ defaults } = frames[0]!);
          if (statement.chain === true) {
            start();
          } else {
            frames = [];
          }
        }
        break;
      }
    }
    // Outside a transaction they have no effect; the snapshot records nothing.
    for (const mode of open ? openModes(statement) : []) {
      const next = setMode(modes, mode, { nested: frames.length > 1, queried });
      if (typeof next === "string") {
        at.refusedModes = next;
        break;
      }
      modes = next;
    }
  }
  return found;
};

/** A form PostgreSQL refuses inside a transaction block (25001, ADR 0075 Decision 4.1). */
export interface BlockedForm {
  readonly advice?: string;
  /**
   * PostgreSQL looks the object up and checks its state first: its other refusals replace this
   * one. Elsewhere this refusal comes before all others.
   */
  readonly checkedFirst?: true;
  /** The statement, in the words of PostgreSQL's message. */
  readonly what: string;
}

/** What the refusals that depend on the structure read. */
export interface BlockContext {
  /** Whether the model holds a subscription of that name with a slot name. */
  readonly hasSlot: (subscription: string) => boolean;
  /** Whether `CLUSTER` or `REINDEX` names a partitioned table or an index of one. */
  readonly isPartitionedTarget: (statement: Cluster | Reindex) => boolean;
}

type BlockedForms = {
  readonly [Tag in Statement["_tag"]]?: (
    statement: Extract<Statement, { readonly _tag: Tag }>,
    context: BlockContext,
  ) => BlockedForm | undefined;
};

const concurrentIndex = (what: string): BlockedForm => ({
  advice:
    "PostgreSQL refuses it between BEGIN and COMMIT. Write it after COMMIT, as generated migrations do",
  what,
});

const detachesConcurrently = (statement: Statement): boolean =>
  statement._tag === "AlterTable" &&
  statement.actions.some(
    (action) => action._tag === "DetachPartition" && action.mode === "CONCURRENTLY",
  );

/** A form the engine refuses only once it has checked the object: a subscription, a relation. */
const afterChecks = (what: string): BlockedForm => ({ checkedFirst: true, what });

/** The forms refused in a transaction block; a new form is a new entry. */
const blockedForms: BlockedForms = {
  AlterDatabaseTablespace: () => ({ what: "ALTER DATABASE SET TABLESPACE" }),
  AlterSubscriptionParameters: ({ parameters }) =>
    parameters.twoPhase === false
      ? afterChecks("ALTER SUBSCRIPTION ... SET (two_phase)")
      : parameters.failover === undefined
        ? undefined
        : afterChecks("ALTER SUBSCRIPTION ... SET (failover)"),
  AlterSubscriptionPublications: ({ refresh }) =>
    refresh === false ? undefined : afterChecks("ALTER SUBSCRIPTION with refresh"),
  AlterSubscriptionRefresh: () => afterChecks("ALTER SUBSCRIPTION ... REFRESH"),
  AlterSystem: () => ({ what: "ALTER SYSTEM" }),
  AlterTable: (statement) =>
    detachesConcurrently(statement) ? { what: "ALTER TABLE ... DETACH CONCURRENTLY" } : undefined,
  Cluster: (statement, { isPartitionedTarget }) =>
    statement.table === undefined
      ? { what: "CLUSTER" }
      : isPartitionedTarget(statement)
        ? afterChecks("CLUSTER")
        : undefined,
  CommitPrepared: () => ({ what: "COMMIT PREPARED" }),
  CreateDatabase: () => ({ what: "CREATE DATABASE" }),
  CreateIndex: ({ concurrently }) =>
    concurrently === true ? concurrentIndex("CREATE INDEX CONCURRENTLY") : undefined,
  CreateSubscription: ({ parameters }) =>
    parameters?.connect === false || parameters?.createSlot === false
      ? undefined
      : { what: "CREATE SUBSCRIPTION ... WITH (create_slot = true)" },
  CreateTablespace: () => ({ what: "CREATE TABLESPACE" }),
  Discard: (statement) => (isDiscardAll(statement) ? { what: "DISCARD ALL" } : undefined),
  DropDatabase: () => ({ what: "DROP DATABASE" }),
  DropIndex: ({ concurrently }) =>
    concurrently === true ? concurrentIndex("DROP INDEX CONCURRENTLY") : undefined,
  DropSubscription: ({ name }, { hasSlot }) =>
    hasSlot(name) ? afterChecks("DROP SUBSCRIPTION") : undefined,
  DropTablespace: () => ({ what: "DROP TABLESPACE" }),
  // PostgreSQL looks up the tablespace of `SCHEMA`, `DATABASE` and `SYSTEM` first.
  Reindex: (statement, { isPartitionedTarget }) =>
    statement.concurrently === true
      ? { what: "REINDEX CONCURRENTLY" }
      : (statement.kind !== "INDEX" && statement.kind !== "TABLE") || isPartitionedTarget(statement)
        ? afterChecks(`REINDEX ${statement.kind}`)
        : undefined,
  RollbackPrepared: () => ({ what: "ROLLBACK PREPARED" }),
  // PostgreSQL refuses the options before it looks for the block.
  Vacuum: (statement) =>
    maintenanceOptionRefusal(statement) === undefined ? { what: "VACUUM" } : undefined,
};

/** How PostgreSQL refuses `statement` inside a transaction block, if it does. */
export const blockedForm = (statement: Statement, context: BlockContext): BlockedForm | undefined =>
  (
    blockedForms[statement._tag] as
      | ((statement: Statement, context: BlockContext) => BlockedForm | undefined)
      | undefined
  )?.(statement, context);

/**
 * Whether the migration runner runs `statement` as a step after `COMMIT` (ADR 0075 Decision 14),
 * judged by its kind.
 */
export const isStep = (statement: Statement): boolean =>
  ((statement._tag === "CreateIndex" || statement._tag === "DropIndex") &&
    statement.concurrently === true) ||
  (statement._tag === "CommentOn" && statement.target.kind === "INDEX") ||
  statement._tag === "Vacuum" ||
  statement._tag === "Analyze" ||
  statement._tag === "Cluster" ||
  statement._tag === "Reindex" ||
  detachesConcurrently(statement);

/**
 * Whether the scans made over a whole document skip the statement: a rollback or a prepared
 * transaction undoes it and no `COMMIT PREPARED` applies it.
 */
export const isDiscarded = ({ committedBy, undone }: TransactionPosition): boolean =>
  undone && committedBy === undefined;

/** The statements whose effect stands, for the scans made over a whole document. */
export const standingStatements = (
  statements: readonly Statement[],
  transactions: readonly TransactionPosition[] = transactionsOf(statements),
): readonly Statement[] =>
  transactions.some(isDiscarded)
    ? statements.filter((_, position) => !isDiscarded(transactions[position]!))
    : statements;

/** A copy of a map, with the lists it holds. */
const mapCopy = (map: ReadonlyMap<unknown, unknown>): Map<unknown, unknown> =>
  new Map(
    Array.from(map, ([key, item]): [unknown, unknown] => [
      key,
      Array.isArray(item) ? [...item] : item,
    ]),
  );

/** A map, set or list of the replay state. */
type Container = ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | readonly unknown[];

const savedContainer = (value: Container): (() => void) => {
  if (value instanceof Map) {
    const saved = mapCopy(value);
    return () => {
      value.clear();
      mapCopy(saved).forEach((item, key) => value.set(key, item));
    };
  }
  if (value instanceof Set) {
    const saved = new Set<unknown>(value);
    return () => {
      value.clear();
      saved.forEach((item) => value.add(item));
    };
  }
  const list = value as unknown[];
  const saved = [...list];
  return () => void list.splice(0, list.length, ...saved);
};

/**
 * Saves the contents of each map, set and list of `state`; the returned function puts them back
 * into the same containers, which others keep references to, and can run again.
 */
export const savedContents = (state: Readonly<Record<string, Container>>): (() => void) => {
  const restores = Object.values(state).map(savedContainer);
  return () => restores.forEach((restore) => restore());
};

/**
 * `savedContents` of a record whose other fields are replaced rather than changed: they are
 * assigned back. `lists` names the fields whose list is changed in place.
 */
export const savedRecord = (record: object, lists: readonly string[]): (() => void) => {
  const fields = record as Record<string, unknown>;
  const restores = Object.entries(fields).map(([key, value]) =>
    value instanceof Map || value instanceof Set || lists.includes(key)
      ? savedContainer(value as Container)
      : () => void (fields[key] = value),
  );
  return () => restores.forEach((restore) => restore());
};
