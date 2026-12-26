// Relative-internal MySQL execution steps and the hand-built transaction-group runner. Nothing in
// this module is exported from the package entry or ./testing. Production profiles have no
// registered classifier and therefore retain the DDL-only script protocol.
import { Effect, Result } from "effect";

import type { MysqlConnection, MysqlSession } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import type { LiveState } from "./history.ts";
import type { MysqlDriverProfile } from "./profile.ts";
import { excerpt } from "./script.ts";
import type { ClassifiedScriptStatement, ScriptStatement } from "./script.ts";

/** Explicit hand-built metadata. A nonempty proof label is required for a transactional group. */
export type StepMetadata =
  | { readonly kind: "implicit-commit" }
  | { readonly kind: "transactional"; readonly proof: string }
  | { readonly kind: "unknown" };

/** Internal capability union: allowed is impossible without a classifier, including at runtime. */
export type InternalStepCapability =
  | { readonly allowed: false }
  | {
      readonly allowed: true;
      readonly classify: (statement: ScriptStatement) => StepMetadata | undefined;
    };

const closedCapability: InternalStepCapability = Object.freeze({ allowed: false });
const capabilities = new WeakMap<MysqlDriverProfile, InternalStepCapability>();

/** The capability of the exact profile object. Legacy, custom and other derived profiles default closed. */
export const capabilityOf = (profile: MysqlDriverProfile): InternalStepCapability =>
  capabilities.get(profile) ?? closedCapability;

/**
 * Derives an exact-identity internal test profile. Spreading it or using any other profile loses
 * the registration; {allowed:false} or a malformed allowed capability explicitly deletes the exact
 * profile's registration. No field is added to MysqlDriverProfile and mysqlExecutor's signature is
 * unchanged. This is a hand-built metadata seam, not public parser or dialect activation.
 */
export const internalTestProfile = (
  profile: MysqlDriverProfile,
  capability: InternalStepCapability,
): MysqlDriverProfile => {
  if (capability.allowed && typeof capability.classify !== "function") {
    capabilities.delete(profile);
    return profile;
  }
  if (!capability.allowed) {
    capabilities.delete(profile);
    return profile;
  }
  const derived = Object.freeze({ ...profile });
  capabilities.set(derived, Object.freeze(capability));
  return derived;
};

export type StepStatement = ClassifiedScriptStatement<StepMetadata>;

/** One legacy DDL singleton, one transactional group, or one non-executable classified form. */
export interface ExecutionStep {
  readonly first: number;
  readonly kind: "ddl" | "group" | "implicit-commit" | "unknown";
  readonly last: number;
  readonly statements: readonly StepStatement[];
}

const stepOf = (
  kind: ExecutionStep["kind"],
  statements: readonly StepStatement[],
): ExecutionStep => ({
  first: statements[0]!.statement.number,
  kind,
  last: statements.at(-1)!.statement.number,
  statements,
});

/**
 * Splits classified statements at every DDL/implicit/unknown boundary. Only adjacent statements
 * with explicit, nonempty transactional proof form a group; DDL can never be reclassified into one.
 */
export const splitSteps = (statements: readonly StepStatement[]): readonly ExecutionStep[] => {
  const steps: ExecutionStep[] = [];
  let group: StepStatement[] = [];
  const flush = () => {
    if (group.length > 0) {
      steps.push(stepOf("group", group));
      group = [];
    }
  };
  for (const statement of statements) {
    const metadata = statement.classification;
    if (metadata === undefined) {
      flush();
      steps.push(stepOf("ddl", [statement]));
    } else if (
      metadata.kind === "transactional" &&
      typeof metadata.proof === "string" &&
      metadata.proof.trim() !== ""
    ) {
      group.push(statement);
    } else {
      flush();
      steps.push(
        stepOf(metadata.kind === "implicit-commit" ? "implicit-commit" : "unknown", [statement]),
      );
    }
  }
  flush();
  return steps;
};

export type StepBoundary =
  | { readonly kind: "boundary"; readonly nextIndex: number }
  | { readonly kind: "interior"; readonly step: ExecutionStep }
  | { readonly kind: "invalid" };

