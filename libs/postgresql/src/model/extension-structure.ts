// What the changes of an extension edit, and the check every one of them starts with. A module of
// its own so that the members of an extension (`extension-members.ts`) and the changes that use
// them (`extension-changes.ts`) do not import each other.
import type { DatabaseCollation, DatabaseExtension, DatabaseNamespace } from "@uncutsql/core";

import type { Refusal } from "./alterations.ts";
import { writtenName } from "./extensions/declarations.ts";
import type { TypeStructure } from "./type-changes.ts";

/** `TypeStructure` with the extensions declared so far, which the changes edit in place. */
export interface ExtensionStructure extends TypeStructure {
  /** The collations, where the statement reads them: a member may be one (ADR 0061 Decision 13.3). */
  readonly collations?: Map<string, DatabaseCollation>;
  readonly extensions: DatabaseExtension[];
  readonly externalExtensions: readonly DatabaseExtension[];
  /** The schemas, where the statement reads them: a member may be one. */
  readonly namespaces?: Map<string, DatabaseNamespace>;
}

/** Why `name` is not a managed extension. */
export const notManaged = (state: ExtensionStructure, name: string): Refusal | undefined => {
  if (state.extensions.some((item) => item.name === name)) {
    return undefined;
  }
  return state.externalExtensions.some((item) => item.name === name)
    ? {
        code: "UndeclaredExtension",
        reason: `extension ${writtenName(name)} is external, which another tool owns; change its DECLARE EXTERNAL EXTENSION`,
      }
    : {
        code: "UndeclaredExtension",
        missing: JSON.stringify(["extension", name]),
        reason: `extension ${writtenName(name)} is not declared by an earlier statement`,
      };
};
