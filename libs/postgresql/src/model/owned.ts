// The OWNED statements (ADR 0074 Decision 7, planner decisions H7 to H9): the roles they list and
// the objects those roles own. Messages and the order of the checks are those of PostgreSQL 18.7
// (`ReassignOwnedObjects`, `shdepReassignOwned`). A refused statement changes nothing.
import type { ReassignOwned } from "../codecs/owned.ts";
import { builtinRoles } from "./builtin-catalog.ts";
import { isCreatedDatabase } from "./databases.ts";
import { defaultExtension } from "./extensions/declarations.ts";
import { defaultNamespace } from "./identity.ts";
import { namedRole, namedRoles, recordChange, refusal } from "./role-statements.ts";
import type { ClusterRefusal, RoleContext } from "./role-statements.ts";
import { ownedObjects } from "./roles.ts";
import type { Owned } from "./roles.ts";
import { isCreatedTablespace } from "./tablespace-statements.ts";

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
function* objectsOwnedBy(context: OwnedContext, roles: ReadonlySet<string>): Generator<Owned> {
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
const extensionsOwnedBy = (context: OwnedContext, roles: ReadonlySet<string>): readonly string[] =>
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
