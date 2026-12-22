// ADR 0073 Decisions 8.1, 8.2, 8.4 and 14.4: `CREATE | ALTER | DROP FOREIGN DATA WRAPPER | SERVER`.
// The engine's messages for the same statements are checked in `native/foreign-data.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, grammar, schema, toDatabaseSchema } from "../src/index.ts";
import { schemaDependencies } from "../src/schema-dependencies.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema =>
  Effect.runSync(toDatabaseSchema(parse(withRoles(sql))));
const write = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  return Result.isFailure(result)
    ? (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message])
    : [];
};

const accepted = (sql: string) => assert.deepEqual(refusals(sql), [], sql);
const refused = (sql: string, code: string, text: string) => {
  const [first, ...rest] = refusals(sql);
  assert.ok(first !== undefined, `${sql} is refused`);
  assert.equal(rest.length, 0, sql);
  assert.equal(first[0], code, sql);
  assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
};

const handlers = `
  CREATE FUNCTION h() RETURNS fdw_handler LANGUAGE c AS '$libdir/h';
  CREATE FUNCTION v(text[], oid) RETURNS void LANGUAGE c AS '$libdir/h';
`;

test("every wrapper and server statement parses and is written back", () => {
  for (const sql of [
    "CREATE FOREIGN DATA WRAPPER w",
    "CREATE FOREIGN DATA WRAPPER w HANDLER s.h VALIDATOR v OPTIONS (a '1', set 'it''s')",
    "CREATE FOREIGN DATA WRAPPER w NO HANDLER NO VALIDATOR",
    "ALTER FOREIGN DATA WRAPPER w HANDLER h",
    "ALTER FOREIGN DATA WRAPPER w NO VALIDATOR OPTIONS (ADD a '1', SET b '2', DROP c)",
    "ALTER FOREIGN DATA WRAPPER w OPTIONS (ADD set 'x', DROP add)",
    "ALTER FOREIGN DATA WRAPPER w OWNER TO CURRENT_USER",
    "ALTER FOREIGN DATA WRAPPER w OWNER TO some_role",
    "ALTER FOREIGN DATA WRAPPER w RENAME TO x",
    "DROP FOREIGN DATA WRAPPER w",
    "DROP FOREIGN DATA WRAPPER IF EXISTS w, x CASCADE",
    "CREATE SERVER s FOREIGN DATA WRAPPER w",
    "CREATE SERVER IF NOT EXISTS s TYPE 't' VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (a '1')",
    "CREATE SERVER s VERSION NULL FOREIGN DATA WRAPPER w",
    "ALTER SERVER s VERSION '2'",
    "ALTER SERVER s VERSION NULL OPTIONS (SET a '1')",
    "ALTER SERVER s OPTIONS (ADD a '1', DROP b)",
    "ALTER SERVER s OWNER TO SESSION_USER",
    "ALTER SERVER s RENAME TO t",
    "DROP SERVER IF EXISTS s, t CASCADE",
    "DROP SERVER s",
  ]) {
    assert.equal(format(sql), `${sql};`);
  }
  // Another order, a bare option, `RESTRICT` and the words as option names read to the canonical form.
  assert.equal(
    format("CREATE FOREIGN DATA WRAPPER w VALIDATOR v HANDLER h"),
    "CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v;",
  );
  assert.equal(
    format("ALTER FOREIGN DATA WRAPPER w OPTIONS (a 'x', set 'y', SET set 'z')"),
    "ALTER FOREIGN DATA WRAPPER w OPTIONS (ADD a 'x', ADD set 'y', SET set 'z');",
  );
  assert.equal(format("DROP SERVER s RESTRICT"), "DROP SERVER s;");
});

