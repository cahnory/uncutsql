// What every `GRANT` and `REVOKE` shares (the objects of the database are in
// `object-privileges.ts`), and `GRANT` and `REVOKE ON DATABASE, TABLESPACE, PARAMETER` in replay (ADR 0074 Decision 8.4, planner
// decisions E1, E2, E8 and E9). Messages and the order of the checks are those of PostgreSQL 18.7
// (`ExecuteGrantStmt`, `objectNamesToOids` and `merge_acl_with_grant`): `GRANTED BY`, the targets,
// the grantees, the privileges, then each list. All targets change, or none.
import type { ClusterPrivilegeTarget, GrantPrivileges, RevokePrivileges } from "../codecs/grant.ts";
import type { RunningRole } from "../documents.ts";
import { accessPrivileges, grantAccess, revokeAccess } from "./access-lists.ts";
import type { AccessItem, AccessRefusal } from "./access-lists.ts";
import {
  knownAccess,
  ownerOfDefinition,
  recordedAccess,
  writeAccess,
} from "./cluster-privileges.ts";
import { clusterDatabaseScope, isCreatedDatabase, resolveDatabase } from "./databases.ts";
import { privilegeVerb } from "./privilege-targets.ts";
import { parameterName } from "./role-settings.ts";
import {
  isMemberOf,
  plainCurrentRole,
  recordChange,
  refusal,
  roleScope,
} from "./role-statements.ts";
import type {
  ClusterDefinition,
  ClusterRefusal,
  ClusterState,
  RoleMembership,
} from "./role-statements.ts";
import { resolveRole } from "./roles.ts";
import type { RoleScope } from "./roles.ts";
import { parameterEntry, writeParameter } from "./system-settings.ts";
import { clusterTablespaceScope, isCreatedTablespace } from "./tablespace-statements.ts";
import type { TablespaceContext } from "./tablespace-statements.ts";
import { initialSystemTablespaces, tablespaceKind } from "./tablespaces.ts";

type PrivilegeStatement = GrantPrivileges | RevokePrivileges;

type Statement = PrivilegeStatement & { readonly target: ClusterPrivilegeTarget };

/** Whether the target is one of the cluster, which `changePrivileges` models. */
export const isClusterPrivileges = (statement: PrivilegeStatement): statement is Statement =>
  ["DATABASE", "PARAMETER", "TABLESPACE"].includes(statement.target.kind);

/** One object a statement names, resolved. */
interface Target {
  /** Whether replay created it, so that its list is complete. */
  readonly complete: boolean;
  readonly definition: ClusterDefinition | undefined;
  /** The name the cluster state holds it under. */
  readonly name: string;
  /** Records the external name the statement resolved. */
  readonly use: () => void;
  readonly write: (definition: ClusterDefinition) => void;
}

/**
 * Writes the definition of a database or tablespace. One replay neither created nor has to list,
 * its name resolving without an entry, goes when nothing is known of it.
 */
const writeObject = (
  definitions: Map<string, ClusterDefinition | undefined>,
  name: string,
  listed: boolean,
  definition: ClusterDefinition,
): void => {
  if (!listed && Object.keys(definition).length === 0) {
    definitions.delete(name);
  } else {
    definitions.set(name, definition);
  }
};

const resolveTarget = (
  context: TablespaceContext,
  kind: Statement["target"]["kind"],
  written: string,
  verb: string,
): ClusterRefusal | Target => {
  const { cluster } = context;
  switch (kind) {
    case "DATABASE": {
      const found = resolveDatabase(
        written,
        verb,
        clusterDatabaseScope(cluster, context.databases.externals),
      );
      if ("code" in found) {
        return found;
      }
      const definition = cluster.databases.get(written);
      const complete = isCreatedDatabase(definition);
      return {
        complete,
        definition,
        name: written,
        use: () => {
          if (found.kind === "external") {
            context.useDatabase(written);
          }
        },
        write: (next) =>
          writeObject(cluster.databases, written, complete || found.kind === "environment", next),
      };
    }
    case "TABLESPACE": {
      const found = tablespaceKind(
        written,
        clusterTablespaceScope(cluster, context.externalTablespaces),
      );
      if (found === undefined) {
        return refusal("UndeclaredTablespace", verb, `tablespace "${written}" does not exist`);
      }
      const definition = cluster.tablespaces.get(written);
      const complete = isCreatedTablespace(definition);
      // A renamed system tablespace is listed under its new name.
      const renamedSystem =
        found === "system" && !Object.values(initialSystemTablespaces).includes(written);
      return {
        complete,
        definition,
        name: written,
        use: () => {
          if (found === "external") {
            context.useTablespace(written);
          }
        },
        write: (next) =>
          writeObject(
            cluster.tablespaces,
            written,
            complete || renamedSystem || found === "environment",
            next,
          ),
      };
    }
    case "PARAMETER": {
      const found = parameterName(written);
      if ("code" in found) {
        return refusal(found.code, verb, found.message);
      }
      // As `pg_parameter_acl` holds it.
      const name = found.name.toLowerCase();
      return {
        complete: false,
        definition: parameterEntry(cluster, name)?.[1],
        name,
        use: () => {},
        write: (next) => writeParameter(cluster, name, next),
      };
    }
  }
};

