// The role statements of replay (ADR 0074 Decisions 4.1, 4.2 and 4.4) and the cluster state they
// keep: the roles replay created, the memberships, the external names dropped or renamed away and
// the environment changes. Messages and the order of the checks are those of PostgreSQL 18.7
// (`CreateRole`, `AlterRole`, `RenameRole`, `DropRole` and `AddRoleMems` of `user.c`, and the
// `RoleId` rules of `gram.y`). A refused statement changes nothing.
import type { DatabaseEnvironment, EnvironmentChange, SchemaValue } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type {
  AlterRole,
  AlterRoleRename,
  CreateRole,
  DropRole,
  RoleOption,
} from "../codecs/role.ts";
import { renameRoleReferences, resolveRole, roleDependents } from "./roles.ts";
import type { RoleHolders, RoleResolution, RoleScope } from "./roles.ts";

/** One membership, as a row of `pg_auth_members`: `member` is a member of `role`. */
export interface RoleMembership {
  readonly admin: boolean;
  readonly grantor: string;
  /** Absent: not known, the member's `INHERIT` attribute being unknown. */
  readonly inherit?: boolean;
  readonly member: string;
  readonly role: string;
  readonly set: boolean;
}

/** The attributes of a role replay created, as the keys of its definition. */
type RoleDefinition = { readonly [key: string]: SchemaValue };

/** The cluster state of replay (planner decisions D2 and D3). */
export interface ClusterState {
  readonly changes: EnvironmentChange[];
  memberships: readonly RoleMembership[];
  /** External names a statement dropped or renamed away, which no longer resolve. */
  readonly removed: Set<string>;
  /** By name. `undefined`: an external role renamed to the name, of which nothing is known. */
  readonly roles: Map<string, RoleDefinition | undefined>;
}

export const clusterState = (from?: ClusterState): ClusterState => ({
  changes: [...(from?.changes ?? [])],
  memberships: from?.memberships ?? [],
  removed: new Set(from?.removed),
  roles: new Map(from?.roles),
});

/** The roles that exist at a statement: those of the cluster state and the externals not removed. */
export const roleScope = (
  cluster: ClusterState,
  externals: readonly { readonly name: string }[],
): RoleScope => ({
  environment: [...cluster.roles.keys()].map((name) => ({ name })),
  externals: externals.filter((item) => !cluster.removed.has(item.name)),
});

/** What a role statement reads and writes. */
export interface RoleContext {
  readonly cluster: ClusterState;
  /** The external roles, seeded or declared, the removed ones included. */
  readonly externals: readonly { readonly name: string }[];
  readonly holders: RoleHolders;
  /** Told each external role the statement resolved. */
  readonly use: (name: string) => void;
}

export interface RoleRefusal {
  readonly code: "DependentObject" | "DuplicateRole" | "IncompatibleChange" | "UndeclaredRole";
  readonly message: string;
}

const refusal = (code: RoleRefusal["code"], verb: string, reason: string): RoleRefusal => ({
  code,
  message: `${verb}: ${reason}`,
});

const reserved = (verb: string, role: string, detail?: string): RoleRefusal =>
  refusal(
    "IncompatibleChange",
    verb,
    `role name ${JSON.stringify(role)} is reserved${detail === undefined ? "" : `. ${detail}`}`,
  );

const prefixDetail = 'Role names starting with "pg_" are reserved.';

const isPredefinedName = (role: string): boolean => role.startsWith("pg_");

/** `public` and `none`, which the grammar refuses where a new or a plain role name is read. */
const isKeywordName = (role: string): boolean => role === "public" || role === "none";

/** The role as the model records it: one word for the running role. */
const recorded = (role: string): string => (isOwnerWord(role) ? "CURRENT_USER" : role);

const change = (cluster: ClusterState, action: EnvironmentChange["action"], role: string): void => {
  cluster.changes.push({ action, kind: "role", name: recorded(role) });
};

const resolve = (
  context: RoleContext,
  verb: string,
  role: string,
  scope = roleScope(context.cluster, context.externals),
): RoleResolution => resolveRole({ allowsPublic: false, role, verb }, scope);

