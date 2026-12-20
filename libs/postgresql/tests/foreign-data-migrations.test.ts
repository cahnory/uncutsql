// `generate` for foreign data wrappers, servers and user mappings (ADR 0073 Decision 2.5, PGC-06-4):
// a wrapper after the functions it names, a server after its wrapper, a mapping after its server,
// dropped in reverse; changed in place where PostgreSQL 18 allows, otherwise dropped and created
// with the mappings of the server. The native runs are the `foreign-data-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { modelOf, script, upMigration } from "./workflow.ts";

const generated = (before: string, after: string): string[] => {
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  return Effect.runSync(script(up, modelOf(before), modelOf(after)))
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line));
};

const foreign = (lines: readonly string[]) =>
  lines.filter((line) => /FOREIGN DATA WRAPPER|SERVER|USER MAPPING/.test(line));

const handler = `CREATE FUNCTION h() RETURNS fdw_handler LANGUAGE c AS '$libdir/file_fdw', 'file_fdw_handler';`;
const validator = (result: string) =>
  `CREATE FUNCTION v(text[], oid) RETURNS ${result} LANGUAGE c AS '$libdir/file_fdw', 'file_fdw_validator';`;
const everything = `${handler} ${validator("void")}
  CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v;
  CREATE SERVER s FOREIGN DATA WRAPPER w;
  CREATE USER MAPPING FOR PUBLIC SERVER s;`;

test("a wrapper follows its functions, a server its wrapper, a mapping its server", () => {
  const lines = generated("", everything);
  assert.deepEqual(foreign(lines), [
    "CREATE FOREIGN DATA WRAPPER w HANDLER public.h VALIDATOR public.v;",
    "CREATE SERVER s FOREIGN DATA WRAPPER w;",
    "CREATE USER MAPPING FOR PUBLIC SERVER s;",
  ]);
  const wrapper = lines.findIndex((line) => line.startsWith("CREATE FOREIGN DATA WRAPPER"));
  for (const name of ["h", "v"]) {
    assert.ok(
      lines.findIndex((line) => line.startsWith(`CREATE FUNCTION public.${name}(`)) < wrapper,
    );
  }
});

test("they are dropped in reverse, before the functions the wrapper names", () => {
  const lines = generated(everything, "");
  assert.deepEqual(foreign(lines), [
    "DROP USER MAPPING FOR PUBLIC SERVER s;",
    "DROP SERVER s;",
    "DROP FOREIGN DATA WRAPPER w;",
  ]);
  const wrapper = lines.findIndex((line) => line === "DROP FOREIGN DATA WRAPPER w;");
  assert.ok(lines.findIndex((line) => line.startsWith("DROP FUNCTION")) > wrapper);
  assert.ok(lines.every((line) => !/IF EXISTS|CASCADE/.test(line)));
});

test("options are added, set and dropped in place; handler and validator are set or removed", () => {
  const before = `${handler} ${validator("void")}
    CREATE FOREIGN DATA WRAPPER w HANDLER h OPTIONS (a '1', b '2');
    CREATE SERVER s VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (x '1');
    CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '1', p '2');`;
  const after = `${handler} ${validator("void")}
    CREATE FOREIGN DATA WRAPPER w NO HANDLER VALIDATOR v OPTIONS (a '1', b '3', c '4');
    CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (x '1', y '2');
    CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '9');`;
  assert.deepEqual(foreign(generated(before, after)), [
    "ALTER FOREIGN DATA WRAPPER w NO HANDLER VALIDATOR public.v OPTIONS (SET b '3', ADD c '4');",
    "ALTER SERVER s VERSION NULL OPTIONS (ADD y '2');",
    "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (DROP p, SET u '9');",
  ]);
});

test("an owner that is removed is CURRENT_USER", () => {
  const owned = `CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;
    ALTER FOREIGN DATA WRAPPER w OWNER TO pg_read_all_data; ALTER SERVER s OWNER TO pg_read_all_data;`;
  assert.deepEqual(
    foreign(
      generated(owned, "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;"),
    ),
    [
      "ALTER FOREIGN DATA WRAPPER w OWNER TO CURRENT_USER;",
      "ALTER SERVER s OWNER TO CURRENT_USER;",
    ],
  );
  assert.deepEqual(foreign(generated("", owned)), [
    "CREATE FOREIGN DATA WRAPPER w;",
    "ALTER FOREIGN DATA WRAPPER w OWNER TO pg_read_all_data;",
    "CREATE SERVER s FOREIGN DATA WRAPPER w;",
    "ALTER SERVER s OWNER TO pg_read_all_data;",
  ]);
});

test("a server whose type or wrapper changes is recreated with its mappings", () => {
  const server = (type: string, wrapper: string) =>
    `CREATE FOREIGN DATA WRAPPER w; CREATE FOREIGN DATA WRAPPER w2;
     CREATE SERVER s ${type} FOREIGN DATA WRAPPER ${wrapper};
     CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '1');`;
  const recreated = [
    "DROP USER MAPPING FOR PUBLIC SERVER s;",
    "DROP SERVER s;",
    "CREATE SERVER s TYPE 'b' FOREIGN DATA WRAPPER w;",
    "CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '1');",
  ];
  assert.deepEqual(foreign(generated(server("TYPE 'a'", "w"), server("TYPE 'b'", "w"))), recreated);
  assert.deepEqual(foreign(generated(server("", "w2"), server("TYPE 'b'", "w"))), recreated);
});

test("a mapping of another role is another mapping", () => {
  const mapping = (role: string) =>
    `CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;
     CREATE USER MAPPING FOR ${role} SERVER s;`;
  assert.deepEqual(foreign(generated(mapping("PUBLIC"), mapping("CURRENT_USER"))), [
    "DROP USER MAPPING FOR PUBLIC SERVER s;",
    "CREATE USER MAPPING FOR CURRENT_USER SERVER s;",
  ]);
});

test("a model without foreign data writes none", () => {
  assert.deepEqual(
    foreign(generated("CREATE TABLE t (a integer);", "CREATE TABLE t (a integer, b text);")),
    [],
  );
});

test("a kept wrapper whose validator is recreated is UnsupportedFunction", () => {
  const wrapper = (result: string) =>
    `${handler} ${validator(result)} CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v;`;
  const before = modelOf(wrapper("void"));
  const after = modelOf(wrapper("integer"));
  const up = upMigration(before, after);
  assert.ok(typeof up !== "string");
  const exit = Effect.runSyncExit(script(up, before, after));
  assert.equal(exit._tag, "Failure");
  assert.match(
    JSON.stringify(exit),
    /UnsupportedFunction.*Foreign data wrapper w names function.*recreates/s,
  );
});
