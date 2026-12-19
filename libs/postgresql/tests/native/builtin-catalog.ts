// The generated built-in catalog equals PostgreSQL 18.7's `pg_catalog` (ADR 0057 Decision 2.3).
// Registered by `native.test.ts`. With `UNCUTSQL_WRITE_BUILTIN_CATALOG=1` the first test rewrites
// `src/model/builtin-catalog-data.ts` instead of comparing (see DEVELOPMENT.md).
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";

import {
  catalogTables,
  readCatalogRows,
  renderCatalogModule,
} from "../../scripts/builtin-catalog-query.ts";
import * as data from "../../src/model/builtin-catalog-data.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const rowsOf = {
  casts: data.castsRows,
  functions: data.functionsRows,
  internals: data.internalsRows,
  operators: data.operatorsRows,
  settings: data.settingsRows,
  types: data.typesRows,
} as const;

export const builtinCatalogTests = (native: Native, server: NativeServer): void => {
  if (process.env["UNCUTSQL_WRITE_BUILTIN_CATALOG"] === "1") {
    native("writes the built-in catalog module", async () => {
      const text = await server.withDatabase(renderCatalogModule);
      await writeFile(new URL("../../src/model/builtin-catalog-data.ts", import.meta.url), text);
    });
    return;
  }
  for (const table of catalogTables) {
    native(`the built-in catalog ${table} equal those of pg_catalog`, async () => {
      const rows = await server.withDatabase((client) => readCatalogRows(client, table));
      assert.ok(rows.length > 0);
      assert.deepEqual(rowsOf[table], rows);
    });
  }
};
