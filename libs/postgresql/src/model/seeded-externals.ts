// Externals that seed `toDatabaseSchema` (ADR 0036 amendment A2).
import { functionKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseForeignData,
  DatabaseFunction,
  DatabasePublication,
  DatabaseTable,
} from "@uncutsql/core";

import type { Statement } from "../codecs/schema.ts";
import { enumModel } from "./enums.ts";
import { serverId, wrapperId } from "./foreign-data.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { savedContents } from "./transactions.ts";

/** The lists of externals that reading a document keeps, which the seed is written into. */
export interface ExternalLists {
  readonly databases: { readonly name: string }[];
  readonly enums: readonly DatabaseEnum[][];
  /** The external enums by table key, which type names resolve against. */
  readonly enumTypes: Map<string, DatabaseEnum>;
  readonly extensions: DatabaseExtension[];
  readonly foreignData: DatabaseForeignData[];
  readonly functions: DatabaseFunction[];
  readonly publications: DatabasePublication[];
  readonly roles: { readonly name: string }[];
  readonly tables: readonly DatabaseTable[][];
  readonly tablespaces: { readonly name: string }[];
}

export interface Seed {
  /** Whether `item` is an external of the seed, not one the document declares. */
  readonly isSeeded: (item: object) => boolean;
  /**
   * Saves what the seed remembers; the returned function restores it, along with the lists, which
   * the caller restores.
   */
  readonly save: () => () => void;
  /** Stops seeding the database, which the document declares as external from here on. */
  readonly shadowDatabase: (name: string) => void;
  /** Stops seeding the extension, which the document declares as external from here on. */
  readonly shadowExtension: (name: string) => void;
  /** Stops seeding the wrapper or server, which the document declares as external from here on. */
  readonly shadowForeignData: (kind: "foreignDataWrapper" | "server", name: string) => void;
  /** Stops seeding the function, which the document declares as external from here on. */
  readonly shadowFunction: (fn: DatabaseFunction) => void;
  /** Stops seeding the publication, which the document declares as external from here on. */
  readonly shadowPublication: (name: string) => void;
  /** Stops seeding the role, which the document declares as external from here on. */
  readonly shadowRole: (name: string) => void;
  /** Stops seeding the tablespace, which the document declares as external from here on. */
  readonly shadowTablespace: (name: string) => void;
  /** Rewrites the seeded entries of the lists for the structure as it is now. */
  readonly sync: () => void;
}

/**
 * Keeps the seeded entries at the start of `list`. Renames rewrite a list without moving its
 * entries, and the next call restores the seed as declared. `counts` holds how many there are.
 */
const head = <T>(list: T[], counts: number[]) => {
  const at = counts.push(0) - 1;
  return (visible: readonly T[]) => {
    list.splice(0, counts[at]!, ...visible);
    counts[at] = visible.length;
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
    /** The managed wrappers and servers, by `wrapperId` and `serverId`. */
    readonly foreignData: ReadonlyMap<string, unknown>;
    readonly namespaces: ReadonlyMap<string, unknown>;
    readonly publications: ReadonlyMap<string, unknown>;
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
  const publications = externals?.publications ?? [];
  const foreignData = externals?.foreignData ?? [];
  const roles = externals?.roles ?? [];
  const databases = externals?.databases ?? [];
  const tablespaces = externals?.tablespaces ?? [];
  const seeded = new Set<object>([
    ...enums,
    ...tables,
    ...functions,
    ...extensions,
    ...publications,
    ...foreignData,
    ...roles,
    ...databases,
    ...tablespaces,
  ]);
  const shadowedExtensions = new Set<string>();
  const shadowedPublications = new Set<string>();
  const shadowedForeignData = new Set<string>();
  const shadowedFunctions = new Set<string>();
  const shadowedRoles = new Set<string>();
  const shadowedDatabases = new Set<string>();
  const shadowedTablespaces = new Set<string>();
  const unmanaged = (schema: string | undefined) =>
    !managed.namespaces.has(schema ?? defaultNamespace);
  const counts: number[] = [];
  const enumHeads = lists.enums.map((list) => head(list, counts));
  const tableHeads = lists.tables.map((list) => head(list, counts));
  const extensionHead = head(lists.extensions, counts);
  const functionHead = head(lists.functions, counts);
  const publicationHead = head(lists.publications, counts);
  const foreignDataHead = head(lists.foreignData, counts);
  const roleHead = head(lists.roles, counts);
  const databaseHead = head(lists.databases, counts);
  const tablespaceHead = head(lists.tablespaces, counts);
  const foreignDataId = (item: DatabaseForeignData) =>
    item.kind === "foreignDataWrapper" || item.kind === "server"
      ? JSON.stringify([item.kind, item.name])
      : "";
  return {
    isSeeded: (item) => seeded.has(item),
    save: () =>
      savedContents({
        counts,
        shadowedDatabases,
        shadowedExtensions,
        shadowedForeignData,
        shadowedFunctions,
        shadowedPublications,
        shadowedRoles,
        shadowedTablespaces,
      }),
    shadowDatabase: (name) => shadowedDatabases.add(name),
    shadowExtension: (name) => shadowedExtensions.add(name),
    shadowForeignData: (kind, name) => shadowedForeignData.add(JSON.stringify([kind, name])),
    shadowFunction: (fn) => shadowedFunctions.add(functionKey(fn)),
    shadowPublication: (name) => shadowedPublications.add(name),
    shadowRole: (name) => shadowedRoles.add(name),
    shadowTablespace: (name) => shadowedTablespaces.add(name),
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
      publicationHead(
        publications.filter(
          (item) => !shadowedPublications.has(item.name) && !managed.publications.has(item.name),
        ),
      );
      roleHead(roles.filter((item) => !shadowedRoles.has(item.name)));
      databaseHead(databases.filter((item) => !shadowedDatabases.has(item.name)));
      tablespaceHead(tablespaces.filter((item) => !shadowedTablespaces.has(item.name)));
      foreignDataHead(
        foreignData.filter(
          (item) =>
            !shadowedForeignData.has(foreignDataId(item)) &&
            !managed.foreignData.has(
              item.kind === "server" ? serverId(item.name) : wrapperId(item.name),
            ),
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
