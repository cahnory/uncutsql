import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Kysely, SqliteDialect } from "kysely";

import type { AccountsId, DB } from "./generated/database.js";
import { Accounts } from "./generated/schemas.ts";

// Untrusted input is parsed by the Zod insert schema before it reaches Kysely.
const untrusted = '{"email":"reader@example.org"}';
const input = Accounts.insert.parse(JSON.parse(untrusted));

// The insert schema refuses unknown keys and explicit undefined: omission is exact.
const misspelled = Accounts.insert.safeParse({ displya_name: "x", email: input.email });
assert.equal(misspelled.success, false);
assert.equal(misspelled.error?.issues[0]?.code, "unrecognized_keys");
assert.equal(Accounts.insert.safeParse({ email: input.email, id: undefined }).success, false);

// Compile using Kysely, execute the resulting SQL against the native SQLite oracle.
using connection = new DatabaseSync(":memory:");
connection.exec(readFileSync(new URL("./schema/accounts.uncut.sql", import.meta.url), "utf8"));
const db = new Kysely<DB>({
  dialect: new SqliteDialect({
    database: async () => {
      throw Error("compile only");
    },
  }),
});
const insert = db.insertInto("accounts").values(input).returningAll().compile();
assert.deepEqual(insert.parameters, [input.email]);
const row = connection.prepare(insert.sql).get(...(insert.parameters as string[]))!;

// A row read back is parsed by the select schema, and its key has the Kysely identity.
const account = Accounts.select.parse(row);
const id: AccountsId = account.id;
assert.equal(account.email, input.email);
assert.equal(account.display_name, input.email.toLowerCase());
assert.equal(typeof id, "number");
