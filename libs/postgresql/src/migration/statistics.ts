// Extended statistics in a migration (ADR 0061 Decisions 2.5 and 14.2). A statistics object is
// dropped before anything it reads goes or changes (phase 2c, with the policies) and written after
// everything it names exists in its final form (phase 12a, after the policies): see "Statistics
// in a migration" in `libs/postgresql/DEVELOPMENT.md`.

import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, statisticsKey } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseStatistics, MigrationProcedure } from "@uncutsql/core";

import { ownerOption } from "../model/identity.ts";
import { statisticsParts, statisticsSyntax, statisticsTargetOption } from "../model/statistics.ts";
import { resolvedTableKey } from "./names.ts";
import type { MigrationOperation } from "./plan.ts";

/** What `ALTER STATISTICS` sets: the owner and the statistics target. */
const settings = [ownerOption, statisticsTargetOption];

const definitionOf = (item: DatabaseStatistics): Readonly<Record<string, never>> =>
  item.definition as Readonly<Record<string, never>>;

/** The definition without what `ALTER STATISTICS` sets. */
const withoutSettings = (item: DatabaseStatistics): Readonly<Record<string, never>> =>
  Object.fromEntries(
    Object.entries(definitionOf(item)).filter(([key]) => !settings.includes(key)),
  ) as Readonly<Record<string, never>>;

/** Whether the statistics read the column `name` of their table, as a term or in an expression. */
const readsColumn = (
  item: DatabaseStatistics,
  columns: ReadonlySet<string> | undefined,
): boolean => {
  if (columns === undefined || columns.size === 0) {
    return false;
  }
  const { columns: listed, expressions } = statisticsParts(item);
  const text = JSON.stringify(expressions);
  return [...columns].some(
    (column) => listed.includes(column) || text.includes(`"column":${JSON.stringify(column)}`),
  );
};

/** The statements of the statistics: `drops` in phase 2c, `writes` after the policies. */
export const statisticsOperations = ({
  after,
  before,
  blocked,
  gone,
  procedures,
  removedColumns,
  renamedBefore,
  retypedColumns,
}: {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  /** `statisticsKey`s of the before statistics that call a function this migration drops or recreates. */
  readonly blocked: ReadonlySet<string>;
  /** Before relations (resolved keys) whose drop takes their statistics, also when they are created again. */
  readonly gone: ReadonlySet<string>;
  readonly procedures: readonly MigrationProcedure[];
  /** Before table key → names of the columns the migration drops. */
  readonly removedColumns: ReadonlyMap<string, ReadonlySet<string>>;
  /** The before model after the table and column renames, statistics by statistics as `before`. */
  readonly renamedBefore: DatabaseSchema;
  /** After table key → names of the columns whose type the migration changes. */
  readonly retypedColumns: ReadonlyMap<string, ReadonlySet<string>>;
}): Effect.Effect<
  {
    readonly drops: readonly MigrationOperation[];
    /** `statisticsKey`s of the before statistics the migration drops, explicitly or with their table. */
    readonly released: ReadonlySet<string>;
    readonly writes: readonly MigrationOperation[];
  },
  EncodeError
> =>
  Effect.gen(function* () {
    const removed = new Set<string>();
    const created = new Set<string>();
    for (const procedure of procedures) {
      if (procedure._tag === "DropStatistics") {
        removed.add(statisticsKey(procedure.statistics));
      } else if (procedure._tag === "CreateStatistics") {
        created.add(statisticsKey(procedure.statistics));
      }
    }
    const drops: MigrationOperation[] = [];
    const released = new Set<string>();
    /** After `statisticsKey` → how it is written and the statistics it starts from. */
    const modes = new Map<
      string,
      { readonly mode: "alter" | "create"; readonly state: DatabaseStatistics | undefined }
    >();
    for (const key of created) {
      modes.set(key, { mode: "create", state: undefined });
    }
    const afterStatistics = new Map(
      (after.statistics ?? []).map((item) => [statisticsKey(item), item]),
    );
    for (const [index, item] of (before.statistics ?? []).entries()) {
      const key = statisticsKey(item);
      const renamed = (renamedBefore.statistics ?? [])[index] ?? item;
      const target = resolvedTableKey(item.target);
      const implicit = gone.has(target);
      const drop = (): void => {
        released.add(key);
        if (!implicit) {
          drops.push({ _tag: "DropStatistics", name: item.name, schema: item.identity.schema! });
        }
      };
      if (removed.has(key)) {
        drop();
        continue;
      }
      const wanted = afterStatistics.get(key);
      if (wanted === undefined) {
        continue;
      }
      // A column it reads that goes takes the object with it, and so does its table; a function
      // it calls that goes or is created again blocks the drop of that function.
      const disturbed =
        implicit || blocked.has(key) || readsColumn(item, removedColumns.get(target));
      if (disturbed || !schemaValueEqual(withoutSettings(renamed), withoutSettings(wanted))) {
        drop();
        modes.set(key, { mode: "create", state: undefined });
      } else if (
        readsColumn(renamed, retypedColumns.get(resolvedTableKey(wanted.target))) &&
        statisticsParts(wanted).target !== undefined
      ) {
        // `ALTER COLUMN TYPE` rebuilds the object and keeps its owner, not its statistics target
        // (PostgreSQL 18.7, checked natively).
        const { [statisticsTargetOption]: _target, ...definition } = definitionOf(renamed);
        modes.set(key, { mode: "alter", state: { ...renamed, definition } });
      } else if (!schemaValueEqual(definitionOf(renamed), definitionOf(wanted))) {
        modes.set(key, { mode: "alter", state: renamed });
      }
    }
    const writes: MigrationOperation[] = [];
    for (const wanted of after.statistics ?? []) {
      const how = modes.get(statisticsKey(wanted));
      if (how === undefined) {
        continue;
      }
      const statements = yield* statisticsSyntax(wanted);
      if (how.mode === "create") {
        for (const statement of statements) {
          writes.push(
            statement._tag === "CreateStatistics"
              ? { _tag: "CreateStatistics", definition: statement }
              : { _tag: "AlterStatistics", statement },
          );
        }
        continue;
      }
      const was = statisticsParts(how.state!);
      const now = statisticsParts(wanted);
      const name = { name: wanted.name, schema: wanted.identity.schema! };
      if (was.target !== now.target) {
        writes.push({
          _tag: "AlterStatistics",
          statement: {
            _tag: "AlterStatisticsSetTarget",
            ...name,
            ...(now.target === undefined ? {} : { target: String(now.target) }),
          },
        });
      }
      if (was.owner !== now.owner) {
        // A removed owner is the role that runs the migration, as for the other kinds.
        writes.push({
          _tag: "AlterStatistics",
          statement: { _tag: "AlterStatisticsOwner", ...name, role: now.owner ?? "CURRENT_USER" },
        });
      }
    }
    return { drops, released, writes };
  });
