// Subscriptions in a migration (ADR 0073 Decision 12.4). A subscription is the last object of the
// structure. A new one is `CREATE SUBSCRIPTION … WITH (connect = false, …)`, which runs in the
// migration transaction and leaves the subscription disabled, without a slot, then `ENABLE` when
// the model is enabled: the migration warns with `SubscriptionNotConnected`. The other changes are `ALTER SUBSCRIPTION` forms that run in a
// transaction (`refresh = false` for publication lists). A removed subscription is `DROP
// SUBSCRIPTION`, which the driver refuses until the operational roadmap gives it a path. A rename
// is a drop and a create. A subscription holds no local data and depends on no local object.

import type { DatabaseSubscription } from "@uncutsql/core";

import type { AlterSubscription, SubscriptionParameters } from "../codecs/subscription.ts";
import { subscriptionState, subscriptionStatements } from "../model/subscriptions.ts";
import type { SubscriptionState } from "../model/subscriptions.ts";
import type { MigrationOperation, MigrationWarning } from "./plan.ts";

/** The operations of the subscriptions. */
export interface SubscriptionOperations {
  /** `DROP SUBSCRIPTION` of what is removed or recreated. */
  readonly drops: readonly MigrationOperation[];
  /** Warnings of the subscriptions the migration creates. */
  readonly warnings: readonly MigrationWarning[];
  /** Creates and changes, after everything else of the structure. */
  readonly writes: readonly MigrationOperation[];
}

/** `SET (…)` of the parameters that differ, those a block allows and those it does not apart. */
const parameterChanges = (
  was: SubscriptionState,
  now: SubscriptionState,
): { readonly slot: SubscriptionParameters; readonly stored: SubscriptionParameters } => {
  // A parameter back to its default is set to it: the replay and the engine keep what was set.
  const stored: SubscriptionParameters = {
    ...(was.binary === now.binary ? {} : { binary: now.binary }),
    ...(was.disableOnError === now.disableOnError ? {} : { disableOnError: now.disableOnError }),
    ...(was.origin === now.origin ? {} : { origin: now.origin }),
    ...(was.passwordRequired === now.passwordRequired
      ? {}
      : { passwordRequired: now.passwordRequired }),
    ...(was.runAsOwner === now.runAsOwner ? {} : { runAsOwner: now.runAsOwner }),
    ...(was.slotName === now.slotName ? {} : { slotName: now.slotName ?? null }),
    ...(was.streaming === now.streaming ? {} : { streaming: now.streaming }),
    ...(was.synchronousCommit === now.synchronousCommit
      ? {}
      : { synchronousCommit: now.synchronousCommit }),
  };
  // `failover` and `two_phase` change the slot: PostgreSQL refuses them in a transaction block and
  // the driver names the statement.
  const slot: SubscriptionParameters = {
    ...(was.failover === now.failover ? {} : { failover: now.failover }),
    ...(was.twoPhase === now.twoPhase ? {} : { twoPhase: now.twoPhase }),
  };
  return { slot, stored };
};

const created = (item: DatabaseSubscription): readonly MigrationOperation[] => {
  const written = subscriptionStatements([item]);
  if ("error" in written) {
    return [];
  }
  return written.statements.flatMap((statement): MigrationOperation[] =>
    statement._tag === "CreateSubscription"
      ? [{ _tag: "CreateSubscription", definition: statement }]
      : statement._tag === "AlterSubscriptionState" || statement._tag === "AlterSubscriptionOwner"
        ? [{ _tag: "AlterSubscription", statement }]
        : [],
  );
};

/** The operations of the subscriptions of the migration. */
export const subscriptionOperations = (input: {
  readonly after: readonly DatabaseSubscription[];
  readonly before: readonly DatabaseSubscription[];
}): SubscriptionOperations => {
  const old = new Map(input.before.map((item) => [item.name, item]));
  const next = new Map(input.after.map((item) => [item.name, item]));
  const drops: MigrationOperation[] = [];
  const warnings: MigrationWarning[] = [];
  const writes: MigrationOperation[] = [];
  const alter = (statement: AlterSubscription) =>
    writes.push({ _tag: "AlterSubscription", statement });

  for (const [name, was] of old) {
    const now = next.get(name);
    const wasState = subscriptionState(name, was.definition);
    const nowState = now === undefined ? undefined : subscriptionState(name, now.definition);
    if (now === undefined || wasState === undefined || nowState === undefined) {
      drops.push({ _tag: "DropSubscription", name });
      continue;
    }
    // A subscription stops before its slot or its parameters change.
    if (wasState.enabled && !nowState.enabled) {
      alter({ _tag: "AlterSubscriptionState", enabled: false, name });
    }
    if (wasState.connection !== nowState.connection) {
      alter({ _tag: "AlterSubscriptionConnection", connection: nowState.connection, name });
    }
    if (
      wasState.publications.length !== nowState.publications.length ||
      wasState.publications.some((item, at) => item !== nowState.publications[at])
    ) {
      alter({
        _tag: "AlterSubscriptionPublications",
        action: "SET",
        name,
        publications: nowState.publications,
        refresh: false,
      });
    }
    const { slot, stored } = parameterChanges(wasState, nowState);
    if (Object.keys(stored).length > 0) {
      alter({ _tag: "AlterSubscriptionParameters", name, parameters: stored });
    }
    if (Object.keys(slot).length > 0) {
      alter({ _tag: "AlterSubscriptionParameters", name, parameters: slot });
    }
    if (!wasState.enabled && nowState.enabled) {
      alter({ _tag: "AlterSubscriptionState", enabled: true, name });
    }
    if (wasState.owner !== nowState.owner) {
      alter({
        _tag: "AlterSubscriptionOwner",
        name,
        role: nowState.owner ?? "CURRENT_USER",
      });
    }
  }
  for (const [name, item] of next) {
    if (!old.has(name)) {
      const operations = created(item);
      writes.push(...operations);
      if (operations.length > 0) {
        const enabled = subscriptionState(name, item.definition)?.enabled === true;
        warnings.push({
          code: "SubscriptionNotConnected",
          message: enabled
            ? `Subscription ${name} is created with connect = false and enabled: the replication slot and the first ALTER SUBSCRIPTION ${name} REFRESH PUBLICATION happen outside the migration, and its worker waits for the slot.`
            : `Subscription ${name} is created with connect = false: the replication slot and the first ALTER SUBSCRIPTION ${name} REFRESH PUBLICATION happen outside the migration.`,
          table: { name },
        });
      }
    }
  }
  return { drops, warnings, writes };
};
