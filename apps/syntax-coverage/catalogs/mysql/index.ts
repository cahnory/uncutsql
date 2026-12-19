import type { Catalog } from "../../src/catalog.ts";
import { expressionSections } from "./expressions.ts";
import { tableSections } from "./tables.ts";
import { typeSections } from "./types.ts";

export const mysqlCatalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  // MSC-04 and MSC-05 insert their modules between tables and expressions in the final order.
  sections: [...tableSections, ...expressionSections, ...typeSections],
};
