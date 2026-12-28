// ADR 0074 Decisions 8.1 and 9.1 (PGP-04-5): the database statements and ALTER SYSTEM in the
// cluster state of replay, renames, drops, settings, uses and refusals. `native/databases.ts`
// checks them on PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { languageService, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const refused = (sql: string) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isSuccess(result)
    ? []
    : result.failure.diagnostics.map((item) => [item.code, item.message]);
};

const environment = (sql: string) => model(sql).environment;
const databases = (sql: string) => environment(sql)?.databases;
const definitionOf = (sql: string, name: string) =>
  databases(sql)!.find((item) => item.name === name)!.definition;

const defaults = {
  "postgresql:allowConnections": true,
  "postgresql:connectionLimit": -1,
  "postgresql:isTemplate": false,
};

test("a created database keeps what is written, with the defaults of its attributes", () => {
  const sql = `CREATE ROLE r; CREATE TABLESPACE t LOCATION '/x';
    CREATE DATABASE d OWNER r TEMPLATE template0 ENCODING 'utf-8' STRATEGY File_Copy
      LOCALE 'C' LC_COLLATE 'C' LC_CTYPE 'C' LOCALE_PROVIDER libc COLLATION_VERSION '1'
      TABLESPACE t CONNECTION LIMIT 5 ALLOW_CONNECTIONS off IS_TEMPLATE 1 OID 0x5000;
    CREATE DATABASE e ENCODING 6 OWNER DEFAULT ALLOW_CONNECTIONS DEFAULT TABLESPACE pg_default`;
  assert.deepEqual(databases(sql), [
    {
      definition: {
        "postgresql:allowConnections": false,
        "postgresql:collationVersion": "1",
        "postgresql:connectionLimit": 5,
        "postgresql:encoding": "UTF8",
        "postgresql:isTemplate": true,
        "postgresql:lcCollate": "C",
        "postgresql:lcCtype": "C",
        "postgresql:locale": "C",
        "postgresql:localeProvider": "libc",
        "postgresql:oid": 20480,
        "postgresql:owner": "r",
        "postgresql:strategy": "file_copy",
        "postgresql:tablespace": "t",
      },
      name: "d",
    },
    { definition: { ...defaults, "postgresql:encoding": "UTF8" }, name: "e" },
  ]);
  assert.deepEqual(environment("CREATE DATABASE d")?.changes, [
    { action: "create", kind: "database", name: "d" },
  ]);
});

test("a database takes the tablespace of a template replay knows", () => {
  const sql = `CREATE TABLESPACE t LOCATION '/x'; CREATE DATABASE a TABLESPACE t;
    CREATE DATABASE b TEMPLATE a; ALTER DATABASE template1 SET TABLESPACE t; CREATE DATABASE c`;
  assert.equal(definitionOf(sql, "b")["postgresql:tablespace"], "t");
  assert.equal(definitionOf(sql, "c")["postgresql:tablespace"], "t");
});

test("ALTER changes a created database; DEFAULT sets the default", () => {
  const sql = `CREATE ROLE r; CREATE TABLESPACE t LOCATION '/x';
    CREATE DATABASE d IS_TEMPLATE true CONNECTION LIMIT 3 COLLATION_VERSION '1';
    ALTER DATABASE d IS_TEMPLATE DEFAULT ALLOW_CONNECTIONS false CONNECTION LIMIT DEFAULT;
    ALTER DATABASE d OWNER TO r; ALTER DATABASE d WITH TABLESPACE t;
    ALTER DATABASE d REFRESH COLLATION VERSION; ALTER DATABASE d`;
  assert.deepEqual(definitionOf(sql, "d"), {
    ...defaults,
    "postgresql:allowConnections": false,
    "postgresql:owner": "r",
    "postgresql:tablespace": "t",
  });
  assert.equal(
    definitionOf(`${sql}; ALTER DATABASE d OWNER TO CURRENT_USER`, "d")["postgresql:owner"],
    undefined,
  );
});

