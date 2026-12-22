import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { policyKey, tableKey } from "@uncutsql/core";
import type {
  DatabasePolicy,
  DatabaseRule,
  DatabaseSchema,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import type { Grantee } from "../codecs/grant.ts";
import type { CreatePolicy, PolicyCommand } from "../codecs/policy.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { rewriteRelation } from "./column-uses.ts";
import type { RelationChange } from "./column-uses.ts";
import { byRule, dropRulesOn, retargetRules } from "./rules.ts";
import type { ColumnsOf, Entry } from "./scopes.ts";
import { rowSecurityOption } from "./table-options.ts";
import { queryRelations } from "./views.ts";

/*
 * Policies of ADR 0061 Decision 12. A policy's name is unique on its table, so the model identity is
 * `{ schema: target.schema, name }`. `definition` keys: `command` (`select`, `insert`, `update` or
 * `delete`; absent for `ALL`), `restrictive: true` (absent for `PERMISSIVE`), `roles` (the role words
 * as written, folded, `CURRENT_ROLE` as `CURRENT_USER`, deduplicated and sorted; absent for
 * `PUBLIC`, which is the default) and `using` and `check` (resolved expressions, absent when the
 * policy has none). PostgreSQL's catalog keeps `polroles` as a set, so the order and repeats of the
 * list are not told apart; replay checks every role of the list with `resolveRole` (`model/roles.ts`), and the model keeps the words.
 */

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** Whether `item`, found among the dependents of an object, is a policy and not a rule. */
export const isPolicy = (item: DatabasePolicy | DatabaseRule): boolean =>
  !Array.isArray((item.definition as { readonly actions?: unknown }).actions);

/** The policies of the relations `gone`, taken out of `policies`. */
export const dropPoliciesOn = (
  policies: Map<string, DatabasePolicy> | undefined,
  gone: ReadonlySet<string>,
): void => dropRulesOn(policies, gone);

/** The policies of the table `key`, which now has the identity `next`. */
export const retargetPolicies = (
  policies: Map<string, DatabasePolicy> | undefined,
  key: string,
  next: TableIdentity,
): void => retargetRules(policies, key, next, policyKey);

/** What a policy reads: its `USING` and `WITH CHECK` expressions, as the model holds them. */
export const policyParts = (policy: DatabasePolicy): readonly unknown[] => {
  const definition = policy.definition as Readonly<Record<string, unknown>>;
  return [definition["using"], definition["check"]];
};

/**
 * The relations a policy reads, qualified: PostgreSQL records a dependency on each. The table the
 * policy is on is not counted, since its policies go with it.
 */
export const policyRelations = (
  policy: DatabasePolicy,
): readonly { readonly name: string; readonly schema: string }[] =>
  queryRelations(policyParts(policy)).filter(
    (relation) => tableKey(relation) !== tableKey(policy.target),
  );

/**
 * The policy with `change` applied to what it reads, as the rule queries are rewritten: a renamed or
 * moved relation, a renamed column, the table the policy is on included. `used` says whether it
 * reads the changed column.
 */
export const rewritePolicy = (
  policy: DatabasePolicy,
  change: RelationChange,
  read: ColumnsOf,
): { readonly policy: DatabasePolicy; readonly unsupported?: string; readonly used: boolean } => {
  const definition = policy.definition as Readonly<Record<string, SchemaValue>>;
  const own: Entry = {
    columns: read(policy.target.schema!, policy.target.name),
    name: policy.target.name,
    relation: tableKey(policy.target),
    schema: policy.target.schema!,
  };
  const using =
    definition["using"] === undefined
      ? undefined
      : rewriteRelation(definition["using"], change, read, [own]);
  const check =
    definition["check"] === undefined
      ? undefined
      : rewriteRelation(definition["check"], change, read, [own]);
  const unsupported = using?.unsupported ?? check?.unsupported;
  return {
    policy:
      (using === undefined || using.node === definition["using"]) &&
      (check === undefined || check.node === definition["check"])
        ? policy
        : {
            ...policy,
            definition: {
              ...definition,
              ...(using === undefined ? {} : { using: using.node as SchemaValue }),
              ...(check === undefined ? {} : { check: check.node as SchemaValue }),
            },
          },
    ...(unsupported === undefined ? {} : { unsupported }),
    used: (using?.used ?? false) || (check?.used ?? false),
  };
};

/** The commands a policy is for; a policy without one is for all. */
export type PolicyOn = "delete" | "insert" | "select" | "update";

/**
 * The policies of `table` that apply to a statement whose row security checks are those of
 * `commands` (ADR 0061 Decision 12.2): the permissive and the restrictive ones, roles ignored.
 */
export const policiesFor = (
  policies: Iterable<DatabasePolicy> | undefined,
  table: TableIdentity,
  commands: ReadonlySet<PolicyOn>,
): readonly DatabasePolicy[] => {
  const key = tableKey(table);
  return [...(policies ?? [])].filter((policy) => {
    const command = (policy.definition as { readonly command?: unknown }).command;
    return (
      tableKey(policy.target) === key &&
      (command === undefined || commands.has(command as PolicyOn))
    );
  });
};

/** Whether row-level security is enabled on `table`, forced or not (ADR 0056 Decision 2.1). */
export const hasRowSecurity = (table: { readonly options?: Readonly<Record<string, unknown>> }) =>
  table.options?.[rowSecurityOption] === true;

/** Policies by table, then name, as rules are (`byRule`). */
export const byPolicy: (left: DatabasePolicy, right: DatabasePolicy) => number = byRule;

/**
 * The roles of a `TO` list as the model records them, or `undefined` for `PUBLIC`: the words as
 * written (folded unless quoted), `CURRENT_ROLE` and `CURRENT_USER` both as `CURRENT_USER`,
 * deduplicated and sorted. A list with `PUBLIC` is `PUBLIC` (PostgreSQL ignores the other roles
 * with a warning), and so is a role named `public`, which PostgreSQL reads as `PUBLIC` too.
 */
export const policyRoles = (
  roles: readonly Grantee[] | undefined,
): readonly string[] | undefined => {
  if (roles === undefined) {
    return undefined;
  }
  const words = new Set<string>();
  for (const grantee of roles) {
    if (grantee._tag === "Public" || grantee.role === "public") {
      return undefined;
    }
    words.add(grantee.role === "CURRENT_ROLE" ? "CURRENT_USER" : grantee.role);
  }
  return [...words].toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
};

/** The `definition` of a policy from what the statement read, expressions resolved. */
export const policyDefinition = (
  statement: Pick<CreatePolicy, "command" | "restrictive">,
  parts: {
    readonly check?: unknown;
    readonly roles?: readonly string[] | undefined;
    readonly using?: unknown;
  },
): Record<string, SchemaValue> => ({
  ...(statement.command === undefined ? {} : { command: statement.command.toLowerCase() }),
  ...(statement.restrictive === true ? { restrictive: true } : {}),
  ...(parts.roles === undefined ? {} : { roles: [...parts.roles] }),
  ...(parts.using === undefined ? {} : { using: parts.using as SchemaValue }),
  ...(parts.check === undefined ? {} : { check: parts.check as SchemaValue }),
});

const policyKeys = new Set(["check", "command", "restrictive", "roles", "using"]);
const commands = new Set<string>(["delete", "insert", "select", "update"]);

/** The `CREATE POLICY` of a policy of the model; the encoder judges what it names. */
const policySyntax = (policy: DatabasePolicy): Effect.Effect<CreatePolicy, EncodeError> =>
  Effect.gen(function* () {
    const definition: unknown = policy.definition;
    if (
      !isRecord(policy) ||
      !isRecord(definition) ||
      !isRecord(policy.target) ||
      typeof policy.target.schema !== "string" ||
      typeof policy.name !== "string"
    ) {
      return yield* refuse("Database model contains malformed policies");
    }
    const label = `Policy ${policy.name} on ${policy.target.name}`;
    if (Object.keys(definition).some((key) => !policyKeys.has(key))) {
      return yield* refuse(`${label} has a definition key PostgreSQL does not write`);
    }
    const command = definition["command"];
    if (command !== undefined && (typeof command !== "string" || !commands.has(command))) {
      return yield* refuse(`${label} has a command PostgreSQL does not write`);
    }
    if (definition["restrictive"] !== undefined && definition["restrictive"] !== true) {
      return yield* refuse(`${label} has a restrictive flag other than true`);
    }
    const roles = definition["roles"];
    if (
      roles !== undefined &&
      (!Array.isArray(roles) ||
        roles.length === 0 ||
        roles.some((role) => typeof role !== "string"))
    ) {
      return yield* refuse(`${label} has a malformed list of roles`);
    }
    return {
      _tag: "CreatePolicy",
      ...(definition["check"] === undefined
        ? {}
        : { check: definition["check"] as unknown as Expression }),
      ...(command === undefined
        ? {}
        : { command: (command as string).toUpperCase() as PolicyCommand }),
      name: policy.name,
      ...(definition["restrictive"] === true ? { restrictive: true as const } : {}),
      ...(roles === undefined
        ? {}
        : {
            roles: (roles as readonly string[]).map((role): Grantee => ({ _tag: "Role", role })),
          }),
      schema: policy.target.schema,
      table: policy.target.name,
      ...(definition["using"] === undefined
        ? {}
        : { using: definition["using"] as unknown as Expression }),
    };
  });

/** The `CREATE POLICY` of every policy of a model, in policy order. */
export const policyStatements = (
  model: DatabaseSchema,
): Effect.Effect<readonly CreatePolicy[], EncodeError> =>
  Effect.gen(function* () {
    const policies: unknown = model.policies;
    if (policies !== undefined && !Array.isArray(policies)) {
      return yield* refuse("Database model contains malformed policies");
    }
    return yield* Effect.forEach([...(model.policies ?? [])].sort(byPolicy), policySyntax);
  });

let builtinSets: ReadonlySet<string> | undefined;

/** The built-in functions all of whose overloads return a set. */
const builtinSetNames = (): ReadonlySet<string> => {
  if (builtinSets === undefined) {
    const all = builtinFunctions();
    builtinSets = new Set(
      all
        .filter((fn) => fn.setReturning)
        .map((fn) => fn.name)
        .filter((name) => all.every((fn) => fn.name !== name || fn.setReturning)),
    );
  }
  return builtinSets;
};

/**
 * The name of a built-in set-returning function that `node` calls outside a subquery, which
 * PostgreSQL refuses in a policy expression (`check_srf_call_placement`, parse_func.c), or
 * `undefined`. `declared` says whether the document declares a function of that name, which the
 * call may mean instead.
 */
export const setReturningCall = (
  node: unknown,
  declared: (name: string) => boolean,
): string | undefined => {
  if (Array.isArray(node)) {
    return node
      .map((item) => setReturningCall(item, declared))
      .find((found) => found !== undefined);
  }
  if (!isRecord(node) || node["_tag"] === "Query" || node["_tag"] === "SelectCore") {
    return undefined;
  }
  const name = node["name"];
  if (
    node["_tag"] === "FunctionCall" &&
    typeof name === "string" &&
    (node["schema"] === undefined || node["schema"] === "pg_catalog") &&
    builtinSetNames().has(name) &&
    !declared(name)
  ) {
    return name;
  }
  return setReturningCall(Object.values(node), declared);
};