/** Progress is valid only at zero or a completed step's last actual statement number. */
export const stepBoundary = (steps: readonly ExecutionStep[], done: number): StepBoundary => {
  if (!Number.isSafeInteger(done) || done < 0) {
    return { kind: "invalid" };
  }
  if (done === 0) {
    return { kind: "boundary", nextIndex: 0 };
  }
  const completed = steps.findIndex((step) => step.last === done);
  if (completed >= 0) {
    return { kind: "boundary", nextIndex: completed + 1 };
  }
  const interior = steps.find((step) => done >= step.first && done < step.last);
  return interior === undefined ? { kind: "invalid" } : { kind: "interior", step: interior };
};

/** Returns the pre-execution refusal for unknown, implicit or mixed-composition steps. */
export const executableStepsRefusal = (steps: readonly ExecutionStep[]): string | undefined => {
  const unknown = steps.find((step) => step.kind === "unknown");
  if (unknown !== undefined) {
    return `statement ${unknown.first} has no proven executable classification`;
  }
  const implicit = steps.find((step) => step.kind === "implicit-commit");
  if (implicit !== undefined) {
    return `statement ${implicit.first} implicitly commits and is not executable as a transaction group`;
  }
  const groups = steps.filter((step) => step.kind === "group").length;
  if (groups > 0 && groups !== steps.length) {
    return "mixed DDL and transactional group statements are not supported by this executor";
  }
  return undefined;
};

const unknownOutcomes = new WeakSet<MysqlExecutionError>();
const endedConnections = new WeakSet<MysqlExecutionError>();

/** Internal terminal-outcome classification used by index.ts before any outer cleanup. */
export const isUnknownOutcome = (cause: unknown): boolean =>
  cause instanceof MysqlExecutionError && unknownOutcomes.has(cause);

/** True when cleanup must not issue more session work, including RELEASE_LOCK. */
export const isConnectionEnded = (cause: unknown): boolean =>
  cause instanceof MysqlExecutionError && endedConnections.has(cause);

const connectionLossCodes = new Set([
  "ECONNRESET",
  "EPIPE",
  "PROTOCOL_CONNECTION_LOST",
  "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR",
  "PROTOCOL_ENQUEUE_AFTER_QUIT",
]);

/** Conservatively recognizes a lost session; uncertain COMMIT and failed ROLLBACK are handled separately. */
export const isConnectionLoss = (cause: unknown): boolean => {
  const code =
    typeof cause === "object" && cause !== null
      ? String((cause as { readonly code?: unknown }).code ?? "").toUpperCase()
      : "";
  return (
    connectionLossCodes.has(code) ||
    /connection lost|connection (?:is|was|has been) closed|server closed the connection|econnreset|epipe|protocol_connection_lost/i.test(
      describeCause(cause),
    )
  );
};

const rawQuery = (session: MysqlSession, sql: string) =>
  Effect.tryPromise({
    catch: (cause) => cause,
    try: () => session.query(sql),
  });

const destroyConnection = (session: MysqlConnection) =>
  Effect.sync(() => {
    try {
      session.destroy();
    } catch {
      // withConnection still makes a best-effort close; no further session query is permitted.
    }
  });

const causeText = (cause: unknown): string => describeCause(cause).replace(/\.$/, "");
const actionOf = (down: boolean): string => (down ? "down" : "apply");
const subjectOf = (down: boolean, id: number): string =>
  down ? `The rollback of migration ${id}` : `Migration ${id}`;

const span = (first: number, last: number): string =>
  first === last ? `statement ${first}` : `statements ${first}–${last}`;

const attemptedSpan = (attempted: readonly ScriptStatement[]): string =>
  attempted.length === 0
    ? "no group statement"
    : span(attempted[0]!.number, attempted.at(-1)!.number);

const committedPrefix = (done: number, capitalized = false): string => {
  const text =
    done === 0
      ? "no statement is committed"
      : done === 1
        ? "statement 1 is committed"
        : `statements 1–${done} are committed`;
  return capitalized ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
};

const rolledBackSpan = (attempted: readonly ScriptStatement[]): string => {
  if (attempted.length === 0) {
    return "The group was rolled back before any statement was attempted";
  }
  return attempted.length === 1
    ? `Statement ${attempted[0]!.number} was rolled back with its group`
    : `Statements ${attempted[0]!.number}–${attempted.at(-1)!.number} were rolled back with their group`;
};

interface GroupContext {
  readonly connection: MysqlConnection;
  readonly down: boolean;
  readonly group: ExecutionStep;
  readonly migrationId: number;
  readonly statementCount: number;
}