test("a database replay did not create keeps nothing but its new name", () => {
  const sql = `DECLARE EXTERNAL DATABASE e; ALTER DATABASE e CONNECTION LIMIT 2;
    ALTER DATABASE postgres SET work_mem = '1MB'; ALTER DATABASE e RENAME TO f`;
  assert.deepEqual(databases(sql), [{ definition: {}, name: "f" }]);
  assert.deepEqual(refused(`${sql}; ALTER DATABASE e RESET ALL`), [
    ["UndeclaredDatabase", 'ALTER DATABASE e: database "e" does not exist'],
  ]);
  assert.deepEqual(refused(`${sql}; CREATE DATABASE e; ALTER DATABASE e RESET ALL`), []);
  assert.deepEqual(refused("DROP DATABASE postgres; CREATE DATABASE postgres"), []);
});

test("a declared external and the databases of the cluster are duplicates", () => {
  for (const [name, sql] of [
    ["e", "DECLARE EXTERNAL DATABASE e; CREATE DATABASE e"],
    ["postgres", "CREATE DATABASE postgres"],
    ["d", "CREATE DATABASE d; CREATE DATABASE d"],
  ]) {
    assert.deepEqual(refused(sql!), [
      ["DuplicateDatabase", `CREATE DATABASE ${name}: database "${name}" already exists`],
    ]);
  }
  assert.deepEqual(refused("CREATE DATABASE d TEMPLATE n"), [
    ["UndeclaredDatabase", 'CREATE DATABASE d: template database "n" does not exist'],
  ]);
});

test("the text of a statement and the cluster state decide the refusals, in order", () => {
  for (const [sql, message] of [
    [
      "CREATE DATABASE d ENCODING foo OID 1",
      "OIDs less than 16384 are reserved for system objects",
    ],
    ["CREATE DATABASE d OID DEFAULT", "oid requires a numeric value"],
    ["CREATE DATABASE d IS_TEMPLATE x IS_TEMPLATE x", "conflicting or redundant options"],
    ["CREATE DATABASE d ENCODING big5", "big5 is not a valid encoding name"],
    ["CREATE DATABASE d ENCODING 35", "35 is not a valid encoding code"],
    ["CREATE DATABASE d LOCALE_PROVIDER x IS_TEMPLATE x", "unrecognized locale provider: x"],
    ["CREATE DATABASE d CONNECTION LIMIT -2", "invalid connection limit: -2"],
    ["CREATE DATABASE d STRATEGY x", 'invalid create database strategy "x"'],
    [
      "CREATE DATABASE d LOCALE_PROVIDER libc ICU_LOCALE 'en'",
      "ICU locale cannot be specified unless locale provider is ICU",
    ],
    ["CREATE DATABASE d TABLESPACE pg_global", "pg_global cannot be used as default tablespace"],
    [
      "CREATE DATABASE a OID 20000; CREATE DATABASE d OID 20000",
      'database OID 20000 is already in use by database "a"',
    ],
  ]) {
    assert.deepEqual(refused(sql!), [["IncompatibleChange", `CREATE DATABASE d: ${message}`]], sql);
  }
  // The provider of the template is not known.
  assert.deepEqual(refused("CREATE DATABASE d ICU_LOCALE 'en'"), []);
  assert.deepEqual(refused("CREATE DATABASE d OWNER public"), [
    ["UndeclaredRole", 'CREATE DATABASE d: role "public" does not exist'],
  ]);
});

test("DROP DATABASE refuses a template until its flag is off", () => {
  const template = (name: string) => [
    ["IncompatibleChange", `DROP DATABASE ${name}: cannot drop a template database`],
  ];
  assert.deepEqual(refused("DROP DATABASE template1"), template("template1"));
  assert.deepEqual(refused("ALTER DATABASE template1 RENAME TO t; DROP DATABASE t"), template("t"));
  assert.deepEqual(refused("CREATE DATABASE d IS_TEMPLATE true; DROP DATABASE d"), template("d"));
  assert.deepEqual(
    refused("ALTER DATABASE template1 IS_TEMPLATE false; DROP DATABASE template1"),
    [],
  );
  assert.deepEqual(refused("DECLARE EXTERNAL DATABASE e; DROP DATABASE e WITH (FORCE)"), []);
  assert.deepEqual(environment("DROP DATABASE IF EXISTS n")?.changes, [
    { action: "drop", kind: "database", name: "n" },
  ]);
});

