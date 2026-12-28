// The semantic facts of a virtual table (ADR 0077 Decision 12 and decision G of SQV-07).
import type {
  DatabaseVirtualTable,
  SemanticColumn,
  SemanticColumnType,
  SemanticHiddenColumn,
  SemanticKey,
  SemanticValueDomain,
} from "@uncutsql/core";

import { foldIdentifier } from "./schema-identity.ts";
import { resolveColumnType, rowidColumnType } from "./semantic-column-type.ts";
import { computedWrites, resolveWrites, rowidWrites } from "./semantic-columns.ts";
import type { WritePolicies } from "./semantic-columns.ts";
import { exactDomains, rtreeColumnType } from "./virtual-fit.ts";
import { isReadOnlyModule } from "./virtual-modules.ts";
import type { Fts5Definition } from "./virtual-modules/fts5.ts";
import { contentlessUpdateRefusal, virtualReads } from "./virtual-tables.ts";
import type { VirtualColumn } from "./virtual-tables.ts";

const known = <T>(value: T) => ({ status: "known", value }) as const;

const exactColumnType = (domain: SemanticValueDomain): SemanticColumnType => ({
  declared: known(domain),
  enforcement: known("enforced"),
  possibleValues: known([domain]),
});

const reportedType = (dataType: string) => resolveColumnType({ dataType }, {});
const anyType = reportedType("");
const rankType = exactColumnType({
  kind: "real",
  nonFinite: ["Infinity", "-Infinity"],
  precision: { digits: 53, radix: 2 },
});
const opaqueType: SemanticColumnType = {
  declared: known({ kind: "opaque" }),
  enforcement: known("unconstrained"),
  possibleValues: known([{ kind: "opaque" }]),
};

const noDefault = { kind: known("none" as const), usable: false };
const anyWrites = resolveWrites(false, false, noDefault);
const requiredWrites = resolveWrites(true, false, noDefault);
// SQLite generates an id for a NULL, on UPDATE as well.
const idWrites: WritePolicies = {
  insert: rowidWrites.insert,
  update: { allowed: known(true), explicitNull: known("generates-value") },
};

/** Whether some UPDATE that SQLite accepts assigns the column. */
const updatable = (model: DatabaseVirtualTable, column: string): boolean => {
  // A contentless-delete table takes all its indexed columns together, or none.
  const indexed =
    model.module === "fts5"
      ? (model.definition as unknown as Fts5Definition).columns
          .filter((item) => !item.unindexed)
          .map((item) => foldIdentifier(item.name))
      : [];
  return [[column], [column, ...indexed]].some(
    (assigned) => contentlessUpdateRefusal(model, new Set(assigned)) === undefined,
  );
};

export interface VirtualTableFacts {
  readonly columns: readonly SemanticColumn[];
  readonly hiddenColumns: readonly SemanticHiddenColumn[];
  readonly keys: readonly SemanticKey[];
}

/** `undefined` when the columns are not known: an unknown module, or an unresolved source. */
export const resolveVirtualTable = (model: DatabaseVirtualTable): VirtualTableFacts | undefined => {
  const { columns: read, rowid } = virtualReads(model);
  if (read === undefined) {
    return undefined;
  }
  const { identity, module } = model;
  const readOnly = isReadOnlyModule(module);
  const fullText = module === "fts3" || module === "fts4" || module === "fts5";
  const visible = read.filter((column) => !column.hidden);
  // A column that a contentless table does not store has any value too, although it reads NULL: the
  // type serves reads and writes, so it is wider than what a read returns.
  const columns = visible.map((column, index): SemanticColumn => {
    const exact = rtreeColumnType(module, column, index);
    const isId = exact === "integer";
    // SQLite refuses a row without a polygon in `_shape`, on INSERT and on UPDATE.
    const polygon = module === "geopoly" && index === 0;
    const writes = readOnly
      ? computedWrites
      : isId
        ? idWrites
        : exact || polygon
          ? requiredWrites
          : updatable(model, column.key)
            ? anyWrites
            : { insert: anyWrites.insert, update: computedWrites.update };
    return {
      computed: known(null),
      default: known("none"),
      identity: { key: column.key, table: identity },
      identityGeneration: known(isId ? "by-default" : "none"),
      insert: writes.insert,
      name: column.name,
      readNullable: known(exact === undefined && !polygon),
      type: isId
        ? rowidColumnType
        : exact
          ? exactColumnType(exactDomains[exact][0]!)
          : // Only a read-only module reports types that say what it returns.
            readOnly
            ? reportedType(column.type)
            : anyType,
      update: writes.update,
    };
  });

  const hidden = (
    { key, name }: Pick<VirtualColumn, "key" | "name">,
    type: SemanticColumnType,
    nullable = true,
  ): SemanticHiddenColumn => ({
    identity: { key, table: identity },
    name,
    readNullable: known(nullable),
    type,
  });
  // The `id` of an R*Tree is its rowid under a visible name.
  const tree = module === "rtree" || module === "rtree_i32";
  const hiddenRowid = rowid && !tree && !read.some((column) => column.key === "rowid");
  const hiddenColumns = [
    ...(hiddenRowid ? [hidden({ key: "rowid", name: "rowid" }, rowidColumnType, false)] : []),
    ...read
      .filter((column) => column.hidden)
      .map((column) => {
        if (fullText && column.key === identity.name) {
          return hidden(column, opaqueType);
        }
        if (module === "fts5" && column.key === "rank") {
          return hidden(column, rankType);
        }
        return fullText && module !== "fts5" && column.key === "docid"
          ? hidden(column, rowidColumnType, false)
          : hidden(column, reportedType(column.type));
      }),
  ];
  const key = tree ? columns[0]!.identity.key : hiddenRowid ? "rowid" : undefined;
  return {
    columns,
    hiddenColumns,
    keys: key === undefined ? [] : [{ columns: [key], kind: "primary" }],
  };
};
