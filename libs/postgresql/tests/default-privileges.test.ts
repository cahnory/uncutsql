// ADR 0074 Decision 6 (PGP-06-3, PGP-06-4): `ALTER DEFAULT PRIVILEGES` in replay, the entries of
// the model, the lists of the objects created under them and
// the statements written back from them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { defaultPrivilegesKey, privilegesKey } from "@uncutsql/core";
import type { DatabaseDefaultPrivileges, DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schemaParts } from "../src/index.ts";
import { creationAccess } from "../src/model/default-privileges.ts";
import { defaultPrivilegeEntryStatements } from "../src/model/privilege-writing.ts";

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
    ),
  );

const model = (...statements: readonly string[]): DatabaseSchema => {
  const result = replay(statements.join(";\n"));
  if (Result.isFailure(result)) {
    assert.fail(JSON.stringify(result.failure, null, 2));
  }
  return result.success;
};

/** The entries of a model, each as `role schema objects: grantee=PRIVILEGE[*] …`. */
const shown = (database: DatabaseSchema) =>
  (database.defaultPrivileges ?? []).map(
    ({ items, objects, role, schema }) =>
      `${role} ${schema ?? "-"} ${objects}: ${items
        .map((item) => `${item.grantee}=${item.privilege}${item.grantable ? "*" : ""}`)
        .toSorted()
        .join(" ")}`,
  );

const entries = (...statements: readonly string[]) => shown(model(...statements));