test("forms PostgreSQL does not read are parse errors", () => {
  for (const sql of [
    "ALTER FOREIGN DATA WRAPPER w",
    "ALTER SERVER s",
    "CREATE FOREIGN DATA WRAPPER w HANDLER a NO HANDLER",
    "CREATE FOREIGN DATA WRAPPER w VALIDATOR a VALIDATOR b",
    "CREATE FOREIGN DATA WRAPPER w OPTIONS ()",
    "CREATE FOREIGN DATA WRAPPER w OPTIONS (a)",
    "CREATE FOREIGN DATA WRAPPER w OPTIONS (ADD a '1')",
    "ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a 'x')",
    "ALTER FOREIGN DATA WRAPPER w OPTIONS (SET a)",
    "CREATE SERVER s",
    "CREATE SERVER s FOREIGN DATA WRAPPER",
    "DROP SERVER",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(sql)))), sql);
  }
});

test("the codecs refuse to encode a node that PostgreSQL could not read", () => {
  for (const node of [
    { _tag: "CreateForeignDataWrapper", handler: { name: "h" }, name: "w", noHandler: true },
    { _tag: "CreateForeignDataWrapper", name: "w", options: [] },
    { _tag: "AlterForeignDataWrapper", name: "w" },
    {
      _tag: "AlterForeignDataWrapper",
      name: "w",
      options: [{ action: "DROP", name: "a", value: "x" }],
    },
    { _tag: "AlterServer", name: "s", options: [{ action: "SET", name: "a" }] },
    { _tag: "DropServer", names: [] },
    { _tag: "CreateServer", name: "s", version: "1", versionNull: true, wrapper: "w" },
  ]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(grammar.statement.encode(node as never)))),
      JSON.stringify(node),
    );
  }
});

test("replay records wrappers and servers with their options in written order", () => {
  const result = model(`${handlers}
    CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v OPTIONS (z '1', a '2');
    CREATE SERVER s TYPE 't' VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (host 'h');
    ALTER FOREIGN DATA WRAPPER w OPTIONS (SET z '3', ADD m '4', DROP a);
    ALTER SERVER s VERSION '2' OPTIONS (ADD port '5');
    ALTER SERVER s OWNER TO bob;
  `);
  assert.deepEqual(result.foreignData, [
    {
      definition: {
        "postgresql:handler": { name: "h", schema: "public" },
        "postgresql:validator": { name: "v", schema: "public" },
      },
      kind: "foreignDataWrapper",
      name: "w",
      options: [
        { name: "z", value: "3" },
        { name: "m", value: "4" },
      ],
    },
    {
      definition: {
        "postgresql:owner": "bob",
        "postgresql:type": "t",
        "postgresql:version": "2",
        "postgresql:wrapper": { name: "w" },
      },
      kind: "server",
      name: "s",
      options: [
        { name: "host", value: "h" },
        { name: "port", value: "5" },
      ],
    },
  ]);
  // `VERSION NULL` and an emptied option list are absent, as defaults are.
  const cleared = model(`
    CREATE FOREIGN DATA WRAPPER w OPTIONS (a '1');
    CREATE SERVER s VERSION '1' FOREIGN DATA WRAPPER w;
    ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a);
    ALTER SERVER s VERSION NULL;
  `);
  assert.deepEqual(cleared.foreignData, [
    { definition: {}, kind: "foreignDataWrapper", name: "w" },
    { definition: { "postgresql:wrapper": { name: "w" } }, kind: "server", name: "s" },
  ]);
  // The owner words that denote the running role clear the owner.
  const owned = model(`
    CREATE FOREIGN DATA WRAPPER w; ALTER FOREIGN DATA WRAPPER w OWNER TO bob;
    ALTER FOREIGN DATA WRAPPER w OWNER TO CURRENT_USER;
  `);
  assert.deepEqual(owned.foreignData?.[0]?.definition, {});
});

test("wrapper functions are checked as PostgreSQL checks them", () => {
  accepted(`${handlers} CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v`);
  accepted("CREATE FOREIGN DATA WRAPPER w VALIDATOR postgresql_fdw_validator");
  refused(
    "CREATE FOREIGN DATA WRAPPER w HANDLER nosuch",
    "UndeclaredFunction",
    "function nosuch() does not exist",
  );
  refused(
    "CREATE FOREIGN DATA WRAPPER w VALIDATOR nosuch",
    "UndeclaredFunction",
    "function nosuch(text[], oid) does not exist",
  );
  refused(
    "CREATE FUNCTION h() RETURNS int LANGUAGE sql AS 'select 1'; CREATE FOREIGN DATA WRAPPER w HANDLER h",
    "IncompatibleChange",
    "function h must return type fdw_handler",
  );
  // The name is checked before the functions.
  refused(
    "CREATE FOREIGN DATA WRAPPER w; CREATE FOREIGN DATA WRAPPER w HANDLER nosuch",
    "DuplicateForeignDataWrapper",
    'foreign-data wrapper "w" already exists',
  );
  refused(
    `${handlers} CREATE FOREIGN DATA WRAPPER w; ALTER FOREIGN DATA WRAPPER w HANDLER nosuch`,
    "UndeclaredFunction",
    "function nosuch() does not exist",
  );
});

