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
import { encodingName, encodingNameTable } from "../../src/model/builtin-catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const rowsOf = {
  accessMethods: data.accessMethodsRows,
  casts: data.castsRows,
  conversions: data.conversionsRows,
  encodings: data.encodingsRows,
  functions: data.functionsRows,
  internals: data.internalsRows,
  languages: data.languagesRows,
  operatorFamilies: data.operatorFamiliesRows,
  operators: data.operatorsRows,
  roles: data.rolesRows,
  settings: data.settingsRows,
  textSearchConfigurations: data.textSearchConfigurationsRows,
  textSearchDictionaries: data.textSearchDictionariesRows,
  textSearchMappings: data.textSearchMappingsRows,
  textSearchParsers: data.textSearchParsersRows,
  textSearchTemplates: data.textSearchTemplatesRows,
  textSearchTokenTypes: data.textSearchTokenTypesRows,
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
  native("every encoding name of the alias table is read as pg_char_to_encoding reads it", () =>
    server.withDatabase(async (client) => {
      for (const [alias, canonical] of encodingNameTable) {
        const { rows } = await client.query<{ name: string; same: boolean }>(
          `SELECT pg_encoding_to_char(pg_char_to_encoding($1)) AS name,
             pg_char_to_encoding($1) = pg_char_to_encoding($2) AS same`,
          [alias, canonical],
        );
        assert.deepEqual(rows, [{ name: canonical, same: true }], alias);
      }
    }),
  );
  native("encodingName reads the written names as pg_char_to_encoding does", () =>
    server.withDatabase(async (client) => {
      const written = [
        "UTF-8",
        "utf_8",
        "Unicode",
        "LATIN-1",
        "Win 1251",
        "sql_ascii",
        "eucJP",
        "nope",
      ];
      for (const name of written) {
        const { rows } = await client.query<{ name: string | null }>(
          `SELECT pg_encoding_to_char(pg_char_to_encoding($1)) AS name`,
          [name],
        );
        assert.equal(encodingName(name), rows[0]?.name || undefined, name);
      }
    }),
  );
};
