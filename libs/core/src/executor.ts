import type { Effect } from "effect";

import { hashMigrationPair } from "./migration-checksum.ts";
import type { DatabaseExternals, DatabaseSchema } from "./model.ts";
import { compareCodePoints } from "./values.ts";

export interface MigrationSource {
  /** A root baseline records the original prefix tip as the logical checkpoint. */
  readonly baselineCheckpoint?: string;
  readonly down:
    | {
        /** What the down SQL relies on (ADR 0038 Decision 2). */
        readonly externals?: DatabaseExternals;
        /** The complete down file text. */
        readonly sql: string;
      }
    | { readonly reason: string; readonly text: string };
  /** What the up SQL relies on (ADR 0038 Decision 2). */
  readonly externals?: DatabaseExternals;
  readonly id: number;
  /** The SHA-256 digest of the migration pair. */
  readonly sha256: string;
  /** The complete up file text. */
  readonly sql: string;
}
export interface MigrationCheckpoint {
  readonly id: number;
  readonly sha256: string | null;
}
export interface ExecutionResult {
  readonly appliedIds: readonly number[];
  readonly lastAppliedId: number;
  readonly rolledBackId?: number;
}

export interface ReplayOptions {
  /** External declarations of the generation lock, created as stand-ins before replay (ADR 0024). */
  readonly externals?: DatabaseExternals;
  /** A database to replay in instead of the driver's default; nothing is kept in it. */
  readonly replayDatabase?: string;
}

export interface ExecutionOptions {
  /** Told, at most once per call, that the call is waiting for the migration lock. */
  readonly onLockWait?: (message: string) => Effect.Effect<void>;
}

export interface ExtractOptions {
  /** ADR 0024 managed schemas. Set only when configured and the dialect supports them. */
  readonly managedSchemas?: readonly string[];
}
export interface ExtractedPart {
  /** The owning object, as written in messages. */
  readonly name: string;
  /** Directory segments, then the file stem, relative to the destination. Absent means `[name]`. */
  readonly path?: readonly string[];
  readonly sql: string;
}
export interface ExtractOmission {
  readonly category: "dependent" | "unmanaged" | "unsupported";
  /** For `dependent`, the omitted object it depends on; otherwise an optional reason. */
  readonly detail?: string;
  /** For example "partitioned table", "policy", "column type ltree". */
  readonly kind: string;
  /** Qualified catalog name: schema.object, then the sub-object (column, constraint, index, trigger, policy). */
  readonly name: string;
}
export interface ExtractResult {
  /** Informational lines printed after success. */
  readonly notes?: readonly string[];
  readonly omitted: readonly ExtractOmission[];
  /**
   * In load order: the order `orderSchemaDocuments` gives the parts taken in path order; joined in
   * this order they read as one document (ADR 0062 Decision 5.5).
   */
  readonly parts: readonly ExtractedPart[];
}

const omissionOrder = { dependent: 2, unmanaged: 1, unsupported: 0 } as const;

/** Omissions by category (unsupported, unmanaged, dependent), then name, then kind, in code-point order. */
export const sortExtractOmissions = (
  omitted: readonly ExtractOmission[],
): readonly ExtractOmission[] =>
  omitted.toSorted(
    (left, right) =>
      omissionOrder[left.category] - omissionOrder[right.category] ||
      compareCodePoints(left.name, right.name) ||
      compareCodePoints(left.kind, right.kind),
  );

/** A unit that depends on another, both by their addresses. */
export interface UnitDependency {
  readonly dependent: string;
  readonly referenced: string;
}

/**
 * The units of `units` that depend on a unit dropped by `refusals`, transitively, each with a
 * `dependent` omission whose detail names one omitted object it depends on: a nearest one, the
 * first in omission order.
 */
