// What a `GRANT` or `REVOKE` names, for messages and identities. A leaf module: the role references
// and the statements both read it.
import type { GrantPrivileges, PrivilegeTarget, RevokePrivileges } from "../codecs/grant.ts";

/** The objects a target names, in written order. */
export const targetObjects = (
  target: PrivilegeTarget,
): readonly { readonly name: string; readonly schema?: string }[] => {
  if ("objects" in target) {
    return target.objects;
  }
  if ("routines" in target) {
    return target.routines;
  }
  const names = "names" in target ? target.names : "oids" in target ? target.oids : target.schemas;
  return names.map((name) => ({ name }));
};

/** The statement as its messages write it: `GRANT ON TABLE s.t, u`. */
export const privilegeVerb = (statement: GrantPrivileges | RevokePrivileges): string => {
  const { kind } = statement.target;
  const objects = targetObjects(statement.target).map(({ name, schema }) =>
    schema === undefined ? name : `${schema}.${name}`,
  );
  const written = kind.startsWith("ALL ") ? `${kind} IN SCHEMA` : kind;
  return `${statement._tag === "GrantPrivileges" ? "GRANT" : "REVOKE"} ON ${written} ${objects.join(", ")}`;
};