export interface GroupRunOptions<A> extends GroupContext {
  readonly afterCommit?: () => Effect.Effect<boolean, unknown>;
  readonly afterStatement?: (statement: ScriptStatement) => Effect.Effect<void, unknown>;
  readonly beforeCommit?: () => Effect.Effect<boolean, unknown>;
  readonly beforeStatement?: (statement: ScriptStatement) => Effect.Effect<void, unknown>;
  readonly inspect: () => Effect.Effect<A, unknown>;
  readonly recordError: (message: string) => Effect.Effect<void, unknown>;
  readonly stateOf: (inspection: A) => LiveState;
  readonly updateProgress: (done: number, state: LiveState) => Effect.Effect<void, unknown>;
  readonly validateProgressUpdate: () => Effect.Effect<void, unknown>;
}

type GroupPhase =
  | "START"
  | "UPDATE"
  | "ROW_COUNT"
  | "afterStatement"
  | "beforeCommit"
  | "beforeStatement"
  | "inspection"
  | "statement";

const phaseText = (
  options: GroupContext,
  phase: GroupPhase,
  attempted: readonly ScriptStatement[],
  statement: ScriptStatement | undefined,
): string => {
  switch (phase) {
    case "START":
      return "at START TRANSACTION before any group statement was attempted";
    case "beforeStatement":
      return `before statement ${statement!.number} of ${options.statementCount}`;
    case "statement":
      return `at statement ${statement!.number} of ${options.statementCount} (${excerpt(statement!.sql)})`;
    case "afterStatement":
      return `after statement ${statement!.number} of ${options.statementCount}`;
    case "inspection":
      return `during inspection after ${attemptedSpan(attempted)}`;
    case "UPDATE":
      return `during the progress UPDATE after ${attemptedSpan(attempted)}`;
    case "ROW_COUNT":
      return `during ROW_COUNT validation after ${attemptedSpan(attempted)}`;
    case "beforeCommit":
      return `in the beforeCommit hook before COMMIT after ${attemptedSpan(attempted)}`;
  }
};

const errorOf = (
  options: GroupContext,
  message: string,
  statement: ScriptStatement | undefined,
): MysqlExecutionError =>
  new MysqlExecutionError({
    message,
    migrationId: options.migrationId,
    ...(statement === undefined
      ? {}
      : { statementCount: options.statementCount, statementNumber: statement.number }),
  });

const knownMessage = (
  options: GroupContext,
  phase: GroupPhase,
  cause: unknown,
  attempted: readonly ScriptStatement[],
  statement: ScriptStatement | undefined,
): string => {
  const subject = subjectOf(options.down, options.migrationId);
  const prefix = committedPrefix(options.group.first - 1);
  const remedy = `Fix the cause, then run ${actionOf(options.down)} again to resume at statement ${options.group.first}.`;
  const phaseDescription = phaseText(options, phase, attempted, statement);
  return `${subject} stopped ${phaseDescription}: ${causeText(cause)}. ${rolledBackSpan(attempted)}; ${prefix}. ${remedy}`;
};

const unknownMessage = (options: GroupContext, phaseDescription: string, cause: unknown): string =>
  `${subjectOf(options.down, options.migrationId)} stopped ${phaseDescription}: ${causeText(cause)}. The outcome is unknown; run ${actionOf(options.down)} again to resume from the recorded progress.`;

const afterCommitMessage = (
  options: GroupContext,
  cause: unknown,
  attempted: readonly ScriptStatement[],
): string => {
  const done = options.group.last;
  const next =
    done >= options.statementCount
      ? "finish from the recorded progress"
      : `resume at statement ${done + 1}`;
  return `${subjectOf(options.down, options.migrationId)} stopped in the afterCommit hook after ${attemptedSpan(attempted)} of ${options.statementCount} committed: ${causeText(cause)}. ${committedPrefix(done, true)}. Run ${actionOf(options.down)} again to ${next}.`;
};

/**
 * Runs one explicitly classified group. The only progress write is the injected UPDATE-only helper;
 * inspection, UPDATE, ROW_COUNT validation, beforeCommit and COMMIT stay in that order and transaction.
 */