test("option actions are checked as PostgreSQL checks them", () => {
  const w = "CREATE FOREIGN DATA WRAPPER w OPTIONS (a '1');";
  refused(
    "CREATE FOREIGN DATA WRAPPER w OPTIONS (a '1', a '2')",
    "IncompatibleChange",
    'option "a" provided more than once',
  );
  refused(
    `${w} ALTER FOREIGN DATA WRAPPER w OPTIONS (ADD a '2')`,
    "IncompatibleChange",
    'option "a" provided more than once',
  );
  refused(
    `${w} ALTER FOREIGN DATA WRAPPER w OPTIONS (a '2')`,
    "IncompatibleChange",
    'option "a" provided more than once',
  );
  refused(
    `${w} ALTER FOREIGN DATA WRAPPER w OPTIONS (SET b '2')`,
    "IncompatibleChange",
    'option "b" not found',
  );
  refused(
    `${w} ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP b)`,
    "IncompatibleChange",
    'option "b" not found',
  );
  refused(
    `${w} ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a, DROP a)`,
    "IncompatibleChange",
    'option "a" not found',
  );
  accepted(`${w} ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a, ADD a '2')`);
  refused(
    `${w} CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (b '1', b '2')`,
    "IncompatibleChange",
    'option "b" provided more than once',
  );
  refused(
    `${w} CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (b '1'); ALTER SERVER s OPTIONS (SET c '1')`,
    "IncompatibleChange",
    'option "c" not found',
  );
  // `SET` keeps the place of the option, a re-added one goes last.
  const placed = model(`${w}
    ALTER FOREIGN DATA WRAPPER w OPTIONS (ADD b '2', SET a '3');
    ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a, ADD a '4');`);
  assert.deepEqual(placed.foreignData?.[0]?.options, [
    { name: "b", value: "2" },
    { name: "a", value: "4" },
  ]);
});

test("names are unique and must exist", () => {
  const w = "CREATE FOREIGN DATA WRAPPER w;";
  const s = `${w} CREATE SERVER s FOREIGN DATA WRAPPER w;`;
  refused(`${w} ${w}`, "DuplicateForeignDataWrapper", 'foreign-data wrapper "w" already exists');
  refused(
    `${s} CREATE SERVER s FOREIGN DATA WRAPPER w`,
    "DuplicateServer",
    'server "s" already exists',
  );
  refused(
    `${s} CREATE SERVER s FOREIGN DATA WRAPPER nosuch`,
    "DuplicateServer",
    'server "s" already exists',
  );
  refused(
    "CREATE SERVER s FOREIGN DATA WRAPPER w",
    "UndeclaredForeignDataWrapper",
    'foreign-data wrapper "w" does not exist',
  );
  refused(
    "ALTER FOREIGN DATA WRAPPER w OPTIONS (a '1')",
    "UndeclaredForeignDataWrapper",
    'foreign-data wrapper "w" does not exist',
  );
  refused(
    "DROP FOREIGN DATA WRAPPER w",
    "UndeclaredForeignDataWrapper",
    'foreign-data wrapper "w" does not exist',
  );
  refused("ALTER SERVER s VERSION '1'", "UndeclaredServer", 'server "s" does not exist');
  refused("DROP SERVER s", "UndeclaredServer", 'server "s" does not exist');
  refused(`${s} DROP SERVER s, nosuch`, "UndeclaredServer", 'server "nosuch" does not exist');
  accepted("DROP FOREIGN DATA WRAPPER IF EXISTS w; DROP SERVER IF EXISTS s");
  refused(
    `${w} CREATE FOREIGN DATA WRAPPER x; ALTER FOREIGN DATA WRAPPER x RENAME TO w`,
    "DuplicateForeignDataWrapper",
    'foreign-data wrapper "w" already exists',
  );
  refused(
    `${s} CREATE SERVER t FOREIGN DATA WRAPPER w; ALTER SERVER t RENAME TO s`,
    "DuplicateServer",
    'server "s" already exists',
  );
  // `IF NOT EXISTS` skips an existing server: silent when equal, reported when it differs.
  accepted(`${s} CREATE SERVER IF NOT EXISTS s FOREIGN DATA WRAPPER w`);
  refused(
    `${s} CREATE SERVER IF NOT EXISTS s TYPE 'x' FOREIGN DATA WRAPPER w`,
    "IgnoredIfNotExists",
    "differs from the existing server",
  );
});

