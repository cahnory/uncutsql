import type { Catalog } from "../../src/catalog.ts";
import { accountSections } from "./accounts.ts";
import { administrationSections } from "./administration.ts";
import { expressionSections } from "./expressions.ts";
import { objectSections } from "./objects.ts";
import { querySections } from "./queries.ts";
import { serverObjectSections } from "./server-objects.ts";
import { sessionSections } from "./session.ts";
import { tableSections } from "./tables.ts";
import { typeSections } from "./types.ts";

export const mysqlCatalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    ...tableSections,
    ...objectSections,
    ...serverObjectSections,
    ...accountSections,
    ...querySections,
    ...sessionSections,
    ...administrationSections,
    ...expressionSections,
    ...typeSections,
  ],
};