export const runGroup = <A>(options: GroupRunOptions<A>): Effect.Effect<A, MysqlExecutionError> =>
  Effect.gen(function* () {
    if (options.group.kind !== "group" || options.group.statements.length === 0) {
      return yield* Effect.fail(
        new MysqlExecutionError({
          message: "Invalid migration script: empty or non-group execution step",
        }),
      );
    }
    const attempted: ScriptStatement[] = [];
    const beforeStatement = options.beforeStatement ?? (() => Effect.void);
    const afterStatement = options.afterStatement ?? (() => Effect.void);
    const beforeCommit = options.beforeCommit ?? (() => Effect.succeed(false));
    const afterCommit = options.afterCommit ?? (() => Effect.succeed(false));

    const unknownFailure = (
      phaseDescription: string,
      cause: unknown,
      statement?: ScriptStatement,
    ) =>
      Effect.gen(function* () {
        const error = errorOf(options, unknownMessage(options, phaseDescription, cause), statement);
        unknownOutcomes.add(error);
        endedConnections.add(error);
        yield* destroyConnection(options.connection);
        return yield* Effect.fail(error);
      });

    const knownFailure = (phase: GroupPhase, cause: unknown, statement?: ScriptStatement) =>
      Effect.gen(function* () {
        const snapshot = [...attempted];
        const description = phaseText(options, phase, snapshot, statement);
        const attributed = phase === "statement" ? statement : undefined;
        if (isConnectionLoss(cause)) {
          return yield* unknownFailure(
            `after the connection was lost ${description}`,
            cause,
            attributed,
          );
        }
        const rolledBack = yield* Effect.result(rawQuery(options.connection, "ROLLBACK"));
        if (Result.isFailure(rolledBack)) {
          return yield* unknownFailure(
            `during ROLLBACK after the failure ${description}`,
            new Error(`${causeText(cause)}; ROLLBACK failed: ${causeText(rolledBack.failure)}`),
            attributed,
          );
        }
        const error = errorOf(
          options,
          knownMessage(options, phase, cause, snapshot, statement),
          attributed,
        );
        const recorded = yield* Effect.result(options.recordError(error.message));
        if (Result.isFailure(recorded) && isConnectionLoss(recorded.failure)) {
          endedConnections.add(error);
          yield* destroyConnection(options.connection);
        }
        return yield* Effect.fail(error);
      });

    const started = yield* Effect.result(rawQuery(options.connection, "START TRANSACTION"));
    if (Result.isFailure(started)) {
      return yield* knownFailure("START", started.failure);
    }

    for (const item of options.group.statements) {
      const statement = item.statement;
      const before = yield* Effect.result(beforeStatement(statement));
      if (Result.isFailure(before)) {
        return yield* knownFailure("beforeStatement", before.failure, statement);
      }
      attempted.push(statement);
      const executed = yield* Effect.result(rawQuery(options.connection, statement.sql));
      if (Result.isFailure(executed)) {
        return yield* knownFailure("statement", executed.failure, statement);
      }
      const after = yield* Effect.result(afterStatement(statement));
      if (Result.isFailure(after)) {
        return yield* knownFailure("afterStatement", after.failure, statement);
      }
    }

    const inspected = yield* Effect.result(options.inspect());
    if (Result.isFailure(inspected)) {
      return yield* knownFailure("inspection", inspected.failure);
    }
    const updated = yield* Effect.result(
      options.updateProgress(options.group.last, options.stateOf(inspected.success)),
    );
    if (Result.isFailure(updated)) {
      return yield* knownFailure("UPDATE", updated.failure);
    }
    const counted = yield* Effect.result(options.validateProgressUpdate());
    if (Result.isFailure(counted)) {
      return yield* knownFailure("ROW_COUNT", counted.failure);
    }
    const before = yield* Effect.result(beforeCommit());
    if (Result.isFailure(before)) {
      return yield* knownFailure("beforeCommit", before.failure);
    }
    if (before.success) {
      return yield* unknownFailure(
        phaseText(options, "beforeCommit", attempted, undefined),
        new Error("the test hook interrupted the run before COMMIT"),
      );
    }

    const committed = yield* Effect.result(rawQuery(options.connection, "COMMIT"));
    if (Result.isFailure(committed)) {
      return yield* unknownFailure(
        `while committing ${attemptedSpan(attempted)} of ${options.statementCount}`,
        committed.failure,
      );
    }

    const after = yield* Effect.result(afterCommit());
    if (Result.isFailure(after) || after.success) {
      const cause = Result.isFailure(after)
        ? after.failure
        : new Error("the test hook interrupted the run after COMMIT");
      const error = errorOf(options, afterCommitMessage(options, cause, attempted), undefined);
      if (!Result.isFailure(after) || isConnectionLoss(after.failure)) {
        endedConnections.add(error);
        yield* destroyConnection(options.connection);
      }
      return yield* Effect.fail(error);
    }
    return inspected.success;
  });
