// The virtual table modules that SQLite ships (ADR 0077 Decision 6) and their shadow tables.
// Names are folded unless said otherwise.
import type { DatabaseVirtualTable } from "@uncutsql/core";

import { foldIdentifier } from "./schema-identity.ts";
import { dbstat } from "./virtual-modules/dbstat.ts";
import { fts3, fts4 } from "./virtual-modules/fts3.ts";
import type { Fts3Definition } from "./virtual-modules/fts3.ts";
import { fts5 } from "./virtual-modules/fts5.ts";
import type { Fts5Definition } from "./virtual-modules/fts5.ts";
import { fts3tokenize, fts4aux, fts5vocab } from "./virtual-modules/full-text-tools.ts";
import type { KnownModule } from "./virtual-modules/shared.ts";
import { geopoly, rtree, rtreeInteger } from "./virtual-modules/spatial.ts";
import type { GeopolyDefinition, RtreeDefinition } from "./virtual-modules/spatial.ts";

/**
 * The modules whose arguments are read. A definition is only ever given back to the module that
 * read it.
 */
const known = {
  dbstat,
  fts3,
  fts3tokenize,
  fts4,
  fts4aux,
  fts5,
  fts5vocab,
  geopoly,
  rtree,
  rtree_i32: rtreeInteger,
} as unknown as Readonly<Record<string, KnownModule<unknown>>>;

export const knownModule = (module: string) =>
  Object.hasOwn(known, module) ? known[module] : undefined;

/** Whether SQLite refuses every write to a table of the module. */
export const isReadOnlyModule = (module: string) => knownModule(module)?.readOnly === true;

/** The ten modules of SQLite's build, which all support `ALTER TABLE … RENAME TO`. */
export const shippedModules: ReadonlySet<string> = new Set([
  "dbstat",
  "fts3",
  "fts3tokenize",
  "fts4",
  "fts4aux",
  "fts5",
  "fts5vocab",
  "geopoly",
  "rtree",
  "rtree_i32",
]);

/** What tells the shadow tables of a virtual table. */
type ShadowOwner = Pick<DatabaseVirtualTable, "definition" | "identity" | "module">;

export interface ShadowTable {
  readonly columns: readonly string[];
  /** The folded name, `<table>_<suffix>`. */
  readonly name: string;
  readonly rowid: boolean;
  readonly suffix: string;
}

const fullText = ["content", "docsize", "segdir", "segments", "stat"];
const tree = ["node", "parent", "rowid"];

/** The suffixes a module reserves, whatever its options. Other modules reserve nothing. */
const reserved: Readonly<Record<string, readonly string[]>> = {
  fts3: fullText,
  fts4: fullText,
  fts5: ["config", "content", "data", "docsize", "idx"],
  geopoly: tree,
  rtree: tree,
  rtree_i32: tree,
};

export const reservedShadowNames = (table: Pick<ShadowOwner, "identity" | "module">) =>
  (reserved[table.module] ?? []).map((suffix) => `${table.identity.name}_${suffix}`);

const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);

const shadow = (
  table: ShadowOwner,
  suffix: string,
  columns: readonly string[],
  rowid = true,
): ShadowTable => ({
  columns: columns.map(foldIdentifier),
  name: `${table.identity.name}_${suffix}`,
  rowid,
  suffix,
});

const fts5Shadows = (table: ShadowOwner) => {
  const definition = table.definition as unknown as Fts5Definition;
  const { columns, content } = definition;
  const kept = columns.flatMap((column, index) => (column.unindexed ? [`c${index}`] : []));
  const stored =
    content === undefined
      ? [
          ...numbered("c", columns.length),
          ...(definition.locale
            ? columns.flatMap((column, index) => (column.unindexed ? [] : [`l${index}`]))
            : []),
        ]
      : definition.contentlessUnindexed && kept.length
        ? kept
        : undefined;
  return [
    shadow(table, "data", ["id", "block"]),
    shadow(table, "idx", ["segid", "term", "pgno"], false),
    ...(stored ? [shadow(table, "content", ["id", ...stored])] : []),
    ...(definition.columnsize === false
      ? []
      : [
          shadow(table, "docsize", [
            "id",
            "sz",
            ...(definition.contentlessDelete ? ["origin"] : []),
          ]),
        ]),
    shadow(table, "config", ["k", "v"], false),
  ];
};

/** `_stat` of FTS3 comes with an `automerge` command, which replay does not follow. */
const fts3Shadows = (table: ShadowOwner) => {
  const { columns, content, languageid, matchinfo } = table.definition as unknown as Fts3Definition;
  const four = table.module === "fts4";
  return [
    ...(content === undefined
      ? [
          shadow(table, "content", [
            "docid",
            ...columns!.map((name, index) => `c${index}${name}`),
            ...(languageid === undefined ? [] : ["langid"]),
          ]),
        ]
      : []),
    shadow(table, "segments", ["blockid", "block"]),
    shadow(table, "segdir", [
      "level",
      "idx",
      "start_block",
      "leaves_end_block",
      "end_block",
      "root",
    ]),
    ...(four && matchinfo === undefined ? [shadow(table, "docsize", ["docid", "size"])] : []),
    ...(four ? [shadow(table, "stat", ["id", "value"])] : []),
  ];
};

const treeShadows = (table: ShadowOwner, auxiliary: number) => [
  shadow(table, "rowid", ["rowid", "nodeno", ...numbered("a", auxiliary)]),
  shadow(table, "node", ["nodeno", "data"]),
  shadow(table, "parent", ["nodeno", "parentnode"]),
];

/** The shadow tables that SQLite creates with the virtual table. */
export const createdShadowTables = (table: ShadowOwner): readonly ShadowTable[] => {
  switch (table.module) {
    case "fts5": {
      return fts5Shadows(table);
    }
    case "fts3":
    case "fts4": {
      return fts3Shadows(table);
    }
    case "rtree":
    case "rtree_i32": {
      const { auxiliary } = table.definition as unknown as RtreeDefinition;
      return treeShadows(table, auxiliary.length);
    }
    case "geopoly": {
      // `_shape` is the first auxiliary column.
      const { columns } = table.definition as unknown as GeopolyDefinition;
      return treeShadows(table, columns.length + 1);
    }
    default: {
      return [];
    }
  }
};

/**
 * The names that DROP TABLE of the virtual table drops although the module did not create them:
 * FTS3 and FTS4 drop `_docsize` and `_stat` whatever their options.
 */
export const alsoDroppedShadowNames = (table: ShadowOwner): readonly string[] => {
  if (table.module !== "fts3" && table.module !== "fts4") {
    return [];
  }
  const created = new Set(createdShadowTables(table).map((item) => item.suffix));
  return ["docsize", "stat"]
    .filter((suffix) => !created.has(suffix))
    .map((suffix) => `${table.identity.name}_${suffix}`);
};

/**
 * SQLite's message when the name of a shadow table to create is taken. `name` and `shadowName`
 * are as the module builds them, from the virtual table's name as written.
 */
export const shadowCollisionMessage = (
  module: string,
  name: string,
  shadowName: string,
  taken: "index" | "table" | "view",
): string => {
  if (module === "fts3" || module === "fts4") {
    return `vtable constructor failed: ${name}`;
  }
  const reason =
    taken === "index"
      ? `there is already an index named ${shadowName}`
      : module === "fts5"
        ? `${taken} '${shadowName}' already exists`
        : `${taken} "${shadowName}" already exists`;
  return module === "fts5" ? `fts5: error creating shadow table ${shadowName}: ${reason}` : reason;
};
