// `extract` loses nothing of the schema of any MySQL coverage setup (ADR 0065 Decision 11), against
// the pinned server. `UNCUTSQL_MYSQL=off` skips these checks with the server's reason.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertRoundTrip } from "@uncutsql/mysql-driver/round-trip-testing";
import { nativeServer } from "@uncutsql/mysql/native-testing";

import { mysqlCatalog } from "../catalogs/mysql/index.ts";
import type { Item } from "../src/catalog.ts";

const server = nativeServer();

/** A setup that creates a database or an object of one. */
const buildsSchema =
  /^\s*CREATE\s+(OR\s+REPLACE\s+)?(TABLE|VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT|DATABASE)\b/im;

const account = "creates an account, a server-wide object";

/** The setups that are not run, each by the first form that has it. */
const skipped: Readonly<Record<string, string>> = {
  "Events / ALTER EVENT ... [DEFINER = user] ...": account,
  "Events / CREATE EVENT ... [DEFINER = user] ...": account,
  "GRANT / GRANT priv_type [, priv_type] ... ON [FUNCTION | PROCEDURE] db_name.routine_name TO user_or_role [, user_or_role] ... (routine level)":
    account,
  "GRANT / GRANT priv_type [, priv_type] ... ON [TABLE] db_name.tbl_name | tbl_name TO user_or_role [, user_or_role] ... (table level)":
    account,
  "Key cache / CACHE INDEX tbl_name [{INDEX | KEY} (index_name, ...)] [, ...] IN key_cache_name":
    "creates a key cache, a server-wide object",
  "Loadable functions, plugins and components / CREATE FUNCTION IF NOT EXISTS function_name RETURNS … SONAME 'library'":
    "installs a loadable function, a server-wide object",
  "REVOKE / REVOKE priv_type [, priv_type] ... ON [FUNCTION | PROCEDURE] db_name.routine_name FROM user_or_role [, user_or_role] ... (routine level)":
    account,
  "REVOKE / REVOKE priv_type [(column_list)] [, priv_type [(column_list)]] ... ON [TABLE] db_name.tbl_name | tbl_name FROM user_or_role [, user_or_role] ... (table and column level)":
    account,
  "Triggers / CREATE TRIGGER ... DEFINER = user ...": account,
  "Views / ALTER VIEW ... [ALGORITHM = {UNDEFINED | MERGE | TEMPTABLE}] [DEFINER = user] [SQL SECURITY {DEFINER | INVOKER}] ... [WITH [CASCADED | LOCAL] CHECK OPTION]":
    account,
};

const setups = new Map<string, { readonly form: string; readonly item: Item }>();
for (const section of mysqlCatalog.sections) {
  for (const item of section.items) {
    const sql = item.setup ?? item.setupStatements?.join(";\n");
    if (sql !== undefined && buildsSchema.test(sql) && !setups.has(sql)) {
      setups.set(sql, { form: `${section.title} / ${item.form}`, item });
    }
  }
}

test("each skipped setup is one of the catalog's", () => {
  const forms = new Set([...setups.values()].map(({ form }) => form));
  assert.deepEqual(
    Object.keys(skipped).filter((form) => !forms.has(form)),
    [],
  );
});

test(
  "extract loses nothing of the schema of any coverage setup",
  { skip: server.skip },
  async (t) => {
    const cluster = await server.cluster();
    for (const [sql, { form, item }] of setups) {
      if (form in skipped) {
        continue;
      }
      await t.test(form, () =>
        assertRoundTrip({
          cluster,
          database: "cov_db",
          setup: async (client) => {
            for (const statement of item.setupStatements ?? [sql]) {
              await client.query(statement);
            }
          },
        }),
      );
    }
  },
);
