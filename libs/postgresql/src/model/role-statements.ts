// The role statements of replay (ADR 0074 Decisions 4.1 to 4.4) and the cluster state they
// keep: the roles replay created, the memberships, the external names dropped or renamed away and
// the environment changes. Messages and the order of the checks are those of PostgreSQL 18.7
// (`CreateRole`, `AlterRole`, `RenameRole`, `DropRole`, `GrantRole`, `AddRoleMems` and
// `DelRoleMems` of `user.c`, and the `RoleId` rules of `gram.y`). A refused statement changes
// nothing.
import type { DatabaseEnvironment, EnvironmentChange, SchemaValue } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type { GrantRole, RevokeRole } from "../codecs/grant.ts";
import type {
  AlterGroupMembers,
  AlterRole,
  AlterRoleRename,
  AlterRoleSetting,
  CreateRole,
  DropRole,
  RoleOption,
} from "../codecs/role.ts";
import type { RunningRole } from "../documents.ts";
import { isCreatedDatabase, resolveDatabase } from "./databases.ts";
import type { DatabaseScope } from "./databases.ts";
import { roleSetting } from "./role-settings.ts";
import type { RoleSettingValue } from "./role-settings.ts";
import { renameRoleReferences, resolveRole, roleDependents } from "./roles.ts";
import type { RoleHolders, RoleResolution, RoleScope } from "./roles.ts";
import { initialSystemTablespaces } from "./tablespaces.ts";
import type { SystemTablespaces } from "./tablespaces.ts";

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

/** A setting of a created role, for one database or all of them. */
interface StoredRoleSetting {
  readonly database?: string;
  readonly name: string;
  readonly value: RoleSettingValue;
}

/** The properties of a cluster object replay created, as the keys of its definition. */
export type ClusterDefinition = { readonly [key: string]: SchemaValue };

/** The attributes and settings of a role replay created. */
type RoleDefinition = ClusterDefinition;

/** The cluster state of replay (planner decisions D2, D3, E2 and E3). */
export interface ClusterState {
  readonly changes: EnvironmentChange[];
  /** What the statements tell of a database replay did not create: its template flag and tablespace. */
  readonly databaseFacts: Map<string, ClusterDefinition>;
  /** By name. `undefined`: a database renamed to the name that replay did not create. */
  readonly databases: Map<string, ClusterDefinition | undefined>;
  /** The named role that created each extension; not of the model's `environment`. */
  readonly extensionOwners: Map<string, string>;
  memberships: readonly RoleMembership[];
  /** The values `ALTER SYSTEM` wrote, by stored parameter name. */
  readonly parameters: Map<string, ClusterDefinition>;
  /** External role names a statement dropped or renamed away, which no longer resolve. */
  readonly removed: Set<string>;
  /** The same for database and tablespace names. */
  readonly removedDatabases: Set<string>;
  readonly removedTablespaces: Set<string>;
  /** By name. `undefined`: an external role renamed to the name, of which nothing is known. */
  readonly roles: Map<string, RoleDefinition | undefined>;
  systemTablespaces: SystemTablespaces;
  /** By name. `undefined`: a tablespace renamed to the name that replay did not create. */
  readonly tablespaces: Map<string, ClusterDefinition | undefined>;
}

