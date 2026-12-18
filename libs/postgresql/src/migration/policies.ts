// Policies in a migration (ADR 0061 Decision 2.5). A policy is dropped before anything it reads or is
// on goes or changes (phase 2c, with the triggers and rules) and written after everything it names
// exists in its final form (phase 12a, after the rules): see "Policies in a migration" in
// `libs/postgresql/DEVELOPMENT.md`.

import { policyKey, schemaValueEqual } from "@uncutsql/core";
import type { DatabasePolicy, DatabaseSchema, MigrationProcedure } from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import { policyParts, policyRelations } from "../model/policies.ts";
import { resolvedTableKey } from "./names.ts";
import type { MigrationOperation } from "./plan.ts";

/** How the after model's policy is written. */
type Mode = "alter" | "create";

const keyOf = (policy: DatabasePolicy): string => policyKey(policy);

const definitionOf = (policy: DatabasePolicy): Readonly<Record<string, unknown>> =>
  policy.definition as Readonly<Record<string, unknown>>;

/** Whether `a` and `b` hold the same value under `key`; an absent value equals only an absent one. */
const sameAt = (a: DatabasePolicy, b: DatabasePolicy, key: string): boolean => {
  const left = definitionOf(a)[key];
  const right = definitionOf(b)[key];
  return left === undefined || right === undefined
    ? left === right
    : schemaValueEqual(left as never, right as never);
};

/** Whether the policy reads one of `columns` of its own table, by the names its expressions use. */
const readsColumn = (policy: DatabasePolicy, columns: ReadonlySet<string> | undefined): boolean => {
  if (columns === undefined || columns.size === 0) {
    return false;
  }
  const text = JSON.stringify(policyParts(policy));
  return [...columns].some((column) => text.includes(`"column":${JSON.stringify(column)}`));
};

/**
 * What `ALTER POLICY` cannot do: change the command or `PERMISSIVE`/`RESTRICTIVE`, and remove a
 * `USING` or a `WITH CHECK` (PostgreSQL 18, `AlterPolicy`, policy.c).
 */
const needsRecreation = (before: DatabasePolicy, after: DatabasePolicy): boolean =>
  !sameAt(before, after, "command") ||
  !sameAt(before, after, "restrictive") ||
  (definitionOf(before)["using"] !== undefined && definitionOf(after)["using"] === undefined) ||
  (definitionOf(before)["check"] !== undefined && definitionOf(after)["check"] === undefined);

/** The statements of the policies: `drops` in phase 2c, `writes` after the rules. */
export const policyOperations = ({
  after,
  before,
  blocked,
  changed,
  gone,
  procedures,
  removedColumns,
  renamedBefore,
  retypedColumns,
  statements,
}: {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  /** `policyKey`s of the before policies that call a function this migration drops or recreates. */
  readonly blocked: ReadonlySet<string>;
  /** Before relations (resolved keys) that are dropped, created again or changed in a way that rebuilds what reads them. */
  readonly changed: ReadonlySet<string>;
  /** Before relations (resolved keys) whose drop takes the policies on them. */
  readonly gone: ReadonlySet<string>;
  readonly procedures: readonly MigrationProcedure[];
  /** Before table key → names of the columns the migration drops. */
  readonly removedColumns: ReadonlyMap<string, ReadonlySet<string>>;
  /** The before model after the table renames, policy by policy as `before`. */
  readonly renamedBefore: DatabaseSchema;
  /** After table key → names of the columns whose type the migration changes. */
  readonly retypedColumns: ReadonlyMap<string, ReadonlySet<string>>;
  /** The statements of the after model, with the policies' in order. */
  readonly statements: readonly Statement[];
}): {
  readonly drops: readonly MigrationOperation[];
  /** `policyKey`s of the before policies the migration drops, explicitly or with their table. */
  readonly released: ReadonlySet<string>;
  readonly writes: readonly MigrationOperation[];
} => {
  const removed = new Set<string>();
  const altered = new Map<string, DatabasePolicy>();
  const created = new Set<string>();
  for (const procedure of procedures) {
    if (procedure._tag === "DropPolicy") {
      removed.add(keyOf(procedure.policy));
    } else if (procedure._tag === "AlterPolicy") {
      altered.set(keyOf(procedure.before), procedure.after);
    } else if (procedure._tag === "CreatePolicy") {
      created.add(keyOf(procedure.policy));
    }
  }
  const drops: MigrationOperation[] = [];
  const released = new Set<string>();
  /** After `policyKey` → how it is written and the policy it starts from. */
  const modes = new Map<
    string,
    { readonly mode: Mode; readonly state: DatabasePolicy | undefined }
  >();
  for (const key of created) {
    modes.set(key, { mode: "create", state: undefined });
  }
  const afterPolicies = new Map((after.policies ?? []).map((policy) => [keyOf(policy), policy]));
  for (const [index, policy] of (before.policies ?? []).entries()) {
    const key = keyOf(policy);
    const renamed = (renamedBefore.policies ?? [])[index] ?? policy;
    const next = altered.get(key) ?? renamed;
    const target = resolvedTableKey(policy.target);
    const implicit = gone.has(target);
    const drop = (): void => {
      released.add(key);
      if (!implicit) {
        drops.push({
          _tag: "DropPolicy",
          name: policy.name,
          table: { name: policy.target.name, schema: policy.target.schema! },
        });
      }
    };
    if (removed.has(key)) {
      drop();
      continue;
    }
    const wanted = afterPolicies.get(keyOf(next));
    if (wanted === undefined) {
      continue;
    }
    const disturbed =
      blocked.has(key) ||
      changed.has(target) ||
      policyRelations(policy).some((relation) => changed.has(resolvedTableKey(relation))) ||
      readsColumn(policy, removedColumns.get(target)) ||
      readsColumn(renamed, retypedColumns.get(resolvedTableKey(wanted.target))) ||
      needsRecreation(renamed, wanted);
    if (disturbed) {
      drop();
      modes.set(keyOf(wanted), { mode: "create", state: undefined });
    } else if (
      !sameAt(renamed, wanted, "roles") ||
      !sameAt(renamed, wanted, "using") ||
      !sameAt(renamed, wanted, "check")
    ) {
      modes.set(keyOf(wanted), { mode: "alter", state: renamed });
    }
  }
  const writes: MigrationOperation[] = [];
  for (const statement of statements) {
    if (statement._tag !== "CreatePolicy") {
      continue;
    }
    const wanted = afterPolicies.get(
      policyKey({
        name: statement.name,
        target: { name: statement.table, schema: statement.schema! },
      }),
    );
    const how = wanted === undefined ? undefined : modes.get(keyOf(wanted));
    if (wanted === undefined || how === undefined) {
      continue;
    }
    if (how.mode === "create") {
      writes.push({ _tag: "CreatePolicy", definition: statement });
      continue;
    }
    const was = how.state!;
    writes.push({
      _tag: "AlterPolicy",
      statement: {
        _tag: "AlterPolicyChange",
        // Only a new or changed expression is written; a removed one needs a new policy.
        ...(statement.check === undefined || sameAt(was, wanted, "check")
          ? {}
          : { check: statement.check }),
        name: statement.name,
        // A removed `TO` is `TO PUBLIC`.
        ...(sameAt(was, wanted, "roles")
          ? {}
          : { roles: statement.roles ?? [{ _tag: "Public" as const }] }),
        schema: statement.schema!,
        table: statement.table,
        ...(statement.using === undefined || sameAt(was, wanted, "using")
          ? {}
          : { using: statement.using }),
      },
    });
  }
  return { drops, released, writes };
};
