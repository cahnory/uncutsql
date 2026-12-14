import { Effect } from "effect";

import { tableKey, triggerKey } from "@uncutsql/core";
import type { Constraint, DatabaseSchema, TableIdentity } from "@uncutsql/core";
import { stringList } from "@uncutsql/core/utils";

import { defaultNamespace } from "../model/identity.ts";
import { foreignKeySides, foreignKeysOf } from "../model/partition-foreign-keys.ts";
import {
  actionTriggersKey,
  checkTriggersKey,
  hasRecheckTrigger,
  isForeignKeyConstraint,
  isTriggerState,
  modeOfState,
  recheckTriggerKey,
  triggerStateOf,
} from "../model/trigger-states.ts";
import type { TriggerState } from "../model/trigger-states.ts";
import { orderTriggers, unreproducibleStatesMessage } from "../model/triggers.ts";
import { constraintSlot } from "./comments.ts";
import { excludeColumns } from "./names.ts";
import type { MigrationDiagnostic, MigrationOperation, MigrationPlanError } from "./plan.ts";

/*
 * The trigger states a migration writes (ADR 0056 Decision 8.4). PostgreSQL creates every trigger
 * it adds in `origin` mode, so the states of the after model are written after the migration's
 * last statement: per table, `ENABLE | DISABLE TRIGGER ALL` when an internal trigger is created or
 * changes, then the user triggers by `USER` or by name. A state that static SQL cannot reproduce
 * is `UnreproducibleTriggerState`.
 */

export interface TriggerStateInput {
  readonly after: DatabaseSchema;
  /** Tables the migration creates, by resolved key. */
  readonly created: ReadonlySet<string>;
  /** Slots (`constraintSlot`) of constraints the migration adds or adds again. */
  readonly createdConstraints: ReadonlySet<string>;
  /** Slot of a kept constraint → the before constraint it continues. */
  readonly keptConstraints: ReadonlyMap<string, Constraint>;
  /** The physical constraints of a table of the after model. */
  readonly physical: (
    table: DatabaseSchema["tables"][number],
  ) => Effect.Effect<readonly Constraint[], MigrationPlanError>;
  readonly resolvedKey: (identity: TableIdentity) => string;
  /** Per table key, the columns an `ALTER COLUMN … TYPE` rewrites (it resets their keys' triggers). */
  readonly rewritten: ReadonlyMap<string, ReadonlySet<string>>;
  /** The state of each kept user trigger before the migration, by its after `triggerKey`. */
  readonly triggerBefore: ReadonlyMap<string, TriggerState | undefined>;
  /** `triggerKey`s of the after model that the migration creates. */
  readonly triggerCreates: ReadonlySet<string>;
}

interface Slot {
  readonly current: TriggerState | undefined;
  readonly label: string;
  readonly wanted: TriggerState | undefined;
}

const stateOf = (value: unknown): TriggerState | undefined =>
  isTriggerState(value) ? value : undefined;

const nameOf = (item: Constraint): string => String(item.properties["name"]);

/** The `ALTER TABLE … ENABLE | DISABLE TRIGGER` operations of the after model, and refusals. */
export const triggerStateOperations = (
  input: TriggerStateInput,
): Effect.Effect<
  {
    readonly diagnostics: readonly MigrationDiagnostic[];
    readonly operations: readonly MigrationOperation[];
  },
  MigrationPlanError