test("renames follow by reference", () => {
  const renamed = model(`${handlers}
    CREATE FOREIGN DATA WRAPPER w HANDLER h;
    CREATE SERVER s FOREIGN DATA WRAPPER w;
    ALTER FOREIGN DATA WRAPPER w RENAME TO w2;
    ALTER SERVER s RENAME TO s2;
    ALTER FUNCTION h() RENAME TO h2;
    CREATE SCHEMA t; ALTER FUNCTION v(text[], oid) SET SCHEMA t;`);
  assert.deepEqual(
    renamed.foreignData?.map((item) => [
      item.kind,
      "name" in item ? item.name : "",
      item.definition,
    ]),
    [
      ["foreignDataWrapper", "w2", { "postgresql:handler": { name: "h2", schema: "public" } }],
      ["server", "s2", { "postgresql:wrapper": { name: "w2" } }],
    ],
  );
  const moved = model(`${handlers}
    CREATE FOREIGN DATA WRAPPER w VALIDATOR v; CREATE SCHEMA t; ALTER FUNCTION v(text[], oid) SET SCHEMA t;`);
  assert.deepEqual(moved.foreignData?.[0]?.definition, {
    "postgresql:validator": { name: "v", schema: "t" },
  });
});

test("drops are restricted by their dependents, and cascade", () => {
  const s = "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;";
  refused(
    `${s} DROP FOREIGN DATA WRAPPER w`,
    "DependentObject",
    "server s depends on foreign-data wrapper w",
  );
  refused(
    `${s} DROP FOREIGN DATA WRAPPER w RESTRICT`,
    "DependentObject",
    "server s depends on foreign-data wrapper w",
  );
  assert.equal(model(`${s} DROP FOREIGN DATA WRAPPER w CASCADE`).foreignData, undefined);
  assert.equal(model(`${s} DROP SERVER s; DROP FOREIGN DATA WRAPPER w`).foreignData, undefined);
  assert.equal(
    model(`${s} DROP FOREIGN DATA WRAPPER IF EXISTS w, nosuch CASCADE`).foreignData,
    undefined,
  );
  // The statement is all or none.
  refused(
    `${s} DROP FOREIGN DATA WRAPPER w, nosuch CASCADE`,
    "UndeclaredForeignDataWrapper",
    'foreign-data wrapper "nosuch" does not exist',
  );
  // A function a wrapper runs cannot be dropped, or goes with the wrapper and its servers.
  const f = `${handlers} CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v; CREATE SERVER s FOREIGN DATA WRAPPER w;`;
  refused(
    `${f} DROP FUNCTION h()`,
    "DependentObject",
    "foreign-data wrapper w depends on function",
  );
  refused(
    `${f} DROP FUNCTION v(text[], oid)`,
    "DependentObject",
    "foreign-data wrapper w depends on function",
  );
  assert.equal(model(`${f} DROP FUNCTION h() CASCADE`).foreignData, undefined);
  assert.equal(model(`${f} DROP FUNCTION v(text[], oid) CASCADE`).foreignData, undefined);
  // Another overload of the same name is not the handler.
  accepted(
    `${f} CREATE FUNCTION h(int) RETURNS int LANGUAGE sql AS 'select 1'; DROP FUNCTION h(int)`,
  );
});