/** A current role that can grant as itself (H5), with the memberships of the statement. */
export interface ActingRole {
  readonly memberships: readonly RoleMembership[];
  readonly name: string;
}

/** The current role when replay created it without `SUPERUSER`. */
export const actingRole = (
  cluster: ClusterState,
  running: RunningRole | undefined,
): ActingRole | undefined => {
  const name = plainCurrentRole(cluster, running);
  return name === undefined ? undefined : { memberships: cluster.memberships, name };
};

/**
 * The grantor of what a statement grants or revokes on a target of `owner`, and the privileges of
 * it (H5). The owner, unless the acting role is not a member of the owner and holds a grant option
 * in `items` for some of them: PostgreSQL then changes those, as that role (`select_best_grantor`).
 */
export const selectGrantor = (
  acting: ActingRole | undefined,
  items: readonly AccessItem[],
  owner: string,
  privileges: readonly string[],
): { readonly grantor: string; readonly privileges: readonly string[] } => {
  if (acting !== undefined && !isMemberOf(acting.memberships, acting.name, owner)) {
    const held = privileges.filter((privilege) =>
      items.some(
        (item) => item.grantee === acting.name && item.grantable && item.privilege === privilege,
      ),
    );
    if (held.length > 0) {
      return { grantor: acting.name, privileges: held };
    }
  }
  return { grantor: owner, privileges };
};

/** `GRANTED BY`: only the current user may be named (ADR 0074, planner decision E8). */
export const grantedByProblem = (
  grantedBy: string | undefined,
  scope: RoleScope,
  verb: string,
  current: string | undefined,
): ClusterRefusal | undefined => {
  if (grantedBy === undefined) {
    return undefined;
  }
  const found = resolveRole({ allowsPublic: false, role: grantedBy, verb }, scope);
  if ("code" in found) {
    return found;
  }
  // After a switch the current role has a name; without one, a named role is never assumed to be
  // the migration role.
  return (current === undefined ? found.kind === "current" : grantedBy === current)
    ? undefined
    : refusal("IncompatibleChange", verb, "grantor must be current user");
};

/** The grantees as access items name them, with the external roles among them. */
export const resolveGrantees = (
  statement: Pick<PrivilegeStatement, "grantees">,
  scope: RoleScope,
  verb: string,
):
  | ClusterRefusal
  | { readonly external: ReadonlySet<string>; readonly grantees: readonly string[] } => {
  const external = new Set<string>();
  const grantees: string[] = [];
  for (const grantee of statement.grantees) {
    const role = grantee._tag === "Public" ? "PUBLIC" : grantee.role;
    const found = resolveRole({ allowsPublic: true, role, verb }, scope);
    if ("code" in found) {
      return found;
    }
    if (found.kind === "external") {
      external.add(role);
    }
    grantees.push(
      found.kind === "public" ? "public" : found.kind === "current" ? "CURRENT_USER" : role,
    );
  }
  return { external, grantees };
};

/** The list `statement` makes of `items`, by default with the owner of the target as grantor (F5). */
export const changeList = (
  statement:
    | Pick<GrantPrivileges, "_tag" | "grantOption">
    | Pick<RevokePrivileges, "_tag" | "cascade" | "grantOptionFor">,
  items: readonly AccessItem[],
  change: {
    readonly grantees: readonly string[];
    readonly grantor?: string;
    readonly owner: string;
    readonly privileges: readonly string[];
  },
): readonly AccessItem[] | AccessRefusal => {
  const { grantees, owner, privileges } = change;
  const written = { grantees, grantor: change.grantor ?? owner, privileges };
  return statement._tag === "GrantPrivileges"
    ? grantAccess(items, { ...written, grantOption: statement.grantOption === true, owner })
    : revokeAccess(items, {
        ...written,
        cascade: statement.cascade === true,
        optionOnly: statement.grantOptionFor === true,
        owner,
      });
};