/** Whether `name` is taken: a role of the cluster state or an external role. */
const exists = (context: RoleContext, name: string): boolean => {
  const found = resolve(context, "", name);
  return "kind" in found && (found.kind === "environment" || found.kind === "external");
};

const duplicate = (verb: string, name: string): RoleRefusal =>
  refusal("DuplicateRole", verb, `role "${name}" already exists`);

/** The option a role option sets: a second one for the same is conflicting or redundant. */
const optionTarget = (option: RoleOption): string | undefined =>
  option._tag === "Attribute"
    ? option.name.replace(/^NO/, "")
    : // PostgreSQL reads `SYSID` with a notice and checks nothing.
      option._tag === "SysId"
      ? undefined
      : option._tag;

const optionRefusal = (verb: string, options: readonly RoleOption[]): RoleRefusal | undefined => {
  const seen = new Set<string>();
  for (const option of options) {
    const target = optionTarget(option);
    if (target === undefined) {
      continue;
    }
    if (seen.has(target)) {
      return refusal("IncompatibleChange", verb, "conflicting or redundant options");
    }
    seen.add(target);
  }
  for (const option of options) {
    if (option._tag === "ConnectionLimit" && Number(option.limit) < -1) {
      return refusal(
        "IncompatibleChange",
        verb,
        `invalid connection limit: ${Number(option.limit)}`,
      );
    }
  }
  return undefined;
};

/** `definition` with the attributes the options set. A password's text is never kept. */
const withOptions = (
  definition: RoleDefinition,
  options: readonly RoleOption[],
): RoleDefinition => {
  const next: Record<string, SchemaValue> = { ...definition };
  for (const option of options) {
    switch (option._tag) {
      case "Attribute": {
        const off = option.name.startsWith("NO");
        next[`postgresql:${option.name.slice(off ? 2 : 0).toLowerCase()}`] = !off;
        break;
      }
      case "ConnectionLimit":
        next["postgresql:connectionLimit"] = Number(option.limit);
        break;
      case "Password":
        // PostgreSQL clears the password for an empty string.
        next["postgresql:password"] = option.password ? "set" : "null";
        break;
      case "ValidUntil":
        next["postgresql:validUntil"] = option.value;
        break;
      default:
        break;
    }
  }
  return next;
};

const createdDefaults = (user: boolean): RoleDefinition => ({
  "postgresql:bypassrls": false,
  "postgresql:connectionLimit": -1,
  "postgresql:createdb": false,
  "postgresql:createrole": false,
  "postgresql:inherit": true,
  "postgresql:login": user,
  "postgresql:password": "null",
  "postgresql:replication": false,
  "postgresql:superuser": false,
});

/** Whether `member` is `role` or a member of it, directly or through other roles. */
const isMemberOf = (
  memberships: readonly RoleMembership[],
  member: string,
  role: string,
): boolean => {
  const seen = new Set([member]);
  for (const current of seen) {
    for (const item of memberships) {
      if (item.member === current) {
        seen.add(item.role);
      }
    }
  }
  return seen.has(role);
};

/**
 * `memberships` with `next`, or why PostgreSQL refuses it (`AddRoleMems`). A membership of the
 * same role, member and grantor keeps its admin option.
 */
const addMembership = (
  memberships: readonly RoleMembership[],
  next: RoleMembership,
  verb: string,
): readonly RoleMembership[] | RoleRefusal => {
  const { member, role } = next;
  if (role === "pg_database_owner") {
    return refusal("IncompatibleChange", verb, `role "${role}" cannot have explicit members`);
  }
  if (member === "pg_database_owner") {
    return refusal("IncompatibleChange", verb, `role "${member}" cannot be a member of any role`);
  }
  if (isMemberOf(memberships, role, member)) {
    return refusal("IncompatibleChange", verb, `role "${role}" is a member of role "${member}"`);
  }
  const same = (item: RoleMembership) =>
    item.role === role && item.member === member && item.grantor === next.grantor;
  const existing = memberships.find(same);
  return [
    ...memberships.filter((item) => !same(item)),
    existing?.admin === true ? { ...next, admin: true } : next,
  ];
};