test("wrappers of catalog extensions resolve while the extension is declared (Decisions 14.4 and 15.2)", () => {
  const file = "CREATE EXTENSION file_fdw;";
  accepted(`${file} CREATE SERVER s FOREIGN DATA WRAPPER file_fdw`);
  accepted(
    `${file} CREATE FOREIGN DATA WRAPPER w HANDLER file_fdw_handler VALIDATOR file_fdw_validator`,
  );
  accepted(
    "CREATE EXTENSION postgres_fdw; CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'h')",
  );
  refused(
    "CREATE SERVER s FOREIGN DATA WRAPPER file_fdw",
    "UndeclaredForeignDataWrapper",
    'foreign-data wrapper "file_fdw" does not exist',
  );
  refused(
    "CREATE FOREIGN DATA WRAPPER w HANDLER file_fdw_handler",
    "UndeclaredFunction",
    "function file_fdw_handler() does not exist",
  );
  refused(
    `${file} CREATE FOREIGN DATA WRAPPER file_fdw`,
    "DuplicateForeignDataWrapper",
    'foreign-data wrapper "file_fdw" already exists',
  );
  for (const sql of [
    "ALTER FOREIGN DATA WRAPPER file_fdw OWNER TO CURRENT_USER",
    "ALTER FOREIGN DATA WRAPPER file_fdw RENAME TO other",
    "ALTER FOREIGN DATA WRAPPER file_fdw OPTIONS (ADD a '1')",
  ]) {
    refused(
      `${file} ${sql}`,
      "UndeclaredForeignDataWrapper",
      "is provided by extension file_fdw, which no schema file declares",
    );
  }
  refused(
    `${file} DROP FOREIGN DATA WRAPPER file_fdw`,
    "DependentObject",
    "cannot drop foreign-data wrapper file_fdw because extension file_fdw requires it",
  );
  refused(
    `${file} DROP FOREIGN DATA WRAPPER IF EXISTS file_fdw CASCADE`,
    "DependentObject",
    "extension file_fdw requires it",
  );
  // The extension owns the wrapper: dropping it needs `CASCADE` while a server uses the wrapper.
  const server = `${file} CREATE SERVER s FOREIGN DATA WRAPPER file_fdw;`;
  refused(
    `${server} DROP EXTENSION file_fdw`,
    "DependentObject",
    "server s depends on foreign-data wrapper file_fdw",
  );
  assert.equal(model(`${server} DROP EXTENSION file_fdw CASCADE`).foreignData, undefined);
  accepted(`${server} DROP SERVER s; DROP EXTENSION file_fdw`);
  // An extension the catalog does not list may provide a wrapper: the name is recorded as written.
  const recorded = model(
    "CREATE EXTENSION unlisted_ext; CREATE SERVER s FOREIGN DATA WRAPPER some_fdw",
  );
  assert.deepEqual(recorded.foreignData?.[0]?.definition, {
    "postgresql:wrapper": { name: "some_fdw" },
  });
  refused(
    "CREATE EXTENSION unlisted_ext; DROP FOREIGN DATA WRAPPER some_fdw",
    "UndeclaredForeignDataWrapper",
    'foreign-data wrapper "some_fdw" does not exist',
  );
});

test("a model is written back, a wrapper after its functions and a server after its wrapper", () => {
  const sql = `${handlers}
    CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v OPTIONS (a '1', b '2');
    CREATE SERVER s TYPE 't' VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (host 'x');
    ALTER FOREIGN DATA WRAPPER w OWNER TO bob;
    ALTER SERVER s OWNER TO bob;`;
  const written = write(model(sql));
  const at = (text: string) => written.indexOf(text);
  assert.ok(at("CREATE FUNCTION public.h") < at("CREATE FOREIGN DATA WRAPPER w"), written);
  assert.ok(at("CREATE FUNCTION public.v") < at("CREATE FOREIGN DATA WRAPPER w"), written);
  assert.ok(at("CREATE FOREIGN DATA WRAPPER w") < at("CREATE SERVER s"), written);
  assert.ok(
    written.includes(
      "CREATE FOREIGN DATA WRAPPER w HANDLER public.h VALIDATOR public.v OPTIONS (a '1', b '2');",
    ),
    written,
  );
  assert.ok(
    written.includes(
      "CREATE SERVER s TYPE 't' VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (host 'x');",
    ),
    written,
  );
  assert.ok(written.includes("ALTER FOREIGN DATA WRAPPER w OWNER TO bob;"), written);
  assert.deepEqual(model(written).foreignData, model(sql).foreignData);
  // An extension's wrapper is written after its extension.
  const file = write(
    model("CREATE EXTENSION file_fdw; CREATE SERVER s FOREIGN DATA WRAPPER file_fdw"),
  );
  assert.ok(file.indexOf("CREATE EXTENSION") < file.indexOf("CREATE SERVER"), file);
});

