import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import type { AlterTable } from "../codecs/alter-table.ts";
import { setTriggerState } from "./alterations.ts";
import type { Structure } from "./alterations.ts";
import { parentsFirst } from "./inheritance.ts";
import { partitionLinkOf } from "./partitions.ts";
import {
  enabledKey,
  internalStateKeys,
  isTriggerState,
  mapTableConstraints,
  modeOfState,
  triggerStateOf,
  withConstraintState,
  withTriggerState,
} from "./trigger-states.ts";
import type { TriggerMode, TriggerState } from "./trigger-states.ts";
import {
  internalSlots,
  orderTriggers,
  reproducible,
  unreproducibleStatesMessage,
} from "./triggers.ts";

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * The `ALTER TABLE … ENABLE | DISABLE TRIGGER` statements that give a model its trigger states,
 * for the end of a document. Per table, `… TRIGGER ALL` sets its internal triggers, and the user
 * triggers with them; the user triggers whose desired state differs are then written, as one
 * `… TRIGGER USER` when they all share one state, else by name in name order. Internal triggers in
 * more than one mode, or in a mode `ALL` cannot give, are refused.
 */
export const stateStatements = (
  model: DatabaseSchema,
): Effect.Effect<readonly AlterTable[], EncodeError> =>
  Effect.gen(function* () {
    const internal = internalSlots(model);
    const statements: AlterTable[] = [];
    const triggers = orderTriggers(model);
    // On a partition tree a statement on a table also sets the clones below it (ADR 0056
    // Decision 8.4). The statements are then simulated, a parent first: each table is written what
    // the statements before it left different. Other models start from `origin` everywhere.
    const simulated = model.tables.some((item) => partitionLinkOf(item) !== undefined)
      ? originStructure(model)
      : undefined;
    for (const table of simulated === undefined ? model.tables : parentsFirst(model.tables)) {
      const identity = table.identity;
      const slots = internal.get(tableKey(identity)) ?? [];
      if (!reproducible(slots)) {
        return yield* refuse(unreproducibleStatesMessage(identity, slots));
      }
      const [uniform] = new Set(slots.map(({ state }) => state));
      const own = triggers.filter((trigger) => tableKey(trigger.target) === tableKey(identity));
      for (const trigger of own) {
        const value = (trigger.definition as { readonly enabled?: unknown })[enabledKey];
        if (value !== undefined && !isTriggerState(value)) {
          return yield* refuse(`Trigger ${trigger.name} has a malformed definition`);
        }
      }
      const head = { schema: identity.schema!, table: identity.name };
      const statement = (
        mode: TriggerMode,
        trigger: "ALL" | "USER" | { readonly name: string },
      ) => {
        statements.push({
          _tag: "AlterTable",
          actions: [{ _tag: "SetTriggerState", mode, trigger }],
          ...head,
        });
        if (simulated !== undefined) {
          setTriggerState(simulated, identity, trigger, mode);
        }
      };
      const key = tableKey(identity);
      if (
        simulated === undefined
          ? uniform !== undefined
          : slots.length > 0 &&
            (
              internalSlots({ tables: [...simulated.relations.values()] } as DatabaseSchema).get(
                key,
              ) ?? []
            ).some(({ state }) => state !== uniform)
      ) {
        statement(modeOfState(uniform), "ALL");
      }
      // `ALL` set every user trigger to the mode of the internal ones.
      const baseline = (name: string): TriggerState | undefined => {
        const found = simulated?.triggers.get(JSON.stringify([key, name]));
        return simulated === undefined
          ? uniform
          : found === undefined
            ? undefined
            : triggerStateOf(found);
      };
      const wanted = own.map((trigger) => ({ name: trigger.name, state: triggerStateOf(trigger) }));
      const differing = wanted.filter(({ name, state }) => state !== baseline(name));
      const first = differing[0];
      if (
        first !== undefined &&
        differing.length === wanted.length &&
        differing.every(({ state }) => state === first.state) &&
        (first.state === undefined || first.state === "disabled")
      ) {
        statement(modeOfState(first.state), "USER");
      } else {
        for (const { name, state } of differing) {
          statement(modeOfState(state), { name });
        }
      }
    }
    return statements;
  });

/** The structure of a model with every trigger in `origin` mode, as its statements leave it. */
const originStructure = (model: DatabaseSchema): Structure => {
  const relations = new Map(
    model.tables.map(
      (table) =>
        [
          tableKey(table.identity),
          mapTableConstraints(table, (item) =>
            internalStateKeys.reduce(
              (kept, key) => withConstraintState(kept, key, undefined),
              item,
            ),
          ),
        ] as const,
    ),
  );
  const triggers = new Map(
    (model.triggers ?? []).map(
      (trigger) =>
        [
          JSON.stringify([tableKey(trigger.target), trigger.name]),
          withTriggerState(trigger, undefined),
        ] as const,
    ),
  );
  return {
    comments: new Map(),
    declaredExternalFunctions: [],
    enums: new Map(),
    externalTables: [],
    functions: new Map(),
    indexes: new Map(),
    relations,
    sequences: new Map(),
    tableIndexes: new Map(),
    triggers,
    views: new Map(),
  };
};
