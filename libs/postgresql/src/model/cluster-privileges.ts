// The access lists the cluster state keeps in the definitions of databases, tablespaces and
// parameters (planner decision E8). The list of an object replay created is complete: absent, it is
// PostgreSQL's default, and empty, nothing is granted. Of any other target only the items replay
// granted are known.
import type { SchemaValue } from "@uncutsql/core";

import { isOwnerWord } from "../codecs/alter-table.ts";
import { defaultAccess, isDefaultAccess, replaceAccessRole } from "./access-lists.ts";
import type { AccessItem, AccessKind } from "./access-lists.ts";
import { ownerOption } from "./identity.ts";

const privilegesKey = "postgresql:privileges";

type Definition = { readonly [key: string]: SchemaValue };

/** The owner as access items name it: the model records none for the running role. */
export const ownerOfDefinition = (definition: Definition | undefined): string =>
  (definition?.[ownerOption] as string | undefined) ?? "CURRENT_USER";

/** The items `definition` records; `undefined` when it records no list. */
export const recordedAccess = (
  definition: Definition | undefined,
): readonly AccessItem[] | undefined =>
  definition?.[privilegesKey] as unknown as readonly AccessItem[] | undefined;

/** `definition` recording `items`, or no list without them. */
const withAccess = (
  definition: Definition | undefined,
  items: readonly AccessItem[] | undefined,
): Definition => {
  const { [privilegesKey]: _, ...rest } = definition ?? {};
  return items === undefined ? rest : { ...rest, [privilegesKey]: items as unknown as SchemaValue };
};

/** The items a statement starts from. */
export const knownAccess = (
  kind: AccessKind,
  definition: Definition | undefined,
  complete: boolean,
): readonly AccessItem[] =>
  recordedAccess(definition) ??
  (complete ? defaultAccess(kind, ownerOfDefinition(definition)) : undefined) ??
  [];

/**
 * `definition` after a statement left `items`: a complete list equal to the default is absent, and
 * so is a partial one without items.
 */
export const writeAccess = (
  kind: AccessKind,
  definition: Definition | undefined,
  complete: boolean,
  items: readonly AccessItem[],
): Definition => {
  const absent = complete
    ? isDefaultAccess(kind, ownerOfDefinition(definition), items)
    : items.length === 0;
  return withAccess(definition, absent ? undefined : items);
};

/** `definition` owned by `owner` as the model records it: no key for the running role. */
export const withOwner = (definition: Definition, owner: string): Definition => {
  const { [ownerOption]: _, ...rest } = definition;
  return isOwnerWord(owner) ? rest : { ...rest, [ownerOption]: owner };
};

/**
 * The definition of a created object after `OWNER TO`, its list following the old owner
 * (`aclnewowner`).
 */
export const changeOwner = (kind: AccessKind, previous: Definition, owner: string): Definition => {
  const next = withOwner(previous, owner);
  const items = recordedAccess(previous);
  return items === undefined
    ? next
    : writeAccess(
        kind,
        next,
        true,
        replaceAccessRole(items, ownerOfDefinition(previous), ownerOfDefinition(next)),
      );
};

/** `definition` with the role `from` renamed `to` in its list. */
export const renameAccessRole = (definition: Definition, from: string, to: string): Definition => {
  const items = recordedAccess(definition);
  return items === undefined
    ? definition
    : withAccess(definition, replaceAccessRole(items, from, to));
};