test("a definition PostgreSQL does not represent is refused when written", () => {
  const broken: DatabaseSchema = {
    ...model("CREATE FOREIGN DATA WRAPPER w"),
    foreignData: [
      { definition: { "postgresql:handler": "h" }, kind: "foreignDataWrapper", name: "w" },
    ],
  };
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(broken)));
  assert.ok(Result.isFailure(result));
});

test("documents are ordered by the wrappers and servers they declare and need", () => {
  const dependencies = (sql: string) => schemaDependencies(parse(sql));
  assert.deepEqual(dependencies("CREATE FOREIGN DATA WRAPPER w").declares, [
    { key: "w", kind: "foreignDataWrapper" },
  ]);
  const server = dependencies("CREATE SERVER s FOREIGN DATA WRAPPER w");
  assert.deepEqual(server.declares, [{ key: "s", kind: "server" }]);
  assert.deepEqual(
    server.needs.map((need) => need.key),
    [{ key: "w", kind: "foreignDataWrapper" }],
  );
  assert.deepEqual(
    dependencies("ALTER SERVER s RENAME TO t").needs.map((need) => need.key),
    [{ key: "s", kind: "server" }],
  );
  assert.deepEqual(dependencies("ALTER SERVER s RENAME TO t").declares, [
    { key: "t", kind: "server" },
  ]);
});

const base = "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;";

test("every user mapping statement parses and is written back", () => {
  for (const sql of [
    "CREATE USER MAPPING FOR r SERVER s",
    "CREATE USER MAPPING IF NOT EXISTS FOR PUBLIC SERVER s OPTIONS (dbuser 'u', password 'p')",
    "CREATE USER MAPPING FOR USER SERVER s",
    "CREATE USER MAPPING FOR CURRENT_ROLE SERVER s",
    "CREATE USER MAPPING FOR CURRENT_USER SERVER s",
    "CREATE USER MAPPING FOR SESSION_USER SERVER s",
    "ALTER USER MAPPING FOR r SERVER s OPTIONS (ADD a '1', SET b '2', DROP c)",
    "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (ADD a '1')",
    "DROP USER MAPPING FOR r SERVER s",
    "DROP USER MAPPING IF EXISTS FOR CURRENT_USER SERVER s",
  ]) {
    assert.equal(format(sql), `${sql};`);
  }
  assert.equal(
    format("create user mapping for public server s options (a '1')"),
    "CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (a '1');",
  );
  for (const sql of [
    "CREATE USER MAPPING SERVER s",
    "CREATE USER MAPPING FOR r",
    "CREATE USER MAPPING FOR r SERVER s OPTIONS ()",
    "CREATE USER MAPPING FOR r SERVER s OPTIONS (ADD a '1')",
    "ALTER USER MAPPING FOR r SERVER s",
    "ALTER USER MAPPING FOR r SERVER s OPTIONS ()",
    "DROP USER MAPPING FOR r",
    "DROP USER MAPPING FOR r SERVER s CASCADE",
    "CREATE USER bob",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(sql)))), sql);
  }
});

