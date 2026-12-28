import type { CreateIndex, IndexMethod } from "../codecs/create-index.ts";
import type { ExcludeTableConstraint } from "../codecs/create-table/types.ts";
import { methodViolations } from "./indexes.ts";
import type { ColumnTypes } from "./indexes.ts";
import type { ClassScope } from "./operator-classes.ts";

/*
 * `EXCLUDE` constraints (ADR 0056 Decision 3.3): the index of the constraint is checked as an
 * index of its access method; the operators are recorded as written and not checked.
 */

/** The access methods without `amgettuple`, which PostgreSQL refuses for exclusion constraints. */
const withoutExclusion: readonly string[] = ["brin", "gin"];

/** The index an `EXCLUDE` builds, as a `CREATE INDEX` statement without a table or a name. */
export const excludeAsIndex = (item: ExcludeTableConstraint): CreateIndex => ({
  _tag: "CreateIndex",
  ifNotExists: false,
  ...(item.include === undefined ? {} : { include: item.include }),
  ...(item.method === undefined ? {} : { method: item.method }),
  ...(item.parameters === undefined ? {} : { parameters: item.parameters }),
  table: "",
  ...(item.tablespace === undefined ? {} : { tablespace: item.tablespace }),
  terms: item.elements,
  unique: false,
  ...(item.where === undefined ? {} : { where: item.where }),
});

/**
 * What PostgreSQL's `DefineIndex` refuses in `item` for its access method: the options the method
 * lacks, then the lack of exclusion support, with PostgreSQL's message.
 */
export const excludeProblems = (
  item: ExcludeTableConstraint,
  columnTypes: ColumnTypes,
  like?: IndexMethod,
  declared?: ClassScope,
): readonly string[] => {
  const method = item.method ?? "btree";
  return [
    ...methodViolations(excludeAsIndex(item), columnTypes, like, declared),
    ...(withoutExclusion.includes(like ?? method)
      ? [`access method "${method}" does not support exclusion constraints`]
      : []),
  ];
};