test("the settings of a database and of ALL IN DATABASE are the same", () => {
  const sql = `CREATE ROLE r; CREATE DATABASE d;
    ALTER DATABASE d SET work_mem = '1MB'; ALTER ROLE ALL IN DATABASE d SET statement_timeout = 5;
    ALTER ROLE r IN DATABASE d SET work_mem = '2MB'`;
  assert.deepEqual(definitionOf(sql, "d")["postgresql:settings"], [
    { name: "statement_timeout", value: "5" },
    { name: "work_mem", value: "1MB" },
  ]);
  assert.equal(
    definitionOf(`${sql}; ALTER ROLE ALL IN DATABASE d RESET ALL`, "d")["postgresql:settings"],
    undefined,
  );
  const roleSettings = (text: string) =>
    environment(text)!.roles![0]!.definition["postgresql:settings"];
  assert.deepEqual(roleSettings(`${sql}; ALTER DATABASE d RENAME TO e`), [
    { database: "e", name: "work_mem", value: "2MB" },
  ]);
  assert.equal(roleSettings(`${sql}; DROP DATABASE d`), undefined);
});

test("owners and tablespaces of databases follow renames and block drops", () => {
  const sql = `CREATE ROLE r; CREATE TABLESPACE t LOCATION '/x';
    CREATE DATABASE d OWNER r TABLESPACE t`;
  assert.deepEqual(refused(`${sql}; DROP ROLE r`), [
    [
      "DependentObject",
      'DROP ROLE r: role "r" cannot be dropped because some objects depend on it (owner of database d)',
    ],
  ]);
  assert.deepEqual(refused(`${sql}; DROP TABLESPACE t`), [
    ["IncompatibleChange", 'DROP TABLESPACE t: tablespace "t" is not empty'],
  ]);
  const renamed = definitionOf(
    `${sql}; ALTER ROLE r RENAME TO s; ALTER TABLESPACE t RENAME TO u`,
    "d",
  );
  assert.equal(renamed["postgresql:owner"], "s");
  assert.equal(renamed["postgresql:tablespace"], "u");
  assert.deepEqual(refused(`${sql}; DROP DATABASE d; DROP TABLESPACE t; DROP ROLE r`), []);
});

test("a renamed pg_default is the default tablespace of a database", () => {
  const sql = "ALTER TABLESPACE pg_default RENAME TO x; CREATE DATABASE d";
  assert.equal(
    definitionOf(`${sql}; ALTER DATABASE d SET TABLESPACE x`, "d")["postgresql:tablespace"],
    undefined,
  );
  assert.deepEqual(refused(`${sql}; ALTER DATABASE d SET TABLESPACE pg_default`), [
    ["UndeclaredTablespace", 'ALTER DATABASE d: tablespace "pg_default" does not exist'],
  ]);
});

test("external objects a database statement resolves are uses", () => {
  const found = model(`DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL DATABASE e;
    DECLARE EXTERNAL TABLESPACE t; CREATE DATABASE d OWNER r TEMPLATE e TABLESPACE t`);
  assert.deepEqual(found.externals?.roles, [{ name: "r" }]);
  assert.deepEqual(found.externals?.databases, [{ name: "e" }]);
  assert.deepEqual(found.externals?.tablespaces, [{ name: "t" }]);
});

test("ALTER SYSTEM keeps the values as written, by stored name", () => {
  const sql = `ALTER SYSTEM SET Work_Mem = '1MB'; ALTER SYSTEM SET work_mem = '2MB';
    ALTER SYSTEM SET search_path = a, 'B c'; ALTER SYSTEM SET My.Setting = 'x';
    ALTER SYSTEM SET statement_timeout = 5; ALTER SYSTEM SET statement_timeout TO DEFAULT`;
  assert.deepEqual(environment(sql)?.parameters, [
    { definition: { "postgresql:value": "x" }, name: "my.setting" },
    { definition: { "postgresql:value": 'a, "B c"' }, name: "search_path" },
    { definition: { "postgresql:value": "2MB" }, name: "work_mem" },
  ]);
  assert.equal(environment(`${sql}; ALTER SYSTEM RESET ALL`)?.parameters, undefined);
  assert.deepEqual(environment("ALTER SYSTEM RESET ALL; ALTER SYSTEM RESET work_mem")?.changes, [
    { action: "alter", kind: "parameter", name: "ALL" },
    { action: "alter", kind: "parameter", name: "work_mem" },
  ]);
});

