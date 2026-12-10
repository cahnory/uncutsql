import type { Catalog } from "../../src/catalog.ts";
import { expressions, functions, operators, windowDefinitions } from "./expressions.ts";
import { lexical, literals, parameters } from "./lexical.ts";
import { pragmas, pragmaStatement } from "./pragmas.ts";
import { compound, ctes, from, joins, selectCore } from "./queries.ts";
import {
  alterTable,
  databaseStatements,
  insertStatements,
  queryStatements,
  schemaStatements,
  transactions,
  updateDelete,
} from "./statements.ts";
import {
  columnConstraints,
  conflictClauses,
  createTable,
  foreignKeyClauses,
  tableConstraints,
  tableOptions,
  typeNames,
} from "./tables.ts";
import { virtualTables } from "./virtual.ts";

export const sqliteCatalog: Catalog = {
  dialect: "sqlite",
  engine: "SQLite",
  sections: [
    lexical,
    literals,
    parameters,
    operators,
    expressions,
    functions,
    windowDefinitions,
    selectCore,
    from,
    joins,
    compound,
    ctes,
    queryStatements,
    insertStatements,
    updateDelete,
    createTable,
    typeNames,
    columnConstraints,
    conflictClauses,
    tableConstraints,
    foreignKeyClauses,
    tableOptions,
    alterTable,
    schemaStatements,
    virtualTables,
    transactions,
    databaseStatements,
    pragmaStatement,
    pragmas,
  ],
};
