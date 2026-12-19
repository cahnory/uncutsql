// Event triggers in a migration (ADR 0061 Decision 10.3). One that is removed or rebuilt is
// dropped before any other statement, and one that is added or rebuilt is created after the
// triggers: it fires on the DDL that follows it, and replay does not model that (Decision 10.4).

import { schemaValueEqual } from "@uncutsql/core";
import type { DatabaseEventTrigger, MigrationProcedure } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import { ownerOption } from "../model/identity.ts";
import type { MigrationOperation } from "./plan.ts";

const definitionOf = (trigger: DatabaseEventTrigger): Record<string, unknown> =>
  isRecord(trigger.definition) ? trigger.definition : {};

/** The definition without what `ALTER EVENT TRIGGER` changes: the state and the owner. */
const rebuilt = (trigger: DatabaseEventTrigger) => {
  const { enabled: _enabled, [ownerOption]: _owner, ...rest } = definitionOf(trigger);
  return rest;
};

const modes = { always: "ALWAYS", disabled: "DISABLE", replica: "REPLICA" } as const;

/**
 * The statements of event triggers: `drops` first in the migration, `writes` after the triggers.
 * `blocked` names the event triggers that run a function this migration drops.
 */
export const eventTriggerOperations = ({
  blocked,
  procedures,
  statements,
}: {
  readonly blocked: ReadonlySet<string>;
  readonly procedures: readonly MigrationProcedure[];
  /** The statements of the after model, with the event triggers' in order. */
  readonly statements: readonly Statement[];
}): {
  readonly drops: readonly MigrationOperation[];
  readonly writes: readonly MigrationOperation[];
} => {
  const dropped = new Set<string>();
  const created = new Set<string>();
  const altered: Extract<MigrationOperation, { readonly _tag: "AlterEventTrigger" }>[] = [];
  for (const procedure of procedures) {
    if (procedure._tag === "CreateEventTrigger") {
      created.add(procedure.eventTrigger.name);
    } else if (procedure._tag === "DropEventTrigger") {
      dropped.add(procedure.eventTrigger.name);
    } else if (procedure._tag === "AlterEventTrigger") {
      const { after, before } = procedure;
      if (!schemaValueEqual(rebuilt(before) as never, rebuilt(after) as never)) {
        dropped.add(before.name);
        created.add(after.name);
        continue;
      }
      const was = definitionOf(before);
      const now = definitionOf(after);
      if (was["enabled"] !== now["enabled"]) {
        const enabled = now["enabled"];
        altered.push({
          _tag: "AlterEventTrigger",
          statement: {
            _tag: "AlterEventTriggerState",
            mode: typeof enabled === "string" ? modes[enabled as keyof typeof modes] : "ENABLE",
            name: after.name,
          },
        });
      }
      if (was[ownerOption] !== now[ownerOption]) {
        const owner = now[ownerOption];
        altered.push({
          _tag: "AlterEventTrigger",
          statement: {
            _tag: "AlterEventTriggerOwner",
            name: after.name,
            role: typeof owner === "string" ? owner : "CURRENT_USER",
          },
        });
      }
    }
  }
  const kept = new Set(
    statements.flatMap((statement) =>
      statement._tag === "CreateEventTrigger" ? [statement.name] : [],
    ),
  );
  // A kept event trigger that runs a function dropped here is dropped and created again.
  for (const name of blocked) {
    if (!dropped.has(name)) {
      dropped.add(name);
      if (kept.has(name)) {
        created.add(name);
      }
    }
  }
  const drops = [...dropped].map((name): MigrationOperation => ({
    _tag: "DropEventTrigger",
    name,
  }));
  const writes = statements.flatMap((statement): readonly MigrationOperation[] => {
    if (!created.has((statement as { readonly name?: string }).name ?? "")) {
      return [];
    }
    switch (statement._tag) {
      case "CreateEventTrigger":
        return [{ _tag: "CreateEventTrigger", definition: statement }];
      case "AlterEventTriggerState":
      case "AlterEventTriggerOwner":
        return [{ _tag: "AlterEventTrigger", statement }];
      default:
        return [];
    }
  });
  // The state and owner of a rebuilt event trigger are in its statements.
  return {
    drops,
    writes: [...writes, ...altered.filter((item) => !created.has(item.statement.name))],
  };
};