export const dependentUnits = (
  refusals: readonly {
    readonly kind: string;
    readonly name: string;
    /** The address of the unit that is dropped; absent when none is. */
    readonly unit?: string;
  }[],
  units: ReadonlyMap<string, { readonly kind: string; readonly name: string }>,
  dependencies: readonly UnitDependency[],
): ReadonlyMap<string, ExtractOmission> => {
  const dependents = new Map<string, string[]>();
  for (const { dependent, referenced } of dependencies) {
    dependents.set(referenced, [...(dependents.get(referenced) ?? []), dependent]);
  }
  const label = ({ kind, name }: { readonly kind: string; readonly name: string }) =>
    `${kind} ${name}`;
  const inOrder = <A extends { readonly kind: string; readonly name: string }>(
    items: readonly A[],
  ) =>
    items.toSorted(
      (left, right) =>
        compareCodePoints(left.name, right.name) || compareCodePoints(left.kind, right.kind),
    );
  const dropped = new Set(refusals.flatMap(({ unit }) => (unit === undefined ? [] : [unit])));
  const found = new Map<string, ExtractOmission>();
  let level = inOrder(
    refusals.flatMap(({ kind, name, unit }) => (unit === undefined ? [] : [{ kind, name, unit }])),
  );
  while (level.length) {
    const next: { kind: string; name: string; unit: string }[] = [];
    for (const omitted of level) {
      for (const address of dependents.get(omitted.unit) ?? []) {
        const unit = units.get(address);
        if (unit === undefined || dropped.has(address)) {
          continue;
        }
        dropped.add(address);
        const { kind, name } = unit;
        found.set(address, { category: "dependent", detail: label(omitted), kind, name });
        next.push({ kind, name, unit: address });
      }
    }
    level = inOrder(next);
  }
  return found;
};

/** One line per omission, in the order of {@link sortExtractOmissions}. */
export const formatExtractOmissions = (omitted: readonly ExtractOmission[]): readonly string[] =>
  sortExtractOmissions(omitted).map(({ category, detail, kind, name }) => {
    const suffix =
      detail === undefined ? "" : ` (${category === "dependent" ? "depends on " : ""}${detail})`;
    return `${category} ${kind} ${name}${suffix}`;
  });

/**
 * What a driver can do with a database, and the dialect its history belongs to. Engine factories
 * build it from a profile; a published driver adds its maturity (`MigrationExecutor`).
 */
export interface ExecutorCapabilities<E extends Error = Error, R = never> {
  /** Verify a replayed prefix against an existing target, then initialize its history. */
  readonly adopt?: <V extends Error, RV>(
    target: string,
    prefix: readonly MigrationSource[],
    verifySchema: (actual: DatabaseSchema, expected: DatabaseSchema) => Effect.Effect<void, V, RV>,
    desired?: DatabaseSchema,
    options?: ReplayOptions,
  ) => Effect.Effect<void, E | V, R | RV>;
  readonly apply: <V extends Error, RV>(
    target: string,
    migrations: readonly MigrationSource[],
    desired: DatabaseSchema,
    verifySchema: (
      actual: DatabaseSchema,
      expected: DatabaseSchema,
      stage: "applied" | "desired",
    ) => Effect.Effect<void, V, RV>,
    /** With a checkpoint, files start immediately after it (at it for rollback).
     * Recheck the database position under the write transaction before executing. */
    checkpoint?: MigrationCheckpoint,
    options?: ExecutionOptions,
  ) => Effect.Effect<ExecutionResult, E | V, R | RV>;
  readonly checkpoint: (
    target: string,
    options?: ExecutionOptions,
  ) => Effect.Effect<MigrationCheckpoint, E, R>;
  /**
   * Replay a verified prefix on an empty database and render its state as one SQL migration.
   * Returns the baseline up SQL only, without a chain header or down record; the caller writes
   * the down file.
   */
  readonly compact?: (
    migrations: readonly MigrationSource[],
    options?: ReplayOptions,
  ) => Effect.Effect<string, E, R>;
  /** Equal to the `Dialect.name` that produced the lock. Core and the CLI compare it only for equality. */
  readonly dialect: string;
  /** Schema-only SQL in parts, with the objects the driver left out. */
  readonly extract?: (
    target: string,
    options?: ExtractOptions,
  ) => Effect.Effect<ExtractResult, E, R>;
  /** Undo only the most recently applied migration. */
  readonly rollback?: ExecutorCapabilities<E, R>["apply"];
}