/** The memberships `CREATE ROLE`'s lists create, the new role already being in `roles`. */
const createdMemberships = (
  context: RoleContext,
  statement: CreateRole,
  verb: string,
  roles: ClusterState["roles"],
  used: Set<string>,
): readonly RoleMembership[] | RoleRefusal => {
  const scope = roleScope({ ...context.cluster, roles }, context.externals);
  let memberships = context.cluster.memberships;
  const named = (written: string): string | RoleRefusal => {
    const found = resolve(context, verb, written, scope);
    if ("code" in found) {
      return found;
    }
    if (found.kind === "external") {
      used.add(written);
    }
    return recorded(written);
  };
  const add = (role: string, member: string, admin: boolean): RoleRefusal | undefined => {
    const inherit = roles.get(member)?.["postgresql:inherit"] as boolean | undefined;
    const next = addMembership(
      memberships,
      {
        admin,
        grantor: "CURRENT_USER",
        ...(inherit === undefined ? {} : { inherit }),
        member,
        role,
        set: true,
      },
      verb,
    );
    if ("code" in next) {
      return next;
    }
    memberships = next;
    return undefined;
  };
  for (const option of statement.options) {
    if (option._tag !== "InRole") {
      continue;
    }
    for (const written of option.roles) {
      const role = named(written);
      const problem = typeof role === "string" ? add(role, statement.name, false) : role;
      if (problem !== undefined) {
        return problem;
      }
    }
  }
  for (const tag of ["Admin", "Members"] as const) {
    for (const option of statement.options) {
      if (option._tag !== tag) {
        continue;
      }
      // PostgreSQL looks up every role of a list before it adds one.
      const members: string[] = [];
      for (const written of option.roles) {
        const member = named(written);
        if (typeof member !== "string") {
          return member;
        }
        members.push(member);
      }
      for (const member of members) {
        const problem = add(statement.name, member, tag === "Admin");
        if (problem !== undefined) {
          return problem;
        }
      }
    }
  }
  return memberships;
};

/** `CREATE ROLE | USER | GROUP`. */
export const createRole = (
  context: RoleContext,
  statement: CreateRole,
): RoleRefusal | undefined => {
  const { cluster } = context;
  const { name, options } = statement;
  const verb = `CREATE ${statement.kind} ${name}`;
  if (isKeywordName(name)) {
    return reserved(verb, name);
  }
  const conflict = optionRefusal(verb, options);
  if (conflict !== undefined) {
    return conflict;
  }
  if (isPredefinedName(name)) {
    return reserved(verb, name, prefixDetail);
  }
  if (exists(context, name)) {
    return duplicate(verb, name);
  }
  const roles = new Map(cluster.roles).set(
    name,
    withOptions(createdDefaults(statement.kind === "USER"), options),
  );
  const used = new Set<string>();
  const memberships = createdMemberships(context, statement, verb, roles, used);
  if ("code" in memberships) {
    return memberships;
  }
  cluster.roles.set(name, roles.get(name));
  cluster.memberships = memberships;
  used.forEach(context.use);
  change(cluster, "create", name);
  return undefined;
};

/** `ALTER ROLE | USER` with attributes: only a role replay created has attributes to change. */
export const alterRole = (context: RoleContext, statement: AlterRole): RoleRefusal | undefined => {
  const { cluster } = context;
  const { options, role } = statement;
  const verb = `ALTER ${statement.kind} ${role}`;
  if (!isOwnerWord(role) && isPredefinedName(role)) {
    return reserved(verb, role, "Cannot alter reserved roles.");
  }
  const conflict = optionRefusal(verb, options);
  if (conflict !== undefined) {
    return conflict;
  }
  const found = resolve(context, verb, role);
  if ("code" in found) {
    return found;
  }
  if (found.kind === "external") {
    context.use(role);
  }
  const definition = cluster.roles.get(role);
  if (definition !== undefined) {
    cluster.roles.set(role, withOptions(definition, options));
  }
  change(cluster, "alter", role);
  return undefined;
};