> =>
  Effect.gen(function* () {
    const { after, resolvedKey } = input;
    const slots = new Map<string, Slot[]>();
    const add = (key: string, slot: Slot) => slots.set(key, [...(slots.get(key) ?? []), slot]);
    const relations = new Map(after.tables.map((item) => [tableKey(item.identity), item] as const));
    for (const table of after.tables) {
      const key = resolvedKey(table.identity);
      const rewritten = input.rewritten.get(key);
      const entries = foreignKeysOf(table);
      for (const item of yield* input.physical(table)) {
        const foreignKey = isForeignKeyConstraint(item);
        if (!foreignKey && !hasRecheckTrigger(item)) {
          continue;
        }
        const name = nameOf(item);
        const kept = input.keptConstraints.get(constraintSlot(table.identity, name));
        const reset =
          kept === undefined ||
          input.created.has(key) ||
          input.createdConstraints.has(constraintSlot(table.identity, name)) ||
          (!foreignKey &&
            [
              ...stringList(item.properties["columns"]),
              ...stringList(item.properties["include"]),
              ...excludeColumns(item),
            ].some((column) => rewritten?.has(column)));
        const current = (property: string) =>
          reset ? undefined : stateOf(kept?.properties[property]);
        if (foreignKey) {
          const label = `foreign key ${name}`;
          // A clone has one side of the triggers (ADR 0056 Decision 5.8).
          const entry = entries.find((candidate) => candidate.name === name);
          const sides =
            entry === undefined
              ? { action: true, check: true }
              : foreignKeySides(relations, table, entry);
          if (sides.check) {
            add(key, {
              current: current(checkTriggersKey),
              label: `${label} (check)`,
              wanted: stateOf(item.properties[checkTriggersKey]),
            });
          }
          if (sides.action) {
            add(
              resolvedKey({
                name: String(item.properties["table"]),
                schema: String(item.properties["schema"]),
              }),
              {
                current: current(actionTriggersKey),
                label: `${label} of ${table.identity.schema ?? defaultNamespace}.${table.identity.name} (action)`,
                wanted: stateOf(item.properties[actionTriggersKey]),
              },
            );
          }
        } else {
          add(key, {
            current: current(recheckTriggerKey),
            label: `${item.kind === "PrimaryKey" ? "primary key" : item.kind === "Exclude" ? "exclusion constraint" : "unique constraint"} ${name}`,
            wanted: stateOf(item.properties[recheckTriggerKey]),
          });
        }
      }
    }
    const operations: MigrationOperation[] = [];
    const diagnostics: MigrationDiagnostic[] = [];
    const triggers = orderTriggers(after);
    for (const table of after.tables) {
      const identity = table.identity;
      const key = resolvedKey(identity);
      const own = slots.get(key) ?? [];
      const head = { name: identity.name, schema: identity.schema ?? defaultNamespace };
      const statement = (
        mode: ReturnType<typeof modeOfState>,
        trigger: "ALL" | "USER" | { readonly name: string },
      ) =>
        operations.push({
          _tag: "AlterTable",
          action: { _tag: "SetTriggerState", mode, trigger },
          table: head,
        });
      let baseline: TriggerState | undefined;
      let allSet = false;
      if (own.some(({ current, wanted }) => current !== wanted)) {
        const wanted = new Set(own.map((item) => item.wanted));
        const [uniform] = [...wanted];
        if (wanted.size > 1 || (uniform !== undefined && uniform !== "disabled")) {
          diagnostics.push({
            code: "UnreproducibleTriggerState",
            message: unreproducibleStatesMessage(
              identity,
              own.map(({ label, wanted: state }) => ({ label, state })),
            ),
            table: head,
          });
          continue;
        }
        statement(modeOfState(uniform), "ALL");
        baseline = uniform;
        allSet = true;
      }
      const users = triggers
        .filter((trigger) => resolvedKey(trigger.target) === key)
        .map((trigger) => {
          const id = triggerKey(trigger);
          return {
            current: allSet
              ? baseline
              : input.triggerCreates.has(id)
                ? undefined
                : input.triggerBefore.get(id),
            name: trigger.name,
            wanted: triggerStateOf(trigger),
          };
        });
      const differing = users.filter(({ current, wanted }) => current !== wanted);
      const first = differing[0];
      if (
        first !== undefined &&
        differing.length === users.length &&
        differing.every(({ wanted }) => wanted === first.wanted) &&
        (first.wanted === undefined || first.wanted === "disabled")
      ) {
        statement(modeOfState(first.wanted), "USER");
      } else {
        for (const { name, wanted } of differing) {
          statement(modeOfState(wanted), { name });
        }
      }
    }
    return { diagnostics, operations };
  });
