// The generated built-in catalog equals PostgreSQL 18.7's `pg_catalog` (ADR 0057 Decision 2.3).
// Registered by `native.test.ts`. With `UNCUTSQL_WRITE_BUILTIN_CATALOG=1` the first test rewrites
// `src/model/builtin-catalog-data.ts` instead of comparing (see DEVELOPMENT.md).
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";

import type pg from "pg";

import {
  catalogTables,
  readCatalogRows,
  renderCatalogModule,
} from "../../scripts/builtin-catalog-query.ts";
import {
  accessPrivileges,
  defaultAccess,
  objectDefaultAccess,
  publicSchemaInitialList,
} from "../../src/model/access-lists.ts";
import type { AccessItem, AccessKind } from "../../src/model/access-lists.ts";
import * as data from "../../src/model/builtin-catalog-data.ts";
import {
  builtinInitialAccess,
  encodingName,
  encodingNameTable,
} from "../../src/model/builtin-catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

/** The items of the `aclitem[]` that the SQL expression `acl` gives. */
export const aclItems = async (
  client: pg.Client,
  acl: string,
  values: readonly unknown[] = [],
): Promise<readonly AccessItem[]> =>
  (
    await client.query<AccessItem>(
      `SELECT CASE a.grantee WHEN 0 THEN 'public' ELSE pg_get_userbyid(a.grantee)::text END AS grantee,
        pg_get_userbyid(a.grantor)::text AS grantor, a.privilege_type AS privilege,
        a.is_grantable AS grantable
      FROM aclexplode(${acl}) a`,
      [...values],
    )
  ).rows;

/** Items as `grantee=PRIVILEGE[*]/grantor`, sorted, to compare lists as sets. */
export const shownItems = (items: readonly AccessItem[]): readonly string[] =>
  items
    .map(
      ({ grantable, grantee, grantor, privilege }) =>
        `${grantee}=${privilege}${grantable ? "*" : ""}/${grantor}`,
    )
    .toSorted();

/** The kinds of `access-lists.ts` with their `acldefault` letter. */
const defaultCodes: Readonly<Record<AccessKind, string>> = {
  COLUMN: "c",
  DATABASE: "d",
  "FOREIGN DATA WRAPPER": "F",
  "FOREIGN SERVER": "S",
  FUNCTION: "f",
  LANGUAGE: "l",
  "LARGE OBJECT": "L",
  PARAMETER: "p",
  SCHEMA: "n",
  SEQUENCE: "s",
  TABLE: "r",
  TABLESPACE: "t",
  TYPE: "T",
};

const rowsOf = {
  accessMethods: data.accessMethodsRows,
  casts: data.castsRows,
  conversions: data.conversionsRows,
  encodings: data.encodingsRows,
  functions: data.functionsRows,
  initialPrivileges: data.initialPrivilegesRows,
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
  native("acldefault gives the default list of every kind of access list", () =>
    server.withDatabase(async (client) => {
      // 10 is the bootstrap superuser.
      const { rows } = await client.query<{ owner: string }>(
        "SELECT pg_get_userbyid(10)::text AS owner",
      );
      const owner = rows[0]!.owner;
      for (const [kind, code] of Object.entries(defaultCodes) as [AccessKind, string][]) {
        const served = await aclItems(client, `acldefault($1::"char", 10)`, [code]);
        const expected = defaultAccess(kind, owner);
        if (expected === undefined) {
          // Parameters: only the privilege words are known.
          assert.deepEqual(
            served.map((item) => item.privilege),
            accessPrivileges(kind, "ALL"),
            kind,
          );
        } else {
          assert.deepEqual(shownItems(expected), shownItems(served), kind);
        }
      }
    }),
  );
  native("the initial lists of pg_catalog routines are those of a fresh server", () =>
    server.withDatabase(async (client) => {
      const { rows } = await client.query<{
        acl: string | null;
        args: string[];
        name: string;
        owner: string;
      }>(
        `SELECT proname::text AS name, proacl::text AS acl, pg_get_userbyid(proowner)::text AS owner,
          ARRAY(SELECT typname::text FROM unnest(proargtypes) WITH ORDINALITY u(o, ord)
            JOIN pg_type t ON t.oid = u.o ORDER BY ord) AS args
        FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace`,
      );
      for (const { acl, args, name, owner } of rows) {
        const initial = builtinInitialAccess("FUNCTION", name, args);
        if (acl === null) {
          assert.equal(initial, undefined, name);
        } else {
          assert.deepEqual(
            shownItems(objectDefaultAccess("FUNCTION", owner, initial)!),
            shownItems(await aclItems(client, "$1::aclitem[]", [acl])),
            `${name}(${args.join(", ")})`,
          );
        }
      }
      assert.deepEqual(
        shownItems(objectDefaultAccess("SCHEMA", "pg_database_owner", publicSchemaInitialList)!),
        shownItems(
          await aclItems(client, "(SELECT nspacl FROM pg_namespace WHERE nspname = 'public')"),
        ),
      );
    }),
  );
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
