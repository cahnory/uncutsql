// The OWNED statements (ADR 0074 Decision 7, planner decisions H7 to H9): the roles they list and
// the objects those roles own. Messages and the order of the checks are those of PostgreSQL 18.7
// (`ReassignOwnedObjects`, `shdepReassignOwned`, `shdepDropOwned`). A refused statement changes
// nothing.
import { tableKey } from "@uncutsql/core";
import type { DatabasePolicy, DatabaseTable, SchemaValue, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { DropOwned, ReassignOwned } from "../codecs/owned.ts";
import { sameAccess } from "./access-lists.ts";
import type { AccessItem } from "./access-lists.ts";
import { dropLosses, saved } from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import { builtinRoles } from "./builtin-catalog.ts";
import type { CommentState } from "./comments.ts";
import { isCreatedDatabase } from "./databases.ts";
import { dropRoleDefaultPrivileges } from "./default-privilege-entries.ts";
import { dropExtensions } from "./extension-changes.ts";
import { dropForeign, dropLanguages } from "./extension-member-drops.ts";
import type { MemberDrop } from "./extension-member-drops.ts";
import { forgetsComments, labelOf, listMembers, lostMembers, slots } from "./extension-members.ts";
import { mapOf, memberOf } from "./extension-structure.ts";
import type { Item, Slot } from "./extension-structure.ts";
import { defaultExtension } from "./extensions/declarations.ts";
import { defaultNamespace } from "./identity.ts";
import { dependsOnOption } from "./indexes.ts";
import { forgetSlot, readPrivilegeSlot } from "./label-slots.ts";
import { cascadeResidents, dropNamespaces, schemaDropper } from "./namespace-changes.ts";
import type { NamespaceStructure } from "./namespace-changes.ts";
import { slotAccess } from "./object-privileges.ts";
import { partitionKeys } from "./partitions.ts";
import { revokeClusterRole, revokedFromRole } from "./privilege-statements.ts";
import {
  dropGrantedMemberships,
  namedRole,
  namedRoles,
  recordChange,
  recorded,
  refusal,
} from "./role-statements.ts";
import type { ClusterRefusal, RoleContext } from "./role-statements.ts";
import { ownedObjects } from "./roles.ts";
import type { Owned, RoleHolders } from "./roles.ts";
import { isCreatedTablespace } from "./tablespace-statements.ts";
import { attributesOf } from "./types.ts";

/** The migration role, as the model names it. */
const migrationRole = "CURRENT_USER";

export interface OwnedContext extends Pick<
  RoleContext,
  "cluster" | "externals" | "holders" | "use"
> {
  /** Gives the sequences the table owns its new owner, as `ALTER TABLE … OWNER TO` does. */
  readonly followTableOwner: (table: string, role: string) => void;
}

/** A predefined role in the `BY` list: PostgreSQL pins what it owns. */
const predefinedRefusal = (
  verb: string,
  roles: readonly string[],
  action: string,
): ClusterRefusal | undefined => {
  const pinned = roles.find((role) => builtinRoles().includes(role));
  return pinned === undefined
    ? undefined
    : refusal(
        "DependentObject",
        verb,
        `cannot ${action} owned by role ${pinned} because they are required by the database system`,
      );
};

/**
 * The objects of the database and the cluster that one of `roles` owns, where an object without
 * recorded owner is the migration role's. The walk is lazy: each object is read after the
 * replacements of the ones before it.
 */
function* objectsOwnedBy(
  context: Pick<OwnedContext, "cluster" | "holders">,
  roles: ReadonlySet<string>,
): Generator<Owned> {
  const { cluster } = context;
  for (const item of ownedObjects(context.holders)) {
    const owner = (item.owner ?? migrationRole) as string;
    if (!item.ownable || !roles.has(owner)) {
      continue;
    }
    // Without a recorded owner, `public` is `pg_database_owner`'s.
    if (item.kind === "namespaces" && item.name === defaultNamespace && item.owner === undefined) {
      continue;
    }
    // Of a database or tablespace replay did not create, the owner is not known.
    if (
      (item.kind === "database" && !isCreatedDatabase(cluster.databases.get(item.name))) ||
      (item.kind === "tablespace" && !isCreatedTablespace(cluster.tablespaces.get(item.name)))
    ) {
      continue;
    }
    yield item;
  }
}

/** The managed extensions one of `roles` owns. The default one is the bootstrap superuser's. */
const extensionsOwnedBy = (
  context: Pick<OwnedContext, "cluster" | "holders">,
  roles: ReadonlySet<string>,
): readonly string[] =>
  context.holders.extensions.flatMap(({ name }) => {
    const owner =
      context.holders.extensionOwners.get(name) ??
      (name === defaultExtension.name ? undefined : migrationRole);
    return owner !== undefined && roles.has(owner) ? [name] : [];
  });

/** `REASSIGN OWNED BY role, … TO role`: the listed roles resolve first, then the new owner. */
export const reassignOwned = (
  context: OwnedContext,
  { roles, target }: ReassignOwned,
): ClusterRefusal | undefined => {
  const verb = `REASSIGN OWNED BY ${roles.join(", ")} TO ${target}`;
  const used = new Set<string>();
  const from = namedRoles(context, verb, roles, used);
  if ("code" in from) {
    return from;
  }
  const to = namedRole(context, verb, target, used);
  if (typeof to !== "string") {
    return to;
  }
  const pinned = predefinedRefusal(verb, from, "reassign ownership of objects");
  if (pinned !== undefined) {
    return pinned;
  }
  used.forEach(context.use);
  // What the new owner already has stays as it is.
  const given = new Set(from.filter((role) => role !== to));
  const { cluster, holders } = context;
  for (const item of objectsOwnedBy(context, given)) {
    item.replace(to);
    if (item.kind === "database" || item.kind === "tablespace") {
      recordChange(cluster, item.kind, "alter", item.name);
    } else if (item.kind === "relations") {
      context.followTableOwner(item.name, to);
    }
  }
  for (const name of extensionsOwnedBy(context, given)) {
    if (to === migrationRole) {
      holders.extensionOwners.delete(name);
    } else {
      holders.extensionOwners.set(name, to);
    }
  }
  return undefined;
};

/** What `DROP OWNED` reads to take objects out of the state. */
export interface OwnedDropContext extends Pick<OwnedContext, "cluster"> {
  readonly collationUsers: (identity: TableIdentity) => readonly string[];
  readonly holders: RoleHolders & NamespaceStructure;
}

export interface DropOwnedContext
  extends OwnedDropContext, Pick<OwnedContext, "externals" | "use"> {
  /** The state the access lists are read with. */
  readonly commentState: () => CommentState;
}

/** The lists of a state whose objects a drop can take, by the name `ownedObjects` gives them. */
const droppable = [
  ...slots,
  "statistics object",
  "publications",
  "policies",
  "rules",
  "triggers",
] as const;

type Listed = (typeof droppable)[number];

const listOf = (holders: RoleHolders, list: Listed): ReadonlyMap<string, object> =>
  list === "statistics object"
    ? holders.statistics
    : list === "publications"
      ? holders.publications
      : list === "policies"
        ? holders.policies
        : list === "rules"
          ? (holders.rules ?? new Map())
          : list === "triggers"
            ? holders.triggers
            : (mapOf(holders, list) ?? new Map());

/** The lists as they are, to tell what a drop took. */
const snapshot = (holders: RoleHolders) => ({
  extensions: [...holders.extensions],
  indexes: new Map(holders.tableIndexes),
  lists: new Map(droppable.map((list) => [list, new Map(listOf(holders, list))] as const)),
});

/** Whether `item` depends on one of `extensions`, with which PostgreSQL drops it silently. */
const dependsOn = (item: object, extensions: ReadonlySet<string>): boolean => {
  const { definition, options } = item as {
    readonly definition?: unknown;
    readonly options?: unknown;
  };
  return [definition, options].some(
    (bag) =>
      isRecord(bag) &&
      [bag[dependsOnOption] ?? []].flat().some((name) => extensions.has(name as string)),
  );
};

const onTable = (identity: TableIdentity): string =>
  `table ${identity.schema === defaultNamespace ? identity.name : `${identity.schema}.${identity.name}`}`;

/** The object of a list as PostgreSQL's messages describe it. */
const described = (list: Listed, item: object): string => {
  const { identity, name, target } = item as {
    readonly identity?: TableIdentity;
    readonly name?: string;
    readonly target?: TableIdentity;
  };
  switch (list) {
    case "policies":
      return `policy ${name} on ${onTable(target!)}`;
    case "rules":
      return `rule ${name} on ${onTable(target!)}`;
    case "triggers":
      return `trigger ${name} on ${onTable(target!)}`;
    case "publications":
      return `publication ${name}`;
    case "statistics object":
      return `statistics object ${identity!.name}`;
    default:
      return labelOf(list, item as Item);
  }
};

type Constrained = DatabaseTable["constraints"][number];

/** The columns, defaults and constraints a table that stays has lost. */
function* lostParts(before: DatabaseTable, after: DatabaseTable): Generator<string> {
  const table = onTable(before.identity);
  const lost = (was: readonly Constrained[], now: readonly Constrained[]) => {
    const kept = new Map<string, number>();
    now.forEach(({ kind }) => kept.set(kind, (kept.get(kind) ?? 0) + 1));
    return was.filter(({ kind }) => {
      const left = kept.get(kind) ?? 0;
      kept.set(kind, left - 1);
      return left <= 0;
    });
  };
  const named = ({ kind, properties }: Constrained) => {
    const { name } = (properties ?? {}) as { readonly name?: string };
    return `${name === undefined ? `${kind} constraint` : `constraint ${name}`} on ${table}`;
  };
  for (const column of before.columns) {
    const kept = after.columns.find((item) => item.name === column.name);
    if (kept === undefined) {
      yield `column ${column.name} of ${table}`;
      continue;
    }
    for (const item of lost(column.constraints, kept.constraints)) {
      yield item.kind === "Default"
        ? `default value for column ${column.name} of ${table}`
        : named(item);
    }
  }
  for (const item of lost(before.constraints, after.constraints)) {
    yield named(item);
  }
}

/**
 * What the drop took that neither is of the set `ids` nor goes by itself with what is, as
 * PostgreSQL's automatic dependencies do: what `DROP OWNED` without `CASCADE` refuses over.
 */
function* dependents(
  before: ReturnType<typeof snapshot>,
  holders: RoleHolders,
  ids: ReadonlySet<string>,
): Generator<string> {
  const extensions = new Set(
    before.extensions.flatMap(({ name }) =>
      holders.extensions.some((item) => item.name === name) ? [] : [name],
    ),
  );
  const relations = before.lists.get("relations")! as ReadonlyMap<string, DatabaseTable>;
  const gone = new Set(
    ["relations" as const, "views" as const].flatMap((list) =>
      [...before.lists.get(list)!.keys()].filter((key) => !listOf(holders, list).has(key)),
    ),
  );
  const partitions = new Set([...gone].flatMap((key) => partitionKeys(relations, key)));
  const tableGone = (identity: TableIdentity) => gone.has(tableKey(identity));
  const automatic = (list: Listed, key: string, item: object): boolean => {
    const { owner, target } = item as {
      readonly owner?: { readonly table: TableIdentity };
      readonly target?: TableIdentity;
    };
    const member = memberOf(item);
    if ((member !== undefined && extensions.has(member)) || dependsOn(item, extensions)) {
      return true;
    }
    switch (list) {
      case "relations":
        return partitions.has(key);
      case "sequences":
        return owner !== undefined && tableGone(owner.table);
      case "policies":
      case "rules":
      case "triggers":
      case "statistics object":
        return target !== undefined && tableGone(target);
      default:
        return false;
    }
  };
  for (const [list, items] of before.lists) {
    const now = listOf(holders, list);
    for (const [key, item] of items) {
      if (!now.has(key) && !ids.has(`${list}\u0000${key}`) && !automatic(list, key, item)) {
        yield described(list, item);
      }
    }
  }
  for (const { name } of before.extensions) {
    if (extensions.has(name) && !ids.has(`extensions\u0000${name}`)) {
      yield `extension ${name}`;
    }
  }
  for (const [key, table] of relations) {
    const kept = holders.relations.get(key);
    if (kept !== undefined && kept !== table) {
      yield* lostParts(table, kept);
    }
  }
  for (const [key, type] of before.lists.get("types")!) {
    const kept = holders.types.get(key);
    if (kept !== undefined && kept !== type) {
      const left = new Set(attributesOf(kept).map((attribute) => attribute.name));
      for (const { name } of attributesOf(type as never)) {
        if (!left.has(name)) {
          yield `column ${name} of composite type ${(type as Item).identity!.name}`;
        }
      }
    }
  }
  for (const [key, indexes] of before.indexes) {
    const holder = holders.relations.get(key) ?? holders.views.get(key);
    if (holder === undefined) {
      continue;
    }
    const left = new Set((holders.tableIndexes.get(key) ?? []).map((index) => index.name));
    for (const index of indexes) {
      if (!left.has(index.name) && !dependsOn(index, extensions)) {
        yield `index ${index.name}`;
      }
    }
  }
}

/** Takes the roles out of the policies that target them; a policy left without role goes. */
const leavePolicies = (policies: Map<string, DatabasePolicy>, roles: ReadonlySet<string>): void => {
  for (const [key, policy] of policies) {
    const targets = (policy.definition["roles"] as readonly string[] | undefined) ?? [];
    const left = targets.filter((role) => !roles.has(role));
    if (left.length === targets.length) {
      continue;
    }
    if (left.length === 0) {
      policies.delete(key);
    } else {
      policies.set(key, {
        ...policy,
        definition: { ...policy.definition, roles: left as unknown as SchemaValue },
      });
    }
  }
};

/** Drops the objects `ids` and `extensions`, each kind through its own helper, with `CASCADE`. */
const cascadeOwned = (
  { collationUsers, holders }: OwnedDropContext,
  ids: ReadonlySet<string>,
): Refusal | undefined => {
  const has = (list: string, key: string) => ids.has(`${list}\u0000${key}`);
  const members = (slot: Slot) =>
    [...(mapOf(holders, slot)?.keys() ?? [])].filter((key) => has(slot, key));
  const remove = (map: Map<string, unknown> | undefined, list: string) => {
    [...(map?.keys() ?? [])].filter((key) => has(list, key)).forEach((key) => map!.delete(key));
  };
  remove(holders.eventTriggers, "eventTriggers");
  remove(holders.publications, "publications");
  remove(holders.foreignData, "userMappings");
  const drop: MemberDrop = {
    cascade: true,
    extension: "",
    forget: (slot, key) => forgetsComments(holders, slot, key),
    members,
  };
  const names = (list: string) =>
    [...ids].flatMap((id) => (id.startsWith(`${list}\u0000`) ? [id.slice(list.length + 1)] : []));
  return (
    dropForeign(holders, drop) ??
    dropLanguages(holders, drop) ??
    cascadeResidents(holders, has, collationUsers) ??
    dropNamespaces(holders, {
      cascade: true,
      collationUsers,
      ifExists: true,
      names: names("namespaces"),
    }) ??
    dropExtensions(holders, {
      cascade: true,
      ...schemaDropper(holders, collationUsers),
      ifExists: true,
      names: names("extensions"),
    })
  );
};

/** Deletes the comments and labels of the objects of `before` that went. */
const forgetOwned = (holders: RoleHolders, before: ReturnType<typeof snapshot>): void => {
  for (const [list, items] of before.lists) {
    const now = listOf(holders, list);
    for (const [key, item] of items) {
      if (now.has(key)) {
        continue;
      }
      if (list === "publications") {
        forgetSlot(holders.comments, JSON.stringify(["publication", key]));
      } else if (list === "statistics object") {
        forgetSlot(
          holders.comments,
          JSON.stringify(["statistics", tableKey((item as Item).identity!)]),
        );
      } else if (list !== "policies" && list !== "rules" && list !== "triggers") {
        forgetsComments(holders, list, key);
      }
    }
  }
};

/**
 * The objects `roles` own go, with the policies that target them alone and, with `cascade`, what
 * depends on them; without it such a dependent refuses. All or none. Databases, tablespaces and
 * subscriptions are of shared catalogs, and stay.
 */
const dropOwnedObjects = (
  context: OwnedDropContext,
  statement: DropOwned,
  roles: ReadonlySet<string>,
): Refusal | undefined => {
  const { holders } = context;
  const ids = new Set<string>();
  for (const item of objectsOwnedBy(context, roles)) {
    if (!["database", "tablespace", "subscription"].includes(item.kind)) {
      ids.add(`${item.kind === "publication" ? "publications" : item.kind}\u0000${item.name}`);
    }
  }
  for (const name of extensionsOwnedBy(context, roles)) {
    ids.add(`extensions\u0000${name}`);
  }
  for (const [key, item] of holders.foreignData) {
    if (item.kind === "userMapping" && roles.has(item.role)) {
      ids.add(`userMappings\u0000${key}`);
      ids.add(`foreignData\u0000${key}`);
    }
  }
  const restore = saved(holders);
  leavePolicies(holders.policies, roles);
  const before = snapshot(holders);
  const held = listMembers(holders);
  const cascaded = cascadeOwned(context, ids);
  // A member of an extension that stays is refused before what depends on it.
  const refused = cascaded ?? lostMembers(held, holders, statement, ids).refusal;
  const [first] =
    statement.cascade === true || refused !== undefined ? [] : dependents(before, holders, ids);
  const problem: Refusal | undefined =
    first !== undefined || (refused !== undefined && statement.cascade !== true)
      ? {
          code: "DependentObject",
          reason:
            first === undefined && refused!.reason.startsWith("cannot drop ")
              ? refused!.reason
              : `cannot drop desired object(s) because other objects depend on them (${first === undefined ? refused!.reason : `${first} depends on them`})`,
        }
      : refused;
  if (problem !== undefined) {
    restore();
    return problem;
  }
  forgetOwned(holders, before);
  return undefined;
};

/** The tables and columns that `DROP OWNED` takes, the state left as it was. */
export const dropOwnedLosses = (context: OwnedDropContext, statement: DropOwned) =>
  dropLosses(context.holders, () =>
    dropOwnedObjects(context, statement, new Set(statement.roles.map(recorded))),
  );

/** The privileges granted to `role` on what remains, its default privileges and memberships. */
const forgetRole = (context: DropOwnedContext, role: string): void => {
  const { cluster, holders } = context;
  const state = context.commentState();
  for (const [key, text] of holders.comments) {
    const slot = readPrivilegeSlot(key);
    const access = slot === undefined ? undefined : slotAccess(state, slot);
    if (access === undefined) {
      continue;
    }
    const items = revokedFromRole(JSON.parse(text) as AccessItem[], role, access.owner);
    if (items === undefined) {
      continue;
    }
    if (sameAccess(items, access.fallback)) {
      holders.comments.delete(key);
    } else {
      holders.comments.set(key, JSON.stringify(items));
    }
  }
  revokeClusterRole(cluster, role);
  dropRoleDefaultPrivileges(holders.defaultPrivileges, role);
  dropGrantedMemberships(cluster, role);
};

/** `DROP OWNED BY role, … [CASCADE | RESTRICT]`, all or none. */
export const dropOwned = (context: DropOwnedContext, statement: DropOwned): Refusal | undefined => {
  const verb = `DROP OWNED BY ${statement.roles.join(", ")}`;
  const used = new Set<string>();
  const roles = namedRoles(context, verb, statement.roles, used);
  const refused = "code" in roles ? roles : predefinedRefusal(verb, roles, "drop objects");
  if (refused !== undefined) {
    // `refused` writes the statement before the reason.
    return { code: refused.code, reason: refused.message.slice(verb.length + 2) };
  }
  const names = roles as readonly string[];
  const problem = dropOwnedObjects(context, statement, new Set(names));
  if (problem !== undefined) {
    return problem;
  }
  used.forEach(context.use);
  new Set(names).forEach((role) => forgetRole(context, role));
  return undefined;
};