const refused = (...statements: readonly string[]) => {
  const result = replay(statements.join(";\n"));
  return Result.isSuccess(result)
    ? []
    : (
        result.failure as unknown as { diagnostics: { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => [code, message]);
};

const written = (database: DatabaseSchema) =>
  Effect.runSync(Effect.flatMap(fromDatabaseSchema(database), dialect.format));

const roles = "DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL ROLE q";
const adp = "ALTER DEFAULT PRIVILEGES";

test("an entry without a schema holds the whole list, one with a schema the added items", () => {
  assert.deepEqual(
    entries(
      roles,
      "CREATE SCHEMA app",
      `${adp} GRANT SELECT ON TABLES TO r`,
      `${adp} IN SCHEMA app GRANT SELECT ON TABLES TO r`,
    ),
    [
      "CURRENT_USER app tables: r=SELECT",
      "CURRENT_USER - tables: CURRENT_USER=DELETE CURRENT_USER=INSERT CURRENT_USER=MAINTAIN CURRENT_USER=REFERENCES CURRENT_USER=SELECT CURRENT_USER=TRIGGER CURRENT_USER=TRUNCATE CURRENT_USER=UPDATE r=SELECT",
    ],
  );
});

test("each kind starts from its default", () => {
  assert.deepEqual(
    entries(
      roles,
      `${adp} GRANT USAGE ON SEQUENCES TO r`,
      `${adp} REVOKE EXECUTE ON ROUTINES FROM PUBLIC`,
      `${adp} REVOKE ALL ON TYPES FROM PUBLIC`,
      `${adp} GRANT CREATE ON SCHEMAS TO r WITH GRANT OPTION`,
      `${adp} GRANT SELECT ON LARGE OBJECTS TO PUBLIC`,
    ),
    [
      "CURRENT_USER - functions: CURRENT_USER=EXECUTE",
      "CURRENT_USER - largeObjects: CURRENT_USER=SELECT CURRENT_USER=UPDATE public=SELECT",
      "CURRENT_USER - schemas: CURRENT_USER=CREATE CURRENT_USER=USAGE r=CREATE*",
      "CURRENT_USER - sequences: CURRENT_USER=SELECT CURRENT_USER=UPDATE CURRENT_USER=USAGE r=USAGE",
      "CURRENT_USER - types: CURRENT_USER=USAGE",
    ],
  );
});

test("changes merge, a revoke back to the default removes the entry, items may be empty", () => {
  assert.deepEqual(
    entries(
      roles,
      "CREATE SCHEMA app",
      `${adp} IN SCHEMA app GRANT SELECT ON TABLES TO r`,
      `${adp} IN SCHEMA app GRANT INSERT ON TABLES TO r`,
      `${adp} IN SCHEMA app REVOKE SELECT ON TABLES FROM r`,
    ),
    ["CURRENT_USER app tables: r=INSERT"],
  );
  assert.deepEqual(
    entries(
      roles,
      "CREATE SCHEMA app",
      `${adp} GRANT SELECT ON TABLES TO r`,
      `${adp} IN SCHEMA app GRANT SELECT ON TABLES TO r`,
      `${adp} REVOKE SELECT ON TABLES FROM r`,
      `${adp} IN SCHEMA app REVOKE SELECT ON TABLES FROM r`,
    ),
    [],
  );
  assert.deepEqual(entries(`${adp} REVOKE ALL ON FUNCTIONS FROM CURRENT_USER, PUBLIC`), [
    "CURRENT_USER - functions: ",
  ]);
});

test("several roles and schemas give one entry each, and the migration role has no name", () => {
  const database = model(
    roles,
    "CREATE SCHEMA a",
    "CREATE SCHEMA b",
    `${adp} IN SCHEMA a, b, a FOR ROLE q, SESSION_USER GRANT SELECT ON TABLES TO r`,
  );
  assert.deepEqual(shown(database), [
    "CURRENT_USER a tables: r=SELECT",
    "CURRENT_USER b tables: r=SELECT",
    "q a tables: r=SELECT",
    "q b tables: r=SELECT",
  ]);
  assert.deepEqual(database.externals?.roles?.map(({ name }) => name).toSorted(), ["q", "r"]);
});

test("refusals, in PostgreSQL's order", () => {
  const cases: readonly (readonly [sql: string, code: string, message: string])[] = [
    [
      "FOR ROLE q FOR ROLE r GRANT SELECT ON TABLES TO x",
      "IncompatibleChange",
      "conflicting or redundant options",
    ],
    [
      "IN SCHEMA app IN SCHEMA app GRANT SELECT ON TABLES TO r",
      "IncompatibleChange",
      "conflicting or redundant options",
    ],
    [
      "GRANT SELECT (a) ON TABLES TO r",
      "IncompatibleChange",
      "default privileges cannot be set for columns",
    ],
    [
      "GRANT ALL (a) ON TABLES TO r",
      "IncompatibleChange",
      "default privileges cannot be set for columns",
    ],
    [
      "GRANT USAGE ON TABLES TO r",
      "IncompatibleChange",
      "invalid privilege type USAGE for relation",
    ],
    [
      "GRANT SELECT ON FUNCTIONS TO r",
      "IncompatibleChange",
      "invalid privilege type SELECT for function",
    ],
    ["GRANT SELECT ON TYPES TO r", "IncompatibleChange", "invalid privilege type SELECT for type"],
    [
      "GRANT SELECT ON SCHEMAS TO r",
      "IncompatibleChange",
      "invalid privilege type SELECT for schema",
    ],
    [
      "GRANT DELETE ON SEQUENCES TO r",
      "IncompatibleChange",
      "invalid privilege type DELETE for sequence",
    ],
    [
      "GRANT DELETE ON LARGE OBJECTS TO r",
      "IncompatibleChange",
      "invalid privilege type DELETE for large object",
    ],
    [
      "GRANT SELECT ON TABLES TO PUBLIC WITH GRANT OPTION",
      "IncompatibleChange",
      "grant options can only be granted to roles",
    ],
    [
      "IN SCHEMA app GRANT USAGE ON SCHEMAS TO r",
      "IncompatibleChange",
      "cannot use IN SCHEMA clause when using GRANT/REVOKE ON SCHEMAS",
    ],
    [
      "IN SCHEMA app GRANT SELECT ON LARGE OBJECTS TO r",
      "IncompatibleChange",
      "cannot use IN SCHEMA clause when using GRANT/REVOKE ON LARGE OBJECTS",
    ],
    [
      "FOR ROLE nobody GRANT SELECT ON TABLES TO r",
      "UndeclaredRole",
      'role "nobody" does not exist',
    ],
    [
      "FOR ROLE public GRANT SELECT ON TABLES TO r",
      "UndeclaredRole",
      'role "public" does not exist',
    ],
    ["GRANT SELECT ON TABLES TO nobody", "UndeclaredRole", 'role "nobody" does not exist'],
    [
      "IN SCHEMA nosuch GRANT SELECT ON TABLES TO r",
      "UndeclaredNamespace",
      'schema "nosuch" does not exist',
    ],
  ];
  for (const [rest, code, message] of cases) {
    assert.deepEqual(
      refused(roles, "CREATE SCHEMA app", `${adp} ${rest}`),
      [[code, `${adp}: ${message}`]],
      rest,
    );
  }
  assert.deepEqual(
    refused(roles, `${adp} IN SCHEMA pg_catalog GRANT SELECT ON TABLES TO r`).map(([code]) => code),
    ["ExternalObjectPrivilege"],
  );
});

test("a refused statement changes no entry", () => {
  assert.equal(
    refused(roles, "CREATE SCHEMA app", `${adp} IN SCHEMA app, nosuch GRANT SELECT ON TABLES TO r`)
      .length,
    1,
  );
});

test("entries follow their schema and roles", () => {
  const setup = [
    "CREATE ROLE a",
    "CREATE ROLE b",
    "CREATE SCHEMA app",
    `${adp} FOR ROLE a IN SCHEMA app GRANT SELECT ON TABLES TO b`,
  ];
  assert.deepEqual(entries(...setup, "DROP SCHEMA app"), []);
  assert.deepEqual(entries(...setup, "ALTER SCHEMA app RENAME TO other"), [
    "a other tables: b=SELECT",
  ]);
  assert.deepEqual(entries(...setup, "ALTER ROLE a RENAME TO c", "ALTER ROLE b RENAME TO d"), [
    "c app tables: d=SELECT",
  ]);
  assert.deepEqual(model(...setup, "ALTER ROLE b RENAME TO d").defaultPrivileges, [
    {
      items: [{ grantable: false, grantee: "d", grantor: "a", privilege: "SELECT" }],
      objects: "tables",
      role: "a",
      schema: "app",
    },
  ]);
});

test("DROP ROLE is refused for a role an entry belongs to or names", () => {
  const setup = ["CREATE ROLE a", "CREATE ROLE b"];
  const dependents = (role: string, ...statements: readonly string[]) =>
    refused(...setup, ...statements, `DROP ROLE ${role}`);
  const message = (role: string, line: string) => [
    [
      "DependentObject",
      `DROP ROLE ${role}: role "${role}" cannot be dropped because some objects depend on it (${line})`,
    ],
  ];
  assert.deepEqual(
    dependents("a", `${adp} FOR ROLE a GRANT SELECT ON TABLES TO b`),
    message("a", "owner of default privileges on new relations belonging to role a"),
  );
  assert.deepEqual(
    dependents(
      "b",
      "CREATE SCHEMA app",
      `${adp} FOR ROLE a IN SCHEMA app GRANT USAGE ON SEQUENCES TO b`,
    ),
    message(
      "b",
      "privileges for default privileges on new sequences belonging to role a in schema app",
    ),
  );
  assert.deepEqual(
    dependents("b", `${adp} GRANT SELECT ON LARGE OBJECTS TO b`),
    message(
      "b",
      "privileges for default privileges on new large objects belonging to role CURRENT_USER",
    ),
  );
});

test("fromDatabaseSchema writes the entries last and reads them back", () => {
  const database = model(
    roles,
    "CREATE SCHEMA app",
    "CREATE TABLE app.t (a int)",
    "GRANT SELECT ON app.t TO r",
    `${adp} GRANT SELECT, INSERT ON TABLES TO r WITH GRANT OPTION`,
    `${adp} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`,
    `${adp} REVOKE ALL ON SEQUENCES FROM CURRENT_USER`,
    `${adp} GRANT SELECT ON TABLES TO CURRENT_USER WITH GRANT OPTION`,
    `${adp} FOR ROLE q IN SCHEMA app GRANT USAGE ON TYPES TO PUBLIC, r`,
    `${adp} FOR ROLE q REVOKE USAGE ON TYPES FROM q`,
    `${adp} GRANT USAGE ON SCHEMAS TO r`,
  );
  const sql = written(database);
  assert.deepEqual(model(sql).defaultPrivileges, database.defaultPrivileges);
  const statements = sql
    .split(";")
    .map((text) => text.trim())
    .filter(Boolean);
  const first = statements.findIndex((text) => text.startsWith(adp));
  assert.ok(
    statements.slice(first).every((text) => text.startsWith(adp)),
    sql,
  );
  const parts = Effect.runSync(schemaParts(database));
  const last = parts.at(-1)!;
  assert.deepEqual(last.path, ["99-default-privileges"]);
});

test("one entry is turned into another, absent items being what no entry stands for", () => {
  const item = (privilege: string) => ({
    grantable: false,
    grantee: "r",
    grantor: "q",
    privilege,
  });
  const entry = { objects: "tables", role: "q", schema: "app" } as const;
  const turned = (
    before: readonly ReturnType<typeof item>[] | undefined,
    after: readonly ReturnType<typeof item>[] | undefined,
  ) => {
    const statements = defaultPrivilegeEntryStatements(entry, before, after);
    assert.ok(Array.isArray(statements));
    return Effect.runSync(dialect.format(statements)).trim();
  };
  assert.equal(
    turned([item("SELECT")], [item("INSERT")]),
    `${adp} FOR ROLE q IN SCHEMA app REVOKE SELECT ON TABLES FROM r;\n${adp} FOR ROLE q IN SCHEMA app GRANT INSERT ON TABLES TO r;`,
  );
  assert.equal(
    turned([item("SELECT")], undefined),
    `${adp} FOR ROLE q IN SCHEMA app REVOKE SELECT ON TABLES FROM r;`,
  );
});

const held = (items: readonly { grantable: boolean; grantee: string; privilege: string }[]) =>
  items
    .map((item) => `${item.grantee}=${item.privilege}${item.grantable ? "*" : ""}`)
    .toSorted()
    .join(" ");

/** The access lists of a model, by `privilegesKey`. */
const lists = (...statements: readonly string[]) =>
  Object.fromEntries(
    (model(roles, ...statements).privileges ?? []).map((list) => [
      privilegesKey(list.target),
      held(list.items),
    ]),
  );

test("creationAccess merges the entry of the schema with the global one or the default", () => {
  const item = (grantee: string, privilege: string, grantable = false) => ({
    grantable,
    grantee,
    grantor: "q",
    privilege,
  });
  const entry = (
    items: DatabaseDefaultPrivileges["items"],
    schema?: string,
  ): [string, DatabaseDefaultPrivileges] => {
    const value: DatabaseDefaultPrivileges = {
      items,
      objects: "types",
      role: "q",
      ...(schema === undefined ? {} : { schema }),
    };
    return [defaultPrivilegesKey(value), value];
  };
  const at = (entries: readonly [string, DatabaseDefaultPrivileges][], schema = "app") => {
    const items = creationAccess(new Map(entries), "TYPE", "q", schema);
    return items === undefined ? undefined : held(items);
  };
  const global = entry([item("q", "USAGE"), item("r", "USAGE")]);
  const local = entry([item("s", "USAGE")], "app");
  assert.equal(at([]), undefined);
  assert.equal(at([local], "other"), undefined);
  assert.equal(at([global]), "q=USAGE r=USAGE");
  assert.equal(at([local]), "public=USAGE q=USAGE s=USAGE");
  assert.equal(at([global, local]), "q=USAGE r=USAGE s=USAGE");
  assert.equal(at([global, entry([item("r", "USAGE", true)], "app")]), "q=USAGE r=USAGE*");
  assert.equal(at([entry([])]), "");
  assert.equal(at([entry([item("r", "USAGE")])]), "r=USAGE");
  assert.equal(creationAccess(new Map([global]), "TYPE", "other", "app"), undefined);
  assert.equal(creationAccess(new Map([global]), "LANGUAGE", "q"), undefined);
});

const tableOwner =
  "CURRENT_USER=DELETE CURRENT_USER=INSERT CURRENT_USER=MAINTAIN CURRENT_USER=REFERENCES CURRENT_USER=SELECT CURRENT_USER=TRIGGER CURRENT_USER=TRUNCATE CURRENT_USER=UPDATE";

test("each created object takes the entries of its kind", () => {
  const found = lists(
    "CREATE SCHEMA app",
    `${adp} GRANT SELECT ON TABLES TO r`,
    `${adp} GRANT USAGE ON SEQUENCES TO r`,
    `${adp} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`,
    `${adp} REVOKE USAGE ON TYPES FROM PUBLIC`,
    "CREATE TABLE t (a serial, b int GENERATED ALWAYS AS IDENTITY)",
    "CREATE VIEW v AS SELECT 1 AS a",
    "CREATE MATERIALIZED VIEW m AS SELECT 1 AS a",
    "CREATE TABLE c AS SELECT 1 AS a",
    "CREATE SEQUENCE s",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
    "CREATE TYPE e AS ENUM ('a')",
    "CREATE DOMAIN d AS int",
    "CREATE TYPE sh",
    "CREATE TEMPORARY TABLE tmp (a serial)",
    "CREATE EXTENSION citext",
  );
  assert.deepEqual(Object.keys(found).toSorted(), [
    "domain public.d",
    "enum public.e",
    "function public.f()",
    "sequence public.s",
    "sequence public.t_a_seq",
    "sequence public.t_b_seq",
    "table public.c",
    "table public.t",
    "view public.m",
    "view public.v",
  ]);
  assert.equal(found["table public.t"], `${tableOwner} r=SELECT`);
  assert.equal(found["function public.f()"], "CURRENT_USER=EXECUTE");
});

test("a rename, a move and a replacement keep the list; a new creation reads the entries", () => {
  const found = lists(
    "CREATE SCHEMA app",
    `${adp} GRANT SELECT ON TABLES TO r`,
    "CREATE TABLE t (a int)",
    "CREATE TABLE moved (a int)",
    "CREATE VIEW v AS SELECT 1 AS a",
    "CREATE TABLE dropped (a int)",
    `${adp} REVOKE SELECT ON TABLES FROM r`,
    `${adp} GRANT INSERT ON TABLES TO q`,
    "ALTER TABLE t RENAME TO kept",
    "ALTER TABLE moved SET SCHEMA app",
    "CREATE OR REPLACE VIEW v AS SELECT 2 AS a",
    "DROP TABLE dropped",
    "CREATE TABLE dropped (a int)",
  );
  assert.deepEqual(found, {
    "table app.moved": `${tableOwner} r=SELECT`,
    "table public.dropped": `${tableOwner} q=INSERT`,
    "table public.kept": `${tableOwner} r=SELECT`,
    "view public.v": `${tableOwner} r=SELECT`,
  });
});

test("statements after a creation start from its list", () => {
  const setup = [`${adp} GRANT SELECT ON TABLES TO r`, "CREATE TABLE t (a int)"];
  assert.equal(
    lists(...setup, "GRANT INSERT ON t TO q")["table public.t"],
    `${tableOwner} q=INSERT r=SELECT`,
  );
  assert.deepEqual(lists(...setup, "REVOKE SELECT ON t FROM r"), {});
  assert.equal(
    lists(...setup, "ALTER TABLE t OWNER TO q")["table public.t"],
    `${tableOwner.replaceAll("CURRENT_USER", "q")} r=SELECT`,
  );
});

test("a column added again has a new sequence", () => {
  const found = lists(
    `${adp} GRANT USAGE ON SEQUENCES TO r`,
    "CREATE TABLE t (a serial, b int GENERATED ALWAYS AS IDENTITY)",
    `${adp} REVOKE USAGE ON SEQUENCES FROM r`,
    "ALTER TABLE t DROP COLUMN a, ADD COLUMN a serial",
    "ALTER TABLE t ALTER COLUMN b DROP IDENTITY, ALTER COLUMN b ADD GENERATED ALWAYS AS IDENTITY",
  );
  assert.deepEqual(found, {});
});

test("AUTHORIZATION takes the entries of its role, schema elements those of their creator", () => {
  const found = lists(
    `${adp} FOR ROLE q GRANT USAGE ON SCHEMAS TO r`,
    `${adp} GRANT SELECT ON TABLES TO r`,
    "CREATE TABLE t (a int)",
    "CREATE SCHEMA of_q AUTHORIZATION q",
    "CREATE SCHEMA sc GRANT INSERT ON x TO q CREATE TABLE x (a int)",
  );
  assert.equal(found["schema of_q"], "q=CREATE q=USAGE r=USAGE");
  assert.equal(found["schema sc"], undefined);
  assert.equal(found["table sc.x"], `${tableOwner} q=INSERT r=SELECT`);
});

test("fromDatabaseSchema writes a model whose objects took default privileges", () => {
  const database = model(
    roles,
    `${adp} GRANT SELECT ON TABLES TO r`,
    "CREATE TABLE t (a int)",
    `${adp} REVOKE SELECT ON TABLES FROM r`,
  );
  const again = model(written(database));
  assert.deepEqual(again.privileges, database.privileges);
});
