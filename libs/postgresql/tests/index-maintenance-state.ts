// The clustering indexes and index tablespaces of a replayed schema, as the catalog queries of
// `native/maintenance.ts` list them.
import type { DatabaseIndex, DatabaseSchema } from "@uncutsql/core";

import { namedConstraints } from "../src/migration/names.ts";

export const indexState = ({ tables, views = [] }: DatabaseSchema) => {
  const relations = [...tables, ...views];
  const clustered = relations.flatMap((relation) => {
    const name = relation.options?.["postgresql:clusterOn"];
    return typeof name === "string" ? [`${relation.identity.name}.${name}`] : [];
  });
  const moved = [
    ...[
      ...tables.flatMap((table) => table.indexes ?? []),
      // A materialized view holds its indexes in an option.
      ...views.flatMap(
        (view) => (view.options?.["postgresql:indexes"] ?? []) as unknown as DatabaseIndex[],
      ),
    ].flatMap(({ name, options }) => {
      const space = options?.["postgresql:tablespace"];
      return typeof space === "string" ? [`${name}:${space}`] : [];
    }),
    ...tables.flatMap((table) =>
      namedConstraints(table).flatMap(({ constraint, name }) => {
        const space = constraint?.properties["tablespace"];
        return typeof space === "string" ? [`${name}:${space}`] : [];
      }),
    ),
  ];
  return { clustered: clustered.toSorted(), moved: moved.toSorted() };
};