test("ALTER SYSTEM refusals", () => {
  for (const [statement, code, message] of [
    ["SET nosuch = 1, 2", "IncompatibleChange", "SET nosuch takes only one argument"],
    ["RESET nosuch", "UndeclaredParameter", 'unrecognized configuration parameter "nosuch"'],
    ["SET block_size TO DEFAULT", "IncompatibleChange", 'parameter "block_size" cannot be changed'],
    ["RESET data_directory", "IncompatibleChange", 'parameter "data_directory" cannot be changed'],
    ["SET role = 'a'", "IncompatibleChange", 'parameter "role" cannot be changed'],
  ]) {
    assert.deepEqual(refused(`ALTER SYSTEM ${statement}`), [[code, `ALTER SYSTEM: ${message}`]]);
  }
});

test("the language service hides databases another document may declare", () => {
  const codes = (sql: string) =>
    languageService.analyze(sql).diagnostics.map((item) => item.message);
  assert.deepEqual(codes("CREATE DATABASE d TEMPLATE other;"), []);
  assert.deepEqual(codes("ALTER DATABASE other SET work_mem = 1;"), []);
  assert.notDeepEqual(codes("CREATE DATABASE d; DROP DATABASE d; ALTER DATABASE d RESET ALL;"), []);
});

test("COMMENT and SECURITY LABEL ON DATABASE and TABLESPACE are kept by a created object (Decision 8.4)", () => {
  for (const [kind, create, list] of [
    ["DATABASE", "CREATE DATABASE a", "databases"],
    ["TABLESPACE", "CREATE TABLESPACE a LOCATION '/x'", "tablespaces"],
  ] as const) {
    const definition = (sql: string, name = "a") =>
      environment(sql)![list]!.find((item) => item.name === name)!.definition;
    const sql = `${create}; COMMENT ON ${kind} a IS 'one'; SECURITY LABEL FOR p ON ${kind} a IS 'x';
      SECURITY LABEL ON ${kind} a IS 'y'`;
    assert.equal(definition(sql)["postgresql:comment"], "one");
    assert.deepEqual(definition(sql)["postgresql:securityLabels"], [
      { label: "y" },
      { label: "x", provider: "p" },
    ]);
    assert.equal(model(sql).securityLabels, undefined);
    const renamed = `${sql}; ALTER ${kind} a RENAME TO b`;
    assert.equal(definition(renamed, "b")["postgresql:comment"], "one");
    for (const removal of ["NULL", "''"]) {
      const removed = `${sql}; COMMENT ON ${kind} a IS ${removal};
        SECURITY LABEL FOR p ON ${kind} a IS NULL; SECURITY LABEL ON ${kind} a IS NULL`;
      assert.equal(definition(removed)["postgresql:comment"], undefined);
      assert.equal(definition(removed)["postgresql:securityLabels"], undefined);
    }
  }
});

test("a comment or label on a target replay did not create records the change only", () => {
  const sql = `DECLARE EXTERNAL DATABASE d; DECLARE EXTERNAL TABLESPACE t;
    COMMENT ON DATABASE d IS 'x'; SECURITY LABEL ON DATABASE postgres IS 'x';
    COMMENT ON TABLESPACE t IS 'x'; SECURITY LABEL ON TABLESPACE pg_default IS 'x'`;
  assert.equal(databases(sql), undefined);
  assert.equal(environment(sql)!.tablespaces, undefined);
  assert.deepEqual(
    environment(sql)!.changes!.map((item) => `${item.action} ${item.kind} ${item.name}`),
    [
      "alter database d",
      "alter database postgres",
      "alter tablespace t",
      "alter tablespace pg_default",
    ],
  );
});

test("COMMENT and SECURITY LABEL refuse a missing database or tablespace", () => {
  assert.deepEqual(
    refused(`COMMENT ON DATABASE a IS 'x'; SECURITY LABEL ON TABLESPACE s IS 'x';
      CREATE DATABASE a; CREATE DATABASE b; DROP DATABASE b; COMMENT ON DATABASE b IS 'x'`),
    [
      [
        "UndeclaredDatabase",
        'COMMENT ON DATABASE a: database "a" does not exist; a is declared later',
      ],
      ["UndeclaredTablespace", 'SECURITY LABEL ON TABLESPACE s: tablespace "s" does not exist'],
      ["UndeclaredDatabase", 'COMMENT ON DATABASE b: database "b" does not exist'],
    ],
  );
});