/**
 * Optional execution capability, selected and wired by the consumer separately from syntax: a
 * published driver's capabilities, and how the package presents itself (ADR 0040). Maturity
 * belongs to the export, never to the factory that built the capabilities.
 */
export interface MigrationExecutor<E extends Error = Error, R = never> extends ExecutorCapabilities<
  E,
  R
> {
  /**
   * When `true`, the driver is a proof of concept: the CLI loads it only when the project accepts
   * it by `name` (`experimentalDriver`, ADR 0040). It states the driver's own maturity, whatever
   * its dialect's. Absent means stable.
   */
  readonly experimental?: boolean;
  /** Identifies the driver in an `experimentalDriver` opt-in. Required when `experimental` is set. */
  readonly name?: string;
}

/** The positions a run of migration files covers. */
export interface MigrationRun {
  /** A root baseline: the first file, when it carries `baselineCheckpoint`. */
  readonly baseline?: MigrationSource;
  readonly direction: "up" | "down";
  readonly lastId: number;
  /** The ID before the first file. */
  readonly offset: number;
}

const checksumPattern = /^[a-f0-9]{64}$/;

/** The run, or `undefined` when IDs, baseline, checkpoint, SQL or checksums are invalid. */
export const migrationRun = (
  direction: "up" | "down",
  migrations: readonly MigrationSource[],
  checkpoint: MigrationCheckpoint | undefined,
): MigrationRun | undefined => {
  const down = direction === "down";
  const baseline = migrations[0]?.baselineCheckpoint !== undefined ? migrations[0] : undefined;
  const checkpointId = checkpoint?.id ?? 0;
  const firstUpId = baseline?.id ?? checkpointId + 1;
  const offset = down ? Math.max(0, checkpointId - 1) : firstUpId - 1;
  const invalid =
    (baseline !== undefined &&
      (down ||
        checkpointId !== 0 ||
        !Number.isSafeInteger(baseline.id) ||
        baseline.id < 2 ||
        !checksumPattern.test(baseline.baselineCheckpoint!))) ||
    (down &&
      checkpoint !== undefined &&
      (migrations.length !== (checkpoint.id ? 1 : 0) ||
        (checkpoint.id > 0 && migrations[0]?.sha256 !== checkpoint.sha256))) ||
    migrations.some((migration, index) => {
      const { down, sql } = migration;
      const downText = "sql" in down ? down.sql : down.text;
      return (
        (index > 0 && migration.baselineCheckpoint !== undefined) ||
        migration.id !== offset + index + 1 ||
        !sql.trim() ||
        sql.includes("\0") ||
        !downText.trim() ||
        downText.includes("\0") ||
        hashMigrationPair(sql, downText) !== migration.sha256
      );
    });
  if (invalid) {
    return undefined;
  }
  return {
    ...(baseline ? { baseline } : {}),
    direction,
    lastId: offset + migrations.length,
    offset,
  };
};

/** Whether the history tip read under the write transaction is a matching prefix of the run. */
export const continuesRun = (
  run: MigrationRun,
  migrations: readonly MigrationSource[],
  checkpoint: MigrationCheckpoint | undefined,
  tip: MigrationCheckpoint,
): boolean => {
  const applied = migrations[tip.id - run.offset - 1];
  const expected =
    checkpoint && tip.id === checkpoint.id
      ? checkpoint.sha256
      : tip.id === 0
        ? null
        : (applied?.baselineCheckpoint ?? applied?.sha256);
  return !(
    expected !== tip.sha256 ||
    tip.id < (checkpoint?.id ?? 0) ||
    (run.direction === "down" && checkpoint !== undefined && tip.id !== checkpoint.id)
  );
};

/** The file to execute after the tip, or `undefined` when the run is complete. */
export const nextMigration = (
  run: MigrationRun,
  migrations: readonly MigrationSource[],
  tipId: number,
): MigrationSource | undefined =>
  run.baseline && tipId === 0
    ? run.baseline
    : migrations[tipId - run.offset - (run.direction === "down" ? 1 : 0)];