test("the role words of a user mapping share one identity and PUBLIC another (Decision 8.3)", () => {
  const roles = (sql: string) =>
    model(`${base} ${sql}`).foreignData?.flatMap((item) =>
      item.kind === "userMapping" ? [item.role] : [],
    );
  for (const word of ["USER", "CURRENT_ROLE", "CURRENT_USER", "SESSION_USER"]) {
    assert.deepEqual(roles(`CREATE USER MAPPING FOR ${word} SERVER s`), ["CURRENT_USER"]);
    refused(
      `${base} CREATE USER MAPPING FOR CURRENT_USER SERVER s; CREATE USER MAPPING FOR ${word} SERVER s`,
      "DuplicateUserMapping",
      'user mapping for "CURRENT_USER" already exists for server "s"',
    );
  }
  assert.deepEqual(roles("CREATE USER MAPPING FOR PUBLIC SERVER s"), ["PUBLIC"]);
  assert.deepEqual(roles("CREATE USER MAPPING FOR public SERVER s"), ["PUBLIC"]);
  accepted(
    `${base} CREATE USER MAPPING FOR PUBLIC SERVER s; CREATE USER MAPPING FOR CURRENT_USER SERVER s; CREATE USER MAPPING FOR r SERVER s`,
  );
  // A named role is recorded as written: the migration role under its name is another identity.
  assert.deepEqual(roles("CREATE USER MAPPING FOR bob SERVER s"), ["bob"]);
});

test("user mapping replay: options, duplicates, missing mappings and IF NOT EXISTS", () => {
  const mapping = `${base} CREATE USER MAPPING FOR r SERVER s OPTIONS (a '1');`;
  assert.deepEqual(model(mapping).foreignData?.[2], {
    definition: {},
    kind: "userMapping",
    options: [{ name: "a", value: "1" }],
    role: "r",
    server: "s",
  });
  refused("CREATE USER MAPPING FOR r SERVER s", "UndeclaredServer", 'server "s" does not exist');
  refused(
    "ALTER USER MAPPING FOR r SERVER s OPTIONS (ADD a '1')",
    "UndeclaredServer",
    'server "s" does not exist',
  );
  refused("DROP USER MAPPING FOR r SERVER s", "UndeclaredServer", 'server "s" does not exist');
  accepted("DROP USER MAPPING IF EXISTS FOR r SERVER s");
  refused(
    `${mapping} CREATE USER MAPPING FOR r SERVER s`,
    "DuplicateUserMapping",
    'user mapping for "r" already exists for server "s"',
  );
  refused(
    `${mapping} CREATE USER MAPPING FOR PUBLIC SERVER s; CREATE USER MAPPING FOR PUBLIC SERVER s`,
    "DuplicateUserMapping",
    'user mapping for "public" already exists for server "s"',
  );
  accepted(`${mapping} CREATE USER MAPPING IF NOT EXISTS FOR r SERVER s OPTIONS (a '1')`);
  refused(
    `${mapping} CREATE USER MAPPING IF NOT EXISTS FOR r SERVER s`,
    "IgnoredIfNotExists",
    "differs from the existing user mapping",
  );
  refused(
    `${base} ALTER USER MAPPING FOR r SERVER s OPTIONS (ADD a '1')`,
    "UndeclaredUserMapping",
    'user mapping for "r" does not exist for server "s"',
  );
  refused(
    `${base} DROP USER MAPPING FOR r SERVER s`,
    "UndeclaredUserMapping",
    'user mapping for "r" does not exist for server "s"',
  );
  accepted(`${base} DROP USER MAPPING IF EXISTS FOR r SERVER s`);
  // The option rules of the wrappers apply.
  refused(
    `${mapping} ALTER USER MAPPING FOR r SERVER s OPTIONS (ADD a '2')`,
    "IncompatibleChange",
    'option "a" provided more than once',
  );
  refused(
    `${mapping} ALTER USER MAPPING FOR r SERVER s OPTIONS (SET b '2')`,
    "IncompatibleChange",
    'option "b" not found',
  );
  refused(
    `${mapping} ALTER USER MAPPING FOR r SERVER s OPTIONS (DROP b)`,
    "IncompatibleChange",
    'option "b" not found',
  );
  assert.deepEqual(
    model(`${mapping} ALTER USER MAPPING FOR r SERVER s OPTIONS (SET a '2', ADD b '3')`)
      .foreignData?.[2]?.options,
    [
      { name: "a", value: "2" },
      { name: "b", value: "3" },
    ],
  );
  assert.equal(
    model(`${mapping} ALTER USER MAPPING FOR r SERVER s OPTIONS (DROP a)`).foreignData?.[2]
      ?.options,
    undefined,
  );
  assert.equal(model(`${mapping} DROP USER MAPPING FOR r SERVER s`).foreignData?.length, 2);
  // USER names the mapping of CURRENT_USER.
  assert.equal(
    model(
      `${base} CREATE USER MAPPING FOR USER SERVER s; DROP USER MAPPING FOR CURRENT_ROLE SERVER s`,
    ).foreignData?.length,
    2,
  );
});

