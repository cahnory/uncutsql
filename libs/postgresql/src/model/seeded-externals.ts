// Externals that seed `toDatabaseSchema` (ADR 0036 amendment A2).
import { functionKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseFunction,
  DatabaseTable,
} from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import { enumModel } from "./enums.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";

/** The lists of externals that reading a document keeps, which the seed is written into. */
export interface ExternalLists {
  readonly enums: readonly DatabaseEnum[][];
  /** The external enums by table key, which type names resolve against. */
  readonly enumTypes: Map<string, DatabaseEnum>;
  readonly extensions: DatabaseExtension[];
  readonly functions: DatabaseFunction[];
  readonly tables: readonly DatabaseTable[][];
}

export interface Seed {
  /** Whether `item` is an external of the seed, not one the document declares. */
  readonly isSeeded: (item: object) => boolean;
  /** Stops seeding the extension, which the document declares as external from here on. */
  readonly shadowExtension: (name: string) => void;
  /** Stops seeding the function, which the document declares as external from here on. */
  readonly shadowFunction: (fn: DatabaseFunction) => void;
  /** Rewrites the seeded entries of the lists for the structure as it is now. */
  readonly sync: () => void;
}

/**
 * Keeps the seeded entries at the start of `list`. Renames rewrite a list without moving its
 * entries, and the next call restores the seed as declared.
 */
const head = <T>(list: T[]) => {
  let count = 0;
  return (visible: readonly T[]) => {
    list.splice(0, count, ...visible);
    count = visible.length;
  };
};

/**
 * Seeded externals count as declared before the first statement. One is hidden while the structure
 * manages its namespace or, for an extension, has a managed extension of its name. A document's own
 * declaration replaces the seeded one of the same key.
 */
export const seedExternals = (
  externals: DatabaseExternals | undefined,
  statements: readonly Statement[],
  managed: {
    readonly extensions: readonly DatabaseExtension[];
    readonly namespaces: ReadonlyMap<string, unknown>;
  },
  lists: ExternalLists,
): Seed => {
  const declared = new Set(
    statements.flatMap((statement) => {
      switch (statement._tag) {
        case "DeclareExternalTable":
          return [
            JSON.stringify(["table", tableKey(relationIdentity(statement.schema, statement.name))]),
          ];
        case "DeclareExternalType":
          return [JSON.stringify(["enum", tableKey(enumModel(statement).enum.identity)])];
        default:
          return [];
      }
    }),
  );
  const enums = (externals?.enums ?? []).filter(
    (item) => !declared.has(JSON.stringify(["enum", tableKey(item.identity)])),
  );
  const tables = (externals?.tables ?? []).filter(
    (item) => !declared.has(JSON.stringify(["table", tableKey(item.identity)])),
  );
  const functions = externals?.functions ?? [];
  const extensions = externals?.extensions ?? [];
  const seeded = new Set<object>([...enums, ...tables, ...functions, ...extensions]);
  const shadowedExtensions = new Set<string>();
  const shadowedFunctions = new Set<string>();
  const unmanaged = (schema: string | undefined) =>
    !managed.namespaces.has(schema ?? defaultNamespace);
  const enumHeads = lists.enums.map(head);
  const tableHeads = lists.tables.map(head);
  const extensionHead = head(lists.extensions);
  const functionHead = head(lists.functions);
  return {
    isSeeded: (item) => seeded.has(item),
    shadowExtension: (name) => shadowedExtensions.add(name),
    shadowFunction: (fn) => shadowedFunctions.add(functionKey(fn)),
    sync: () => {
      if (!seeded.size) {
        return;
      }
      const visibleEnums = enums.filter((item) => unmanaged(item.identity.schema));
      for (const item of enums) {
        lists.enumTypes.delete(tableKey(item.identity));
      }
      for (const item of visibleEnums) {
        lists.enumTypes.set(tableKey(item.identity), item);
      }
      enumHeads.forEach((write) => write(visibleEnums));
      const visibleTables = tables.filter((item) => unmanaged(item.identity.schema));
      tableHeads.forEach((write) => write(visibleTables));
      functionHead(
        functions.filter(
          (item) => unmanaged(item.identity.schema) && !shadowedFunctions.has(functionKey(item)),
        ),
      );
      extensionHead(
        extensions.filter(
          (item) =>
            unmanaged(item.schema) &&
            !shadowedExtensions.has(item.name) &&
            !managed.extensions.some((other) => other.name === item.name),
        ),
      );
    },
  };
};