/** `ALTER ROLE | USER | GROUP … RENAME TO`: every reference follows. */
export const renameRole = (
  context: RoleContext,
  statement: AlterRoleRename,
): RoleRefusal | undefined => {
  const { cluster } = context;
  const { newName, role } = statement;
  const verb = `ALTER ${statement.kind} ${role}`;
  if (isOwnerWord(role)) {
    return refusal("IncompatibleChange", verb, `${role} cannot be used as a role name here`);
  }
  for (const name of [role, newName]) {
    if (isKeywordName(name)) {
      return reserved(verb, name);
    }
  }
  const found = resolve(context, verb, role);
  if ("code" in found) {
    return found;
  }
  for (const name of [role, newName]) {
    if (isPredefinedName(name)) {
      return reserved(verb, name, prefixDetail);
    }
  }
  if (exists(context, newName)) {
    return duplicate(verb, newName);
  }
  if (found.kind === "external") {
    context.use(role);
  }
  const definition = cluster.roles.get(role);
  cluster.roles.delete(role);
  cluster.roles.set(newName, definition);
  cluster.removed.add(role);
  const renamed = (name: string) => (name === role ? newName : name);
  cluster.memberships = cluster.memberships.map((item) => ({
    ...item,
    grantor: renamed(item.grantor),
    member: renamed(item.member),
    role: renamed(item.role),
  }));
  renameRoleReferences(context.holders, role, newName);
  change(cluster, "alter", role);
  return undefined;
};

/** `DROP ROLE | USER | GROUP [IF EXISTS] role, …`, all or none. */
export const dropRole = (context: RoleContext, statement: DropRole): RoleRefusal | undefined => {
  const { cluster } = context;
  const verb = `DROP ${statement.kind} ${statement.roles.join(", ")}`;
  const targets = new Map<string, "environment" | "external" | "predefined">();
  for (const role of statement.roles) {
    if (isOwnerWord(role) || role === "public") {
      return refusal("IncompatibleChange", verb, "cannot use special role specifier in DROP ROLE");
    }
    if (role === "none") {
      return reserved(verb, role);
    }
    const found = resolve(context, verb, role);
    if ("code" in found) {
      if (statement.ifExists !== true) {
        return found;
      }
      continue;
    }
    targets.set(role, found.kind as "environment" | "external" | "predefined");
  }
  for (const [role, kind] of targets) {
    if (kind === "predefined") {
      return refusal(
        "DependentObject",
        verb,
        `cannot drop role ${role} because it is required by the database system`,
      );
    }
    const [dependent] = roleDependents(context.holders, role);
    if (dependent !== undefined) {
      return refusal(
        "DependentObject",
        verb,
        `role "${role}" cannot be dropped because some objects depend on it (${dependent})`,
      );
    }
  }
  for (const [role, kind] of targets) {
    if (kind === "external") {
      context.use(role);
    }
    cluster.roles.delete(role);
    cluster.removed.add(role);
  }
  cluster.memberships = cluster.memberships.filter(
    (item) => !targets.has(item.role) && !targets.has(item.member),
  );
  // A role skipped under IF EXISTS is still a change the statement asks for.
  statement.roles.forEach((role) => change(cluster, "drop", role));
  return undefined;
};

/** `environment` of the model: absent when the replay holds no cluster state. */
export const environmentOf = (cluster: ClusterState): DatabaseEnvironment => {
  const roles = [...cluster.roles]
    .toSorted(([left], [right]) => compareCodePoints(left, right))
    .map(([name, definition]) => {
      if (definition === undefined) {
        return { definition: {}, name };
      }
      const memberships = cluster.memberships
        .filter((item) => item.role === name || item.member === name)
        .toSorted((left, right) =>
          compareCodePoints(
            JSON.stringify([left.role, left.member, left.grantor]),
            JSON.stringify([right.role, right.member, right.grantor]),
          ),
        );
      return {
        definition:
          memberships.length === 0
            ? definition
            : {
                ...definition,
                "postgresql:memberships": memberships as unknown as SchemaValue,
              },
        name,
      };
    });
  return { changes: [...cluster.changes], ...(roles.length === 0 ? {} : { roles }) };
};
