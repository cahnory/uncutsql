// What the columns of an `XMLTABLE` make of its row (ADR 0057 Decision 9.1, parse_clause.c
// `transformRangeTableFunc`): the names it gives and the name written twice.
import type { XmlTable } from "../codecs/query/types.ts";

export const xmlTableColumnNames = (item: Pick<XmlTable, "columns">): readonly string[] =>
  item.columns.map((column) => column.name);

/** The first column name that is written twice, `undefined` when there is none. */
export const xmlTableDuplicate = (item: Pick<XmlTable, "columns">): string | undefined => {
  const seen = new Set<string>();
  for (const name of xmlTableColumnNames(item)) {
    if (seen.has(name)) {
      return name;
    }
    seen.add(name);
  }
  return undefined;
};
