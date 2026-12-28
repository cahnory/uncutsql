// The operations of `lowerMigration` for virtual tables (ADR 0077 Decision 10 and SQV-07).
import type { DatabaseMigration, DatabaseSchema, DatabaseVirtualTable } from "@uncutsql/core";

import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import type { CreateVirtualTable } from "./codecs/create-virtual-table.ts";
import { viewReferences } from "./references.ts";
import type { TableIdentity } from "./schema-identity.ts";
import { foldIdentifier, tableKey } from "./schema-identity.ts";
import { shadowOwner, virtualCopy } from "./virtual-changes.ts";
import type { VirtualCopy } from "./virtual-changes.ts";
import {
  alsoDroppedShadowNames,
  createdShadowTables,
  isReadOnlyModule,
  reservedShadowNames,
} from "./virtual-modules.ts";
import { externalContent, vocabularySource } from "./virtual-tables.ts";

export interface VirtualCreation {
  /** The rows of the table it replaces, copied before that one is dropped. */
  readonly copy?: VirtualCopy;
  readonly definition: CreateVirtualTable;
  readonly model: DatabaseVirtualTable;
  /** Followed by the FTS `'rebuild'` command. */
  readonly rebuild: boolean;
  readonly table: TableIdentity;
}

export interface VirtualChanges {
  readonly creations: readonly VirtualCreation[];
  /** The tables that are dropped, recreated ones included, as the previous schema holds them. */
  readonly drops: readonly DatabaseVirtualTable[];
  /** Recreated tables: the views and triggers of their schemas are created again. */
  readonly recreations: readonly TableIdentity[];
  /** Why the plan cannot be written yet. */
  readonly refusals: readonly string[];
  readonly renames: readonly {
    readonly after: DatabaseVirtualTable;
    readonly before: DatabaseVirtualTable;
  }[];
  readonly warnings: readonly {
    readonly code: "TableCopy" | "TableDataLoss";
    readonly message: string;
    readonly table: TableIdentity;
  }[];
}

export const virtualIdentity = ({ identity }: DatabaseVirtualTable): TableIdentity => ({
  name: identity.name,
  schema: identity.catalog ?? "main",
});

const keyOf = (table: DatabaseVirtualTable) => tableKey(virtualIdentity(table));

const hasOwnRows = (table: DatabaseVirtualTable) =>
  !isReadOnlyModule(table.module) && externalContent(table) === undefined;

/** Reads the procedures on virtual tables; `statements` write the desired tables. */
export const virtualChanges = (
  migration: DatabaseMigration,
  statements: readonly CreateVirtualTable[],
): VirtualChanges => {
  const definitions = new Map(
    statements.map((statement) => [
      tableKey({
        name: foldIdentifier(statement.name),
        schema: foldIdentifier(statement.schema ?? "main"),
      }),
      statement,
    ]),
  );
  const creations: VirtualCreation[] = [];
  const drops: DatabaseVirtualTable[] = [];
  const recreations: TableIdentity[] = [];
  const refusals: string[] = [];
  const renames: { after: DatabaseVirtualTable; before: DatabaseVirtualTable }[] = [];
  const warnings: VirtualChanges["warnings"][number][] = [];
  const refuse = (table: DatabaseVirtualTable, reason: string) =>
    refusals.push(`Virtual table ${table.name} cannot be written: ${reason} in SQLite yet`);
  const create = (model: DatabaseVirtualTable, rebuild: boolean, copy?: VirtualCopy) => {
    const definition = definitions.get(keyOf(model));
    if (!definition) {
      refusals.push(`Virtual table ${model.name} is absent from the desired database context`);
      return;
    }
    creations.push({
      ...(copy ? { copy } : {}),
      definition,
      model,
      rebuild,
      table: virtualIdentity(model),
    });
  };
  /** A table whose rows are copied loses none. */
  const drop = (model: DatabaseVirtualTable, verb: "Dropping" | "Recreating", copied = false) => {
    drops.push(model);
    if (!copied && hasOwnRows(model)) {
      const table = virtualIdentity(model);
      warnings.push({
        code: "TableDataLoss",
        message: `${verb} table ${tableKey(table)} removes all its data.`,
        table,
      });
    }
  };
  for (const procedure of migration.procedures) {
    switch (procedure._tag) {
      case "CreateVirtualTable": {
        create(procedure.virtualTable, false);
        break;
      }
      case "DropVirtualTable": {
        drop(procedure.virtualTable, "Dropping");
        break;
      }
      case "RenameVirtualTable": {
        renames.push({ after: procedure.after, before: procedure.before });
        break;
      }
      case "ReplaceVirtualTable": {
        const { after, before, rows } = procedure;
        const copy = rows === "copy" ? virtualCopy(before, after) : undefined;
        if (rows === "copy" && !copy) {
          refuse(before, "copying its rows is not supported");
        }
        drop(before, "Recreating", copy !== undefined);
        create(after, rows === "rebuild", copy);
        recreations.push(virtualIdentity(after));
        if (copy) {
          const table = virtualIdentity(after);
          const settings = /^fts[345]$/.test(after.module)
            ? " Settings written by FTS commands return to their defaults."
            : "";
          warnings.push({
            code: "TableCopy",
            message: `Recreating table ${tableKey(table)} copies every row.${settings}`,
            table,
          });
        }
        if (rows === "rebuild") {
          const table = virtualIdentity(after);
          warnings.push({
            code: "TableDataLoss",
            message: `Recreating table ${tableKey(table)} resets the settings written by FTS commands to their defaults.`,
            table,
          });
        }
        break;
      }
    }
  }
  return { creations, drops, recreations, refusals, renames, warnings };
};