export const changePrivileges = (
  context: TablespaceContext,
  statement: Statement,
): ClusterRefusal | undefined => {
  const { cluster } = context;
  const { grantedBy, target } = statement;
  const { kind } = target;
  const verb = privilegeVerb(statement);
  const scope = roleScope(cluster, context.externals);
  const grantedByRefusal = grantedByProblem(grantedBy, scope, verb, context.running?.current);
  if (grantedByRefusal !== undefined) {
    return grantedByRefusal;
  }
  const acting = actingRole(cluster, context.running);
  const targets: Target[] = [];
  for (const written of target.names) {
    const found = resolveTarget(context, kind, written, verb);
    if ("code" in found) {
      return found;
    }
    targets.push(found);
  }
  const resolved = resolveGrantees(statement, scope, verb);
  if ("code" in resolved) {
    return resolved;
  }
  const { grantees } = resolved;
  const privileges = accessPrivileges(kind, statement.privileges);
  if ("code" in privileges) {
    return refusal(privileges.code, verb, privileges.message);
  }
  // A name listed twice changes once: a grant and a revoke repeated give the same list.
  const changes = new Map<string, { items: readonly AccessItem[]; target: Target }>();
  for (const item of targets) {
    const owner = item.complete ? ownerOfDefinition(item.definition) : "CURRENT_USER";
    const known = knownAccess(kind, item.definition, item.complete);
    const chosen = selectGrantor(acting, known, owner, privileges);
    const items = changeList(statement, known, { ...chosen, grantees, owner });
    if ("code" in items) {
      return refusal(items.code, verb, items.message);
    }
    changes.set(item.name, { items, target: item });
  }
  for (const { items, target: item } of changes.values()) {
    item.write(writeAccess(kind, item.definition, item.complete, items));
    item.use();
  }
  resolved.external.forEach(context.use);
  for (const item of targets) {
    recordChange(
      cluster,
      kind.toLowerCase() as "database" | "parameter" | "tablespace",
      "alter",
      item.name,
    );
  }
  return undefined;
};

/**
 * `DROP OWNED`: `items` without the privileges the owner of the target granted `role`, and what
 * depends on them. A grant by another role stays, as in PostgreSQL. `undefined`: nothing to revoke.
 */
export const revokedFromRole = (
  items: readonly AccessItem[],
  role: string,
  owner: string,
): readonly AccessItem[] | undefined => {
  const granted = items.filter((item) => item.grantee === role && item.grantor === owner);
  if (role === owner || granted.length === 0) {
    return undefined;
  }
  const next = revokeAccess(items, {
    cascade: true,
    grantees: [role],
    grantor: owner,
    optionOnly: false,
    owner,
    privileges: granted.map((item) => item.privilege),
  });
  // With `cascade`, a revoke is never refused.
  return "code" in next ? undefined : next;
};

/** `DROP OWNED` on the databases, tablespaces and parameters; each changed one is recorded. */
export const revokeClusterRole = (cluster: ClusterState, role: string): void => {
  const kinds = [
    ["DATABASE", cluster.databases, isCreatedDatabase],
    ["TABLESPACE", cluster.tablespaces, isCreatedTablespace],
    ["PARAMETER", cluster.parameters, () => false],
  ] as const;
  for (const [kind, definitions, isComplete] of kinds) {
    // A snapshot: writing a parameter may re-insert its entry.
    for (const [name, definition] of Array.from(definitions)) {
      const items = recordedAccess(definition);
      const next =
        items === undefined
          ? undefined
          : revokedFromRole(items, role, ownerOfDefinition(definition));
      if (next === undefined) {
        continue;
      }
      const written = writeAccess(kind, definition, isComplete(definition), next);
      if (kind === "PARAMETER") {
        writeParameter(cluster, name, written);
      } else {
        definitions.set(name, written);
      }
      recordChange(
        cluster,
        kind.toLowerCase() as "database" | "parameter" | "tablespace",
        "alter",
        kind === "PARAMETER" ? name.toLowerCase() : name,
      );
    }
  }
};
