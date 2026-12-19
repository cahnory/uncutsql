import type { Catalog } from "../../src/catalog.ts";
import { expressionSections } from "./expressions.ts";
import { objectSections } from "./objects.ts";
import { querySections } from "./queries.ts";
import { tableSections } from "./tables.ts";
import { typeSections } from "./types.ts";

export const mysqlCatalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  // MSC-05 inserts server objects and accounts between objects and queries, and session and
  // administration between queries and expressions in the final order.
  sections: [
    ...tableSections,
    ...objectSections,
    ...querySections,
    ...expressionSections,
    ...typeSections,
  ],
};