test("dropping or renaming a server acts on its user mappings", () => {
  const mapping = `${base} CREATE USER MAPPING FOR r SERVER s; CREATE USER MAPPING FOR PUBLIC SERVER s;`;
  refused(
    `${mapping} DROP SERVER s`,
    "DependentObject",
    "user mapping for r on server s depends on server s",
  );
  assert.equal(model(`${mapping} DROP SERVER s CASCADE`).foreignData?.length, 1);
  assert.equal(model(`${mapping} DROP FOREIGN DATA WRAPPER w CASCADE`).foreignData, undefined);
  assert.equal(
    model(
      `${mapping} DROP USER MAPPING FOR r SERVER s; DROP USER MAPPING FOR PUBLIC SERVER s; DROP SERVER s`,
    ).foreignData?.length,
    1,
  );
  const renamed = model(`${mapping} ALTER SERVER s RENAME TO t`).foreignData ?? [];
  assert.deepEqual(
    renamed.flatMap((item) => (item.kind === "userMapping" ? [item.server] : [])),
    ["t", "t"],
  );
  accepted(`${mapping} ALTER SERVER s RENAME TO t; DROP USER MAPPING FOR r SERVER t`);
  refused(
    `${mapping} ALTER SERVER s RENAME TO t; DROP USER MAPPING FOR r SERVER s`,
    "UndeclaredServer",
    'server "s" does not exist',
  );
});

test("user mappings are written back after their server and keep their options", () => {
  const sql = `${base} CREATE USER MAPPING FOR bob SERVER s OPTIONS (dbuser 'u', password 'it''s');
    CREATE USER MAPPING FOR PUBLIC SERVER s; CREATE USER MAPPING FOR USER SERVER s;`;
  const written = write(model(sql));
  const at = (text: string) => written.indexOf(text);
  assert.ok(at("CREATE SERVER s") < at("CREATE USER MAPPING"), written);
  assert.ok(
    written.includes(
      "CREATE USER MAPPING FOR bob SERVER s OPTIONS (dbuser 'u', password 'it''s');",
    ),
    written,
  );
  assert.ok(written.includes("CREATE USER MAPPING FOR PUBLIC SERVER s;"), written);
  assert.ok(written.includes("CREATE USER MAPPING FOR CURRENT_USER SERVER s;"), written);
  assert.deepEqual(model(written).foreignData, model(sql).foreignData);
  const broken: DatabaseSchema = {
    ...model(sql),
    foreignData: [{ definition: { x: 1 }, kind: "userMapping", role: "r", server: "s" }],
  };
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(broken)))));
});

test("documents are ordered by the user mappings they declare and need", () => {
  const dependencies = (sql: string) => schemaDependencies(parse(sql));
  const create = dependencies("CREATE USER MAPPING FOR USER SERVER s");
  assert.deepEqual(
    create.needs.map((need) => need.key),
    [{ key: "s", kind: "server" }],
  );
  assert.deepEqual(
    create.declares.map((item) => item.kind),
    ["userMapping"],
  );
  assert.deepEqual(
    dependencies("ALTER USER MAPPING FOR CURRENT_USER SERVER s OPTIONS (SET a '1')").needs.map(
      (need) => need.key.kind,
    ),
    ["server", "userMapping"],
  );
  assert.deepEqual(
    create.declares,
    dependencies("CREATE USER MAPPING FOR CURRENT_ROLE SERVER s").declares,
  );
});
