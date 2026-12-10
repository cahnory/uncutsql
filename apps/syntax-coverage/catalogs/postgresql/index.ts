import type { Catalog } from "../../src/catalog.ts";
import { expressionSections } from "./expressions.ts";
import { objectSections } from "./objects.ts";
import { relationSections } from "./relations.ts";
import { statementSections } from "./statements.ts";

export const postgresqlCatalog: Catalog = {
  dialect: "postgresql",
  engine: "PostgreSQL 18",
  sections: [...relationSections, ...objectSections, ...statementSections, ...expressionSections],
};