export const clusterState = (from?: ClusterState): ClusterState => ({
  changes: [...(from?.changes ?? [])],
  databaseFacts: new Map(from?.databaseFacts),
  databases: new Map(from?.databases),
  extensionOwners: new Map(from?.extensionOwners),
  memberships: from?.memberships ?? [],
  parameters: new Map(from?.parameters),
  removed: new Set(from?.removed),
  removedDatabases: new Set(from?.removedDatabases),
  removedTablespaces: new Set(from?.removedTablespaces),
  roles: new Map(from?.roles),
  systemTablespaces: from?.systemTablespaces ?? initialSystemTablespaces,
  tablespaces: new Map(from?.tablespaces),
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
  /** The databases an `IN DATABASE` can name. */
  readonly databases: DatabaseScope;
  /** The external roles, seeded or declared, the removed ones included. */
  readonly externals: readonly { readonly name: string }[];
  readonly holders: RoleHolders;
  /** The role the statement runs as, after role switches. */
  readonly running?: RunningRole | undefined;
  /** Told each external role the statement resolved. */
  readonly use: (name: string) => void;
  /** Told each external database the statement resolved. */
  readonly useDatabase: (name: string) => void;
}

/** Why a statement on the cluster is refused. */
export interface ClusterRefusal {
  readonly code:
    | "DependentObject"
    | "DuplicateDatabase"
    | "DuplicateRole"
    | "DuplicateTablespace"
    | "IncompatibleChange"
    | "UndeclaredDatabase"
    | "UndeclaredParameter"
    | "UndeclaredRole"
    | "UndeclaredTablespace";
  readonly message: string;
}

export const refusal = (
  code: ClusterRefusal["code"],
  verb: string,
  reason: string,
): ClusterRefusal => ({
  code,
  message: `${verb}: ${reason}`,
});

const reserved = (verb: string, role: string, detail?: string): ClusterRefusal =>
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
export const recorded = (role: string): string => (isOwnerWord(role) ? "CURRENT_USER" : role);

/** Records the `environment.changes` entry of a statement. */
export const recordChange = (
  cluster: ClusterState,
  kind: EnvironmentChange["kind"],
  action: EnvironmentChange["action"],
  name: string,
): void => {
  cluster.changes.push({ action, kind, name });
};

const change = (cluster: ClusterState, action: EnvironmentChange["action"], role: string): void =>
  recordChange(cluster, "role", action, recorded(role));

const resolve = (
  context: Pick<RoleContext, "cluster" | "externals">,
  verb: string,
  role: string,
  scope = roleScope(context.cluster, context.externals),
): RoleResolution => resolveRole({ allowsPublic: false, role, verb }, scope);

/** Whether `name` is taken: a role of the cluster state or an external role. */
const exists = (context: RoleContext, name: string): boolean => {
  const found = resolve(context, "", name);
  return "kind" in found && (found.kind === "environment" || found.kind === "external");
};

const duplicate = (verb: string, name: string): ClusterRefusal =>
  refusal("DuplicateRole", verb, `role "${name}" already exists`);

/** The option a role option sets: a second one for the same is conflicting or redundant. */
const optionTarget = (option: RoleOption): string | undefined =>
  option._tag === "Attribute"
    ? option.name.replace(/^NO/, "")
    : // PostgreSQL reads `SYSID` with a notice and checks nothing.
      option._tag === "SysId"
      ? undefined
      : option._tag;

const optionRefusal = (
  verb: string,
  options: readonly RoleOption[],
): ClusterRefusal | undefined => {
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

/** The memberships a new cluster has between predefined roles, which cycle checks see. */
const predefinedMemberships = [
  "pg_read_all_settings",
  "pg_read_all_stats",
  "pg_stat_scan_tables",
].map((role) => ({ member: "pg_monitor", role }));

/** The current role when replay knows it is no superuser: it created it without `SUPERUSER`. */
export const plainCurrentRole = (
  cluster: ClusterState,
  running: RunningRole | undefined,
): string | undefined => {
  const name = running?.current;
  return name !== undefined && cluster.roles.get(name)?.["postgresql:superuser"] === false
    ? name
    : undefined;
};

/**
 * The role whose admin option `member` uses on `role` (`select_best_admin`): itself, else the
 * nearest role it inherits from that has one.
 */
const adminHolder = (
  memberships: readonly RoleMembership[],
  member: string,
  role: string,
): string | undefined => {
  if (member === role) {
    return undefined;
  }
  const seen = new Set([member]);
  for (const current of seen) {
    for (const item of memberships) {
      if (item.member !== current) {
        continue;
      }
      if (item.role === role && item.admin) {
        return current;
      }
      if (item.inherit === true) {
        seen.add(item.role);
      }
    }
  }
  return undefined;
};

/**
 * The grantor of a membership of `role` written without `GRANTED BY` (H5): the current role, or
 * the role whose admin option it inherits. PostgreSQL records the bootstrap superuser for a
 * superuser, which is the migration role.
 */
const membershipGrantor = (
  context: RoleContext,
  memberships: readonly RoleMembership[],
  role: string,
): string => {
  const current = context.running?.current;
  return current === undefined ||
    context.cluster.roles.get(current)?.["postgresql:superuser"] === true
    ? "CURRENT_USER"
    : (adminHolder(memberships, current, role) ?? current);
};

/** Whether `member` is `role` or a member of it, directly or through other roles. */
export const isMemberOf = (
  memberships: readonly RoleMembership[],
  member: string,
  role: string,
): boolean => {
  const seen = new Set([member]);
  for (const current of seen) {
    for (const item of [...memberships, ...predefinedMemberships]) {
      if (item.member === current) {
        seen.add(item.role);
      }
    }
  }
  return seen.has(role);
};

/** The options a statement writes for a membership. */
type MembershipOptions = { -readonly [K in "admin" | "inherit" | "set"]?: boolean };

type MembershipKey = Pick<RoleMembership, "grantor" | "member" | "role">;

const sameMembership = (left: MembershipKey, right: MembershipKey): boolean =>
  left.role === right.role && left.member === right.member && left.grantor === right.grantor;

/**
 * `memberships` with `key`, or why PostgreSQL refuses it (`AddRoleMems`). An existing membership
 * of the same role, member and grantor changes only the options written. A new one is without
 * admin option, with set option, and inherits as the `INHERIT` attribute of its member says.
 */
const addMembership = (
  memberships: readonly RoleMembership[],
  roles: ClusterState["roles"],
  key: MembershipKey,
  options: MembershipOptions,
  verb: string,
): readonly RoleMembership[] | ClusterRefusal => {
  const { member, role } = key;
  if (role === "pg_database_owner") {
    return refusal("IncompatibleChange", verb, `role "${role}" cannot have explicit members`);
  }
  if (member === "pg_database_owner") {
    return refusal("IncompatibleChange", verb, `role "${member}" cannot be a member of any role`);
  }
  if (isMemberOf(memberships, role, member)) {
    return refusal("IncompatibleChange", verb, `role "${role}" is a member of role "${member}"`);
  }
  const existing = memberships.find((item) => sameMembership(item, key));
  if (existing !== undefined) {
    return memberships.map((item) => (item === existing ? { ...existing, ...options } : item));
  }
  const inherit = roles.get(member)?.["postgresql:inherit"] as boolean | undefined;
  return [
    ...memberships,
    { ...key, admin: false, ...(inherit === undefined ? {} : { inherit }), set: true, ...options },
  ];
};

/** The role a statement names, as the model records it; `used` gets an external one. */
export const namedRole = (
  context: Pick<RoleContext, "cluster" | "externals">,
  verb: string,
  written: string,
  used: Set<string>,
  scope?: RoleScope,
): string | ClusterRefusal => {
  const found = resolve(context, verb, written, scope);
  if ("code" in found) {
    return found;
  }
  if (found.kind === "external") {
    used.add(written);
  }
  return recorded(written);
};

/** `namedRole` of every role of a list: PostgreSQL looks them all up before it changes one. */
export const namedRoles = (
  context: Pick<RoleContext, "cluster" | "externals">,
  verb: string,
  written: readonly string[],
  used: Set<string>,
  scope?: RoleScope,
): readonly string[] | ClusterRefusal => {
  const names: string[] = [];
  for (const role of written) {
    const name = namedRole(context, verb, role, used, scope);
    if (typeof name !== "string") {
      return name;
    }
    names.push(name);
  }
  return names;
};

/** The memberships `CREATE ROLE`'s lists create, the new role already being in `roles`. */
const createdMemberships = (
  context: RoleContext,
  statement: CreateRole,
  verb: string,
  roles: ClusterState["roles"],
  used: Set<string>,
): readonly RoleMembership[] | ClusterRefusal => {
  const scope = roleScope({ ...context.cluster, roles }, context.externals);
  let memberships = context.cluster.memberships;
  const add = (
    role: string,
    member: string,
    options: MembershipOptions,
    grantor = membershipGrantor(context, memberships, role),
  ): ClusterRefusal | undefined => {
    const next = addMembership(memberships, roles, { grantor, member, role }, options, verb);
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
      const role = namedRole(context, verb, written, used, scope);
      const problem = typeof role === "string" ? add(role, statement.name, {}) : role;
      if (problem !== undefined) {
        return problem;
      }
    }
  }
  // A creator that is no superuser administers the role it creates (D4), before the lists below.
  const creator = plainCurrentRole(context.cluster, context.running);
  if (creator !== undefined) {
    const implicit = { admin: true, inherit: false, set: false };
    const problem = add(statement.name, creator, implicit, "CURRENT_USER");
    if (problem !== undefined) {
      return problem;
    }
  }
  for (const tag of ["Admin", "Members"] as const) {
    for (const option of statement.options) {
      if (option._tag !== tag) {
        continue;
      }
      const members = namedRoles(context, verb, option.roles, used, scope);
      if ("code" in members) {
        return members;
      }
      for (const member of members) {
        const problem = add(statement.name, member, tag === "Admin" ? { admin: true } : {});
        if (problem !== undefined) {
          return problem;
        }
      }
    }
  }
  return memberships;
};

/** What a membership `GRANT`, `REVOKE` or `ALTER GROUP` does to each of its roles. */
interface MembershipChange {
  /** `REVOKE … CASCADE`. */
  readonly cascade: boolean;
  readonly grant: boolean;
  readonly grantor: string;
  readonly members: readonly string[];
  /** `REVOKE … OPTION FOR`: the option revoked, the membership staying. */
  readonly optionFor?: "ADMIN" | "INHERIT" | "SET";
  /** The options a grant writes. */
  readonly options: MembershipOptions;
}

/**
 * `memberships` without what `REVOKE` takes of `role` (`DelRoleMems`). Removing a membership or its
 * admin option reaches the grants its member made (`plan_recursive_revoke`), unless the member
 * keeps the admin option by another grant. A grant that does not exist is left alone.
 */
const revokeMemberships = (
  memberships: readonly RoleMembership[],
  role: string,
  { cascade, grantor, members, optionFor }: MembershipChange,
  verb: string,
): readonly RoleMembership[] | ClusterRefusal => {
  const ofRole = memberships.filter((item) => item.role === role);
  const actions = new Map<RoleMembership, "admin" | "delete">();
  const plan = (item: RoleMembership, adminOnly: boolean): ClusterRefusal | undefined => {
    const planned = actions.get(item);
    if (planned === "delete" || (planned === "admin" && adminOnly)) {
      return undefined;
    }
    actions.set(item, adminOnly ? "admin" : "delete");
    if (
      ofRole.some((other) => other.member === item.member && other.admin && !actions.has(other))
    ) {
      return undefined;
    }
    for (const other of ofRole) {
      if (other === item || other.grantor !== item.member || actions.get(other) === "delete") {
        continue;
      }
      if (!cascade) {
        return refusal("DependentObject", verb, "dependent privileges exist");
      }
      const problem = plan(other, false);
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  };
  const cleared = new Set<RoleMembership>();
  for (const member of members) {
    const item = ofRole.find((found) => sameMembership(found, { grantor, member, role }));
    if (item === undefined) {
      continue;
    }
    if (optionFor === "INHERIT" || optionFor === "SET") {
      cleared.add(item);
      continue;
    }
    const problem = plan(item, optionFor === "ADMIN");
    if (problem !== undefined) {
      return problem;
    }
  }
  const option = optionFor === "SET" ? "set" : "inherit";
  return memberships.flatMap((item) => {
    if (cleared.has(item)) {
      return [{ ...item, [option]: false }];
    }
    const action = actions.get(item);
    return action === "delete" ? [] : [action === "admin" ? { ...item, admin: false } : item];
  });
};

/** `memberships` with `role` granted to each member of the change. */
const grantMemberships = (
  memberships: readonly RoleMembership[],
  roles: ClusterState["roles"],
  role: string,
  { grantor, members, options }: MembershipChange,
  verb: string,
): readonly RoleMembership[] | ClusterRefusal => {
  let next = memberships;
  for (const member of members) {
    const added = addMembership(next, roles, { grantor, member, role }, options, verb);
    if ("code" in added) {
      return added;
    }
    next = added;
  }
  return next;
};

/**
 * Changes the memberships of each of `roles` in turn, all or none. Without a written grantor each
 * role gets its own (`membershipGrantor`).
 */
const changeMemberships = (
  context: RoleContext,
  roles: readonly string[],
  written: Omit<MembershipChange, "grantor"> & { readonly grantor?: string },
  verb: string,
  used: Set<string>,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  let memberships = cluster.memberships;
  for (const role of roles) {
    const wanted: MembershipChange = {
      ...written,
      grantor: written.grantor ?? membershipGrantor(context, memberships, role),
    };
    const next = wanted.grant
      ? grantMemberships(memberships, cluster.roles, role, wanted, verb)
      : revokeMemberships(memberships, role, wanted, verb);
    if ("code" in next) {
      return next;
    }
    memberships = next;
  }
  cluster.memberships = memberships;
  used.forEach(context.use);
  roles.forEach((role) => change(cluster, "alter", role));
  return undefined;
};

/**
 * `DROP OWNED`: the memberships `grantor` granted go, with what depends on them. Those that name it
 * as member or as granted role stay (PostgreSQL 18.7).
 */
export const dropGrantedMemberships = (cluster: ClusterState, grantor: string): void => {
  const granted = cluster.memberships.filter((item) => item.grantor === grantor);
  for (const role of new Set(granted.map((item) => item.role))) {
    const next = revokeMemberships(
      cluster.memberships,
      role,
      {
        cascade: true,
        grant: false,
        grantor,
        members: granted.filter((item) => item.role === role).map((item) => item.member),
        options: {},
      },
      "DROP OWNED",
    );
    // With `cascade`, a revoke is never refused.
    if (!("code" in next)) {
      cluster.memberships = next;
      change(cluster, "alter", role);
    }
  }
};

/** Membership `GRANT` and `REVOKE`: the grantor, then the members, then each role resolves. */
export const changeRoleMembership = (
  context: RoleContext,
  statement: GrantRole | RevokeRole,
): ClusterRefusal | undefined => {
  const verb = `${statement._tag === "GrantRole" ? "GRANT" : "REVOKE"} ${statement.roles.join(", ")}`;
  const used = new Set<string>();
  const grantor =
    statement.grantedBy === undefined
      ? undefined
      : namedRole(context, verb, statement.grantedBy, used);
  if (typeof grantor === "object") {
    return grantor;
  }
  const members = namedRoles(context, verb, statement.grantees, used);
  if ("code" in members) {
    return members;
  }
  const roles: string[] = [];
  for (const written of statement.roles) {
    // A granted role is a plain name to PostgreSQL: `none` is only missing.
    if (written === "none") {
      return refusal("UndeclaredRole", verb, 'role "none" does not exist');
    }
    const role = namedRole(context, verb, written, used);
    if (typeof role !== "string") {
      return role;
    }
    roles.push(role);
  }
  const options: MembershipOptions = {};
  if (statement._tag === "GrantRole") {
    for (const { name, value } of statement.options ?? []) {
      options[name.toLowerCase() as keyof MembershipOptions] = value !== "FALSE";
    }
  }
  const revoke = statement._tag === "RevokeRole" ? statement : undefined;
  return changeMemberships(
    context,
    roles,
    {
      cascade: revoke?.cascade === true,
      grant: revoke === undefined,
      ...(grantor === undefined ? {} : { grantor }),
      members,
      ...(revoke?.optionFor === undefined ? {} : { optionFor: revoke.optionFor }),
      options,
    },
    verb,
    used,
  );
};

/** `ALTER GROUP … ADD | DROP USER`: the group resolves first, as an `ALTER ROLE` target does. */
export const alterGroupMembers = (
  context: RoleContext,
  statement: AlterGroupMembers,
): ClusterRefusal | undefined => {
  const { group } = statement;
  const verb = `ALTER GROUP ${group}`;
  if (!isOwnerWord(group) && isPredefinedName(group)) {
    return reserved(verb, group, "Cannot alter reserved roles.");
  }
  const used = new Set<string>();
  const role = namedRole(context, verb, group, used);
  if (typeof role !== "string") {
    return role;
  }
  const members = namedRoles(context, verb, statement.roles, used);
  if ("code" in members) {
    return members;
  }
  return changeMemberships(
    context,
    [role],
    {
      cascade: false,
      grant: statement.action === "ADD",
      members,
      options: {},
    },
    verb,
    used,
  );
};

/** `CREATE ROLE | USER | GROUP`. */
export const createRole = (
  context: RoleContext,
  statement: CreateRole,
): ClusterRefusal | undefined => {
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
export const alterRole = (
  context: RoleContext,
  statement: AlterRole,
): ClusterRefusal | undefined => {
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

const settingsKey = "postgresql:settings";

const settingSortKey = (item: StoredRoleSetting): string =>
  JSON.stringify([item.database ?? "", item.name.toLowerCase()]);

/** `definition` holding `settings`; a role without any has no key. */
const withSettings = (
  definition: RoleDefinition,
  settings: readonly StoredRoleSetting[],
): RoleDefinition => {
  const { [settingsKey]: _, ...rest } = definition;
  return settings.length === 0
    ? rest
    : {
        ...rest,
        [settingsKey]: settings.toSorted((left, right) =>
          compareCodePoints(settingSortKey(left), settingSortKey(right)),
        ) as unknown as SchemaValue,
      };
};

/**
 * The setting clause of `ALTER ROLE` or `ALTER DATABASE` applied to the settings `definition` stores
 * for `database` (planner decisions D6 and E6): the parameter it names, or `ALL`, with the new
 * definition. Without a definition, of which nothing is known, only the parameter is checked.
 */
export const alterSettings = (
  definition: ClusterDefinition | undefined,
  database: string | undefined,
  setting: AlterRoleSetting["setting"],
  verb: string,
): { readonly definition?: ClusterDefinition; readonly name: string } | ClusterRefusal => {
  const stored = (definition?.[settingsKey] ?? []) as unknown as readonly StoredRoleSetting[];
  const inScope = (item: StoredRoleSetting) => item.database === database;
  let name = "ALL";
  let next: readonly StoredRoleSetting[];
  if (setting._tag === "ResetAll") {
    next = stored.filter((item) => !inScope(item));
  } else {
    const result = roleSetting(setting, stored.some(inScope));
    if ("code" in result) {
      return refusal(result.code, verb, result.message);
    }
    name = result.name;
    const others = stored.filter(
      (item) => !inScope(item) || item.name.toLowerCase() !== name.toLowerCase(),
    );
    next =
      result.value === undefined
        ? others
        : [
            ...others,
            { ...(database === undefined ? {} : { database }), name, value: result.value },
          ];
  }
  return definition === undefined ? { name } : { definition: withSettings(definition, next), name };
};

/** The settings `IN DATABASE from` of the created roles follow its rename, or go with its drop. */
export const followDatabaseSettings = (cluster: ClusterState, from: string, to?: string): void => {
  for (const [role, definition] of cluster.roles) {
    const stored = (definition?.[settingsKey] ?? []) as unknown as readonly StoredRoleSetting[];
    if (definition === undefined || !stored.some((item) => item.database === from)) {
      continue;
    }
    cluster.roles.set(
      role,
      withSettings(
        definition,
        stored.flatMap((item) =>
          item.database !== from ? [item] : to === undefined ? [] : [{ ...item, database: to }],
        ),
      ),
    );
  }
};

/**
 * `ALTER ROLE | USER { role | ALL } [IN DATABASE d] SET | RESET`: the role, then the database, then
 * the parameter. Only a role replay created keeps its settings (planner decision D6); those of
 * `ALL IN DATABASE d` are the settings of the database (E6).
 */
export const alterRoleSetting = (
  context: RoleContext,
  statement: AlterRoleSetting,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { database, role, setting } = statement;
  const verb = `ALTER ${statement.kind} ${role ?? "ALL"}`;
  const used = new Set<string>();
  if (role !== undefined) {
    if (!isOwnerWord(role) && isPredefinedName(role)) {
      return reserved(verb, role, "Cannot alter reserved roles.");
    }
    const found = namedRole(context, verb, role, used);
    if (typeof found !== "string") {
      return found;
    }
  }
  const resolution =
    database === undefined ? undefined : resolveDatabase(database, verb, context.databases);
  if (resolution !== undefined && "code" in resolution) {
    return resolution;
  }
  const forAll = role === undefined && database !== undefined;
  const shared = forAll ? cluster.databases.get(database) : undefined;
  const result = alterSettings(
    forAll
      ? isCreatedDatabase(shared)
        ? shared
        : undefined
      : role === undefined
        ? undefined
        : cluster.roles.get(role),
    forAll ? undefined : database,
    setting,
    verb,
  );
  if ("code" in result) {
    return result;
  }
  if (result.definition !== undefined) {
    if (forAll) {
      cluster.databases.set(database, result.definition);
    } else {
      cluster.roles.set(role!, result.definition);
    }
  }
  used.forEach(context.use);
  if (resolution?.kind === "external") {
    context.useDatabase(database!);
  }
  if (role === undefined) {
    recordChange(cluster, "parameter", "alter", result.name);
  } else {
    change(cluster, "alter", role);
  }
  return undefined;
};

/** `ALTER ROLE | USER | GROUP … RENAME TO`: every reference follows. */
export const renameRole = (
  context: RoleContext,
  statement: AlterRoleRename,
): ClusterRefusal | undefined => {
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
  // PostgreSQL looks at the session user first here, at the current role first in `DROP ROLE`.
  const held =
    role === context.running?.session
      ? "session"
      : role === context.running?.current
        ? "current"
        : undefined;
  if (held !== undefined) {
    return refusal("IncompatibleChange", verb, `${held} user cannot be renamed`);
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
export const dropRole = (context: RoleContext, statement: DropRole): ClusterRefusal | undefined => {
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
    const held =
      role === context.running?.current
        ? "current"
        : role === context.running?.session
          ? "session"
          : undefined;
    if (held !== undefined) {
      return refusal("IncompatibleChange", verb, `${held} user cannot be dropped`);
    }
    targets.set(role, found.kind as "environment" | "external" | "predefined");
  }
  // The memberships of the dropped roles go with them; those they granted to others stay.
  const remaining = cluster.memberships.filter(
    (item) => !targets.has(item.role) && !targets.has(item.member),
  );
  for (const [role, kind] of targets) {
    if (kind === "predefined") {
      return refusal(
        "DependentObject",
        verb,
        `cannot drop role ${role} because it is required by the database system`,
      );
    }
    const [dependent] = roleDependents(context.holders, role, remaining);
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
  cluster.memberships = remaining;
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
  const objects = (definitions: ReadonlyMap<string, ClusterDefinition | undefined>) =>
    [...definitions]
      .toSorted(([left], [right]) => compareCodePoints(left, right))
      .map(([name, definition]) => ({ definition: definition ?? {}, name }));
  const databases = objects(cluster.databases);
  const parameters = objects(cluster.parameters);
  const tablespaces = objects(cluster.tablespaces);
  return {
    changes: [...cluster.changes],
    ...(databases.length === 0 ? {} : { databases }),
    ...(parameters.length === 0 ? {} : { parameters }),
    ...(roles.length === 0 ? {} : { roles }),
    ...(tablespaces.length === 0 ? {} : { tablespaces }),
  };
};
