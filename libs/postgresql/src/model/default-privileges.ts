// `ALTER DEFAULT PRIVILEGES` in replay (ADR 0074 Decision 6, planner decisions G3 and G4), as
// PostgreSQL 18.7 runs it (`ExecAlterDefaultPrivilegesStmt` and `SetDefaultACL`): repeated clauses,
// the grantees, the privileges, then each role and schema in turn. All entries change, or none. The
// entries are attached to no object, so they have a map of their own.
import { defaultPrivilegesKey } from "@uncutsql/core";
import type { DatabaseDefaultPrivileges } from "@uncutsql/core";

import type { AlterDefaultPrivileges } from "../codecs/default-privileges.ts";
import { accessPrivileges, sameAccess } from "./access-lists.ts";
import type { CommentState } from "./comments.ts";
import { absentDefaultPrivileges, defaultPrivilegeObjects } from "./default-privilege-entries.ts";
import type {
  DefaultPrivilegesObjects,
  DefaultPrivilegesState,
} from "./default-privilege-entries.ts";
import { resolveNamed } from "./object-privileges.ts";
import type { ObjectPrivilegeRefusal } from "./object-privileges.ts";
import { changeList, resolveGrantees } from "./privilege-statements.ts";
import { resolveRole } from "./roles.ts";

export interface DefaultPrivilegesContext {
  readonly entries: DefaultPrivilegesState;
  readonly state: CommentState;
  /** Told each external role the statement resolved. */
  readonly useRole: (name: string) => void;
}

const verb = "ALTER DEFAULT PRIVILEGES";

const refused = (code: string, message: string): ObjectPrivilegeRefusal => ({
  code,
  message: `${verb}: ${message}`,
});

/** The roles and schemas of the clauses, or the refusal of a repeated one. */
const clausesOf = ({
  clauses,
}: AlterDefaultPrivileges):
  | ObjectPrivilegeRefusal
  | { readonly roles: readonly string[]; readonly schemas: readonly string[] } => {
  const roles = clauses.flatMap((clause) => (clause._tag === "ForRoles" ? [clause.roles] : []));
  const schemas = clauses.flatMap((clause) =>
    clause._tag === "InSchemas" ? [clause.schemas] : [],
  );
  return roles.length > 1 || schemas.length > 1
    ? refused("IncompatibleChange", "conflicting or redundant options")
    : { roles: roles[0] ?? ["CURRENT_USER"], schemas: schemas[0] ?? [] };
};

export const changeDefaultPrivileges = (
  { entries, state, useRole }: DefaultPrivilegesContext,
  statement: AlterDefaultPrivileges,
): ObjectPrivilegeRefusal | undefined => {
  const clauses = clausesOf(statement);
  if ("code" in clauses) {
    return clauses;
  }
  const { action } = statement;
  const objects = (Object.keys(defaultPrivilegeObjects) as DefaultPrivilegesObjects[]).find(
    (key) => defaultPrivilegeObjects[key].target === statement.objects,
  )!;
  const resolved = resolveGrantees(action, state.roles, verb);
  if ("code" in resolved) {
    return resolved;
  }
  const privileges = accessPrivileges(
    defaultPrivilegeObjects[objects].kind,
    action.privileges,
    "default privileges cannot be set for columns",
  );
  if ("code" in privileges) {
    return refused(privileges.code, privileges.message);
  }
  const external = new Set(resolved.external);
  // A role or schema listed twice changes on top of its first change.
  const changed = new Map<string, DatabaseDefaultPrivileges | undefined>();
  for (const written of clauses.roles) {
    const found = resolveRole({ allowsPublic: false, role: written, verb }, state.roles);
    if ("code" in found) {
      return found;
    }
    if (found.kind === "external") {
      external.add(written);
    }
    const role = found.kind === "current" ? "CURRENT_USER" : written;
    for (const schema of clauses.schemas.length ? clauses.schemas : [undefined]) {
      if (schema !== undefined) {
        const namespace = resolveNamed(state, "SCHEMA", schema);
        if ("code" in namespace) {
          return refused(namespace.code, namespace.reason);
        }
        // PostgreSQL looks the schema up before it refuses the clause for the kind.
        if (objects === "schemas" || objects === "largeObjects") {
          return refused(
            "IncompatibleChange",
            `cannot use IN SCHEMA clause when using GRANT/REVOKE ON ${statement.objects}`,
          );
        }
      }
      const identity = { objects, role, ...(schema === undefined ? {} : { schema }) };
      const key = defaultPrivilegesKey(identity);
      const absent = absentDefaultPrivileges(identity);
      const entry = changed.has(key) ? changed.get(key) : entries.get(key);
      const items = changeList(action, entry?.items ?? absent, {
        grantees: resolved.grantees,
        owner: role,
        privileges,
      });
      if ("code" in items) {
        return refused(items.code, items.message);
      }
      changed.set(key, sameAccess(items, absent) ? undefined : { ...identity, items });
    }
  }
  for (const [key, entry] of changed) {
    if (entry === undefined) {
      entries.delete(key);
    } else {
      entries.set(key, entry);
    }
  }
  external.forEach(useRole);
  return undefined;
};