/**
 * `items` with each after those that `before` gives it; `cycle` holds what cannot be ordered. Items
 * keep their order otherwise.
 */
const inOrder = <T>(items: readonly T[], before: (item: T) => readonly T[]) => {
  const sorted: T[] = [];
  const pending = [...items];
  while (pending.length) {
    const index = pending.findIndex((item) =>
      before(item).every((other) => other === item || !pending.includes(other)),
    );
    if (index < 0) {
      break;
    }
    sorted.push(...pending.splice(index, 1));
  }
  return { cycle: pending, sorted };
};

/** The key of the table that the external content of `table` names, or of its owner. */
export const contentKey = (
  table: DatabaseVirtualTable,
  tables: readonly DatabaseVirtualTable[],
): string | undefined => {
  const content = externalContent(table);
  if (!content) {
    return undefined;
  }
  const schema = table.identity.catalog ?? "main";
  const owner = shadowOwner(tables, schema, content.source);
  return owner ? keyOf(owner) : tableKey({ name: content.source, schema });
};

/** A table that reads another as external content is dropped before it. */
export const orderVirtualDrops = (
  drops: readonly DatabaseVirtualTable[],
): readonly DatabaseVirtualTable[] => {
  const { cycle, sorted } = inOrder(drops, (source) =>
    drops.filter((reader) => contentKey(reader, drops) === keyOf(source)),
  );
  return [...sorted, ...cycle];
};

/** The folded names that a virtual table holds in its schema: its own and its shadow tables'. */
const virtualNames = (table: DatabaseVirtualTable): readonly string[] => [
  ...new Set([
    table.identity.name,
    ...createdShadowTables(table).map((item) => item.name),
    ...alsoDroppedShadowNames(table),
    ...reservedShadowNames(table),
  ]),
];

export const virtualKeys = (table: DatabaseVirtualTable): readonly string[] =>
  virtualNames(table).map((name) => tableKey({ name, schema: table.identity.catalog ?? "main" }));

/** A rename takes a name only once no other rename holds it. */
export const orderVirtualRenames = (renames: VirtualChanges["renames"]) =>
  inOrder(renames, (rename) => {
    const taken = new Set(virtualKeys(rename.after));
    return renames.filter((other) => virtualKeys(other.before).some((key) => taken.has(key)));
  });

export interface ViewCreation {
  readonly definition: CreateView;
  readonly table: TableIdentity;
}

/**
 * Creations of virtual tables and of the views they name, each after what it names, followed by the
 * other views in their order. `cycle` holds the names of what cannot be ordered.
 */
export const orderCreations = <View extends ViewCreation>(
  creations: readonly VirtualCreation[],
  views: readonly View[],
) => {
  const nodes = new Map<string, View | VirtualCreation>([
    ...views.map((view) => [tableKey(view.table), view] as const),
    ...creations.map((creation) => [tableKey(creation.table), creation] as const),
  ]);
  const models = creations.map((creation) => creation.model);
  const named = (name: string, schema: string) => nodes.get(tableKey({ name, schema }));
  const dependencies = (node: View | VirtualCreation): (View | VirtualCreation)[] => {
    if ("model" in node) {
      const { model, table } = node;
      const source = contentKey(model, models);
      const vocabulary = vocabularySource(model);
      return [
        source === undefined ? undefined : nodes.get(source),
        vocabulary &&
          named(
            foldIdentifier(vocabulary.table),
            foldIdentifier(vocabulary.schema ?? table.schema),
          ),
      ].filter((item) => item !== undefined);
    }
    return viewReferences(node.definition).flatMap(({ name, schema }) => {
      const found = schema
        ? named(name, schema)
        : (named(name, node.table.schema) ?? named(name, "main"));
      return found ? [found] : [];
    });
  };
  const needed = new Set<View | VirtualCreation>();
  const need = (node: View | VirtualCreation) => {
    if (!needed.has(node)) {
      needed.add(node);
      dependencies(node).forEach(need);
    }
  };
  creations.forEach(need);
  const { cycle, sorted } = inOrder([...needed], dependencies);
  return {
    cycle: cycle.map((node) => node.table),
    first: sorted,
    rest: views.filter((view) => !needed.has(view)),
  };
};

/** The sources that an external-content table keeps reading while the plan runs. */
export const keptReaders = (previous: DatabaseSchema, drops: readonly DatabaseVirtualTable[]) => {
  const dropped = new Set(drops.map(keyOf));
  const tables = previous.virtualTables ?? [];
  return tables.flatMap((reader) => {
    const content = dropped.has(keyOf(reader)) ? undefined : externalContent(reader);
    return content ? [{ content, reader, source: contentKey(reader, tables)! }] : [];
  });
};
