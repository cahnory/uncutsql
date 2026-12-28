// The checks of `VACUUM` and `ANALYZE` (ADR 0075 Decision 9.2): PostgreSQL 18's refusals of options
// and names, in its order (`ExecVacuum`, `vacuum`, `do_analyze_rel`). They change nothing.
import type { Analyze, Vacuum, VacuumTable } from "../codecs/maintenance.ts";
import { parseNumber } from "./setting-values.ts";

/** `MIN_BAS_VAC_RING_SIZE_KB` and `MAX_BAS_VAC_RING_SIZE_KB`. */
const bufferLimits = { max: 16_777_216, min: 128 };

/** `MAX_PARALLEL_WORKER_LIMIT`. */
const workerLimit = 1024;

const bufferRefusal = (text: string | undefined): string | undefined => {
  if (text === undefined) {
    return undefined;
  }
  const size = parseNumber(text, "integer", "kB");
  return size === 0 || (size !== undefined && size >= bufferLimits.min && size <= bufferLimits.max)
    ? undefined
    : `BUFFER_USAGE_LIMIT option must be 0 or between ${bufferLimits.min} kB and ${bufferLimits.max} kB`;
};

/**
 * Why PostgreSQL refuses the options of `VACUUM` or `ANALYZE`, which it does before it looks for a
 * transaction block and before it reads a name. The ranges are read in the order options are
 * written back.
 */
export const maintenanceOptionRefusal = (statement: Analyze | Vacuum): string | undefined => {
  if (statement._tag === "Analyze") {
    return bufferRefusal(statement.options?.bufferUsageLimit);
  }
  const options = statement.options ?? {};
  const { analyze, bufferUsageLimit, full, parallel = 0 } = options;
  if (parallel < 0 || parallel > workerLimit) {
    return `parallel workers for vacuum must be between 0 and ${workerLimit}`;
  }
  const size = bufferRefusal(bufferUsageLimit);
  if (size !== undefined) {
    return size;
  }
  if (full && parallel > 0) {
    return "VACUUM FULL cannot be performed in parallel";
  }
  if (full && !analyze && bufferUsageLimit !== undefined) {
    return "BUFFER_USAGE_LIMIT cannot be specified for VACUUM FULL";
  }
  if (!analyze && statement.tables?.some((table) => table.columns !== undefined)) {
    return "ANALYZE option must be specified when a column list is provided";
  }
  if (full && options.disablePageSkipping) {
    return "VACUUM option DISABLE_PAGE_SKIPPING cannot be used with FULL";
  }
  if (full && options.processToast === false) {
    return "PROCESS_TOAST required with VACUUM FULL";
  }
  if (!options.onlyDatabaseStats) {
    return undefined;
  }
  if (statement.tables !== undefined) {
    return "ONLY_DATABASE_STATS cannot be specified with a list of tables";
  }
  return analyze ||
    full ||
    options.freeze ||
    options.skipLocked ||
    options.disablePageSkipping ||
    options.skipDatabaseStats
    ? "ONLY_DATABASE_STATS cannot be specified with other VACUUM options"
    : undefined;
};

/** A relation a statement names. Without `columns`, PostgreSQL skips it with a warning. */
export interface MaintainedRelation {
  readonly columns?: readonly string[];
}

export type MaintenanceNameRefusal =
  | { readonly _tag: "Relation"; readonly at: number }
  | {
      readonly _tag: "Column";
      readonly at: number;
      readonly code: "DuplicateColumn" | "UndeclaredColumn";
      readonly column: string;
      readonly reason: string;
    };

/**
 * The first name PostgreSQL refuses: it opens every relation of the list, then reads the column
 * list of each one it processes.
 */
export const maintenanceNameRefusal = (
  tables: readonly VacuumTable[],
  find: (table: VacuumTable) => MaintainedRelation | undefined,
): MaintenanceNameRefusal | undefined => {
  const found = tables.map(find);
  const missing = found.indexOf(undefined);
  if (missing >= 0) {
    return { _tag: "Relation", at: missing };
  }
  for (const [at, { columns: listed, name }] of tables.entries()) {
    const { columns } = found[at]!;
    if (listed === undefined || columns === undefined) {
      continue;
    }
    const seen = new Set<string>();
    for (const column of listed) {
      const of = `column "${column}" of relation "${name}"`;
      if (!columns.includes(column)) {
        return {
          _tag: "Column",
          at,
          code: "UndeclaredColumn",
          column,
          reason: `${of} does not exist`,
        };
      }
      if (seen.has(column)) {
        return {
          _tag: "Column",
          at,
          code: "DuplicateColumn",
          column,
          reason: `${of} appears more than once`,
        };
      }
      seen.add(column);
    }
  }
  return undefined;
};
