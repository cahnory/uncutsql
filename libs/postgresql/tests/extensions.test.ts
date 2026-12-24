// ADR 0026 Decisions 1 to 3, declarations: `CREATE EXTENSION` and `DECLARE EXTERNAL EXTENSION`
// syntax, formatting, rejections, the model with its diagnostics and the canonical statements.
// Native checks of the `valid-external/extensions.sql` fixture are in native.test.ts; the catalog
// is checked in extensions-catalog.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { diffDatabases, SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import {
  extensionPositions,
  orderExtensions,
  requiredExtensions,
  requirementProblems,
} from "../src/model/extensions/declarations.ts";
import type { ExtensionEntry } from "../src/model/extensions/entry.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

/** The extension every model starts with (ADR 0061 Decision 13.4). */
const defaultEntry = { name: "plpgsql" };

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

const format = (sql: string): string => Effect.runSync(schemaDocument.encode(parse(sql)));

const failureOf = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} should be rejected`);
  return result.failure.message;
};

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics;
};

const restored = (model: DatabaseSchema): DatabaseSchema => JSON.parse(JSON.stringify(model));

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(restored(model)), (statements) =>
      schemaDocument.encode(statements),
    ),
  );

test("declarations format as written, with keywords in the canonical case", () => {
  for (const sql of [
    "CREATE EXTENSION citext;",
    "CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;",
    'CREATE EXTENSION "uuid-ossp" WITH;',
    'CREATE EXTENSION "citext" VERSION "1.6" SCHEMA tools;',
    "CREATE EXTENSION citext SCHEMA tools VERSION '1.6';",
    "CREATE EXTENSION citext CASCADE;",
    "CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public CASCADE;",
    "CREATE EXTENSION citext VERSION beta;",
    'CREATE EXTENSION citext VERSION "beta";',
    "DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;",
    "DECLARE EXTERNAL EXTENSION \"uuid-ossp\" WITH SCHEMA extensions VERSION '1.1';",
    "DECLARE EXTERNAL EXTENSION postgis SCHEMA extensions VERSION three;",
  ]) {
    assert.equal(format(sql), sql);
  }
  assert.equal(
    format("create extension if not exists Citext with version E'1' schema \"tools\""),
    "CREATE EXTENSION IF NOT EXISTS citext WITH VERSION '1' SCHEMA tools;",
  );
});

test("FROM, repeated clauses, qualified names and a declared CASCADE are rejected by name", () => {
  const cascade =
    /CASCADE is not supported in a declaration: declare each required extension with its own DECLARE EXTERNAL EXTENSION/;
  const redundant = /conflicting or redundant options/;
  for (const [sql, message] of [
    ["CREATE EXTENSION citext CASCADE CASCADE", redundant],
    ["DECLARE EXTERNAL EXTENSION citext SCHEMA x CASCADE", cascade],
    ["CREATE EXTENSION citext FROM unpackaged", /FROM old_version is not supported yet/],
    ["CREATE EXTENSION citext SCHEMA a SCHEMA b", redundant],
    ["CREATE EXTENSION citext VERSION '1' SCHEMA a VERSION '2'", redundant],
    ["DECLARE EXTERNAL EXTENSION citext SCHEMA a SCHEMA b", redundant],
    ["DECLARE EXTERNAL EXTENSION citext SCHEMA a VERSION '1' VERSION '2'", redundant],
    ["CREATE EXTENSION public.citext", /a qualified extension name is not supported/],
    ["CREATE EXTENSION citext SCHEMA a.b", /a qualified schema name is not supported/],
    ["DECLARE EXTERNAL EXTENSION citext", /SCHEMA/],
    ["DECLARE EXTERNAL EXTENSION citext VERSION '1' SCHEMA a", /SCHEMA/],
    ["DECLARE EXTERNAL EXTENSION IF NOT EXISTS citext SCHEMA a", /IF NOT EXISTS/],
    ["CREATE EXTENSION uuid-ossp", /";" between statements/],
  ] as const) {
    assert.match(failureOf(sql), message, sql);
  }
});

test("declarations map to managed and external extensions, in public without SCHEMA", () => {
  const model = modelOf(`CREATE SCHEMA tools;
    CREATE EXTENSION "uuid-ossp";
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp" SCHEMA public;
    CREATE EXTENSION hstore VERSION "1.8" SCHEMA tools;
    DECLARE EXTERNAL EXTENSION citext SCHEMA extensions VERSION '1.6'`);
  assert.deepEqual(model.extensions, [
    defaultEntry,
    { name: "uuid-ossp", schema: "public" },
    { name: "hstore", schema: "tools", version: "1.8" },
  ]);
  assert.deepEqual(model.externals, {
    extensions: [{ name: "citext", schema: "extensions", version: "1.6" }],
  });
  const empty = modelOf("CREATE TABLE t (a integer)");
  assert.deepEqual(empty.extensions, [defaultEntry]);
  assert.equal(empty.externals, undefined);
});

test("declaration diagnostics are located at the extension name", () => {
  for (const [sql, code, name, message] of [
    [
      "CREATE EXTENSION plpgsql",
      "DuplicateExtension",
      "plpgsql",
      /^CREATE EXTENSION plpgsql: extension "plpgsql" already exists$/,
    ],
    [
      "CREATE EXTENSION IF NOT EXISTS plpgsql VERSION '1.1'",
      "IgnoredIfNotExists",
      "plpgsql",
      /would be skipped/,
    ],
    [
      "DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql SCHEMA public",
      "IncompatibleChange",
      "plpgsql",
      /^CREATE EXTENSION plpgsql: extension "plpgsql" must be installed in schema "pg_catalog"$/,
    ],
    [
      "CREATE EXTENSION citext SCHEMA tools; CREATE SCHEMA tools",
      "UndeclaredNamespace",
      "citext",
      /which no earlier CREATE SCHEMA declares; declare an extension that another tool installs with DECLARE EXTERNAL EXTENSION$/,
    ],
    [
      "DECLARE EXTERNAL EXTENSION citext SCHEMA public",
      "ExternalInManagedNamespace",
      "citext",
      /^External extension citext is in managed schema public; declare it with CREATE EXTENSION$/,
    ],
    ["CREATE EXTENSION citext; CREATE EXTENSION citext", "DuplicateExtension", "citext", /citext/],
    [
      "CREATE EXTENSION citext; DECLARE EXTERNAL EXTENSION citext SCHEMA x",
      "DuplicateExtension",
      "citext",
      /both managed and external/,
    ],
    [
      "CREATE EXTENSION citext; CREATE EXTENSION IF NOT EXISTS citext VERSION '1.6'",
      "IgnoredIfNotExists",
      "citext",
      /would be skipped/,
    ],
  ] as const) {
    const found = diagnosticsOf(sql);
    assert.deepEqual(
      found.map((item) => [item.code, item.table.name]),
      [[code, name]],
      sql,
    );
    assert.match(found[0]!.message, message);
  }
  // The file of an unknown extension still parses and formats.
  assert.equal(format("CREATE EXTENSION postgis"), "CREATE EXTENSION postgis;");
});

const entry = (name: string, requires: readonly string[] = []): ExtensionEntry => ({
  accessMethods: [],
  casts: [],
  comment: name,
  defaultVersion: "1.0",
  foreignDataWrappers: [],
  functions: [],
  initialAccess: [],
  languages: [],
  name,
  operatorClasses: [],
  operatorFamilies: [],
  operators: [],
  relations: [],
  relocatable: true,
  requires,
  textSearch: [],
  trusted: true,
  types: [],
});

// No catalog extension requires another one (P1), so the rule is checked with its own entries.
const dependent = new Map([
  ["cube", entry("cube")],
  ["earthdistance", entry("earthdistance", ["cube"])],
  ["aaa", entry("aaa", ["earthdistance"])],
]);

test("a required extension that no statement declares is reported", () => {
  const earthdistance = { name: "earthdistance", schema: "public" };
  assert.deepEqual(
    requirementProblems([earthdistance], (name) => dependent.get(name)),
    [
      {
        code: "ExtensionRequirementMissing",
        extension: earthdistance,
        message:
          "Extension earthdistance requires extension cube; declare it with CREATE EXTENSION cube",
      },
    ],
  );
  assert.deepEqual(
    requirementProblems([earthdistance, { name: "cube", schema: "x" }], (name) =>
      dependent.get(name),
    ),
    [],
  );
});

test("the canonical order is by requirement, then by name", () => {
  assert.deepEqual(
    orderExtensions(
      ["zzz", "aaa", "earthdistance", "bbb", "cube"].map((name) => ({ name })),
      (name) => dependent.get(name),
    ).map((item) => item.name),
    ["cube", "earthdistance", "aaa", "bbb", "zzz"],
  );
});

test("the first declaration position of each extension is exposed", () => {
  assert.deepEqual(
    [
      ...extensionPositions(
        parse(`CREATE SCHEMA a; CREATE EXTENSION citext;
          DECLARE EXTERNAL EXTENSION hstore SCHEMA x; CREATE EXTENSION IF NOT EXISTS citext`),
      ),
    ],
    [
      ["citext", 1],
      ["hstore", 2],
    ],
  );
});

const fixture = readFileSync(
  new URL("./fixtures/schema/valid-external/extensions.sql", import.meta.url),
  "utf8",
);

test("a JSON-restored model is written in canonical form and order, and reads back", () => {
  const model = modelOf(`${fixture}
    DECLARE EXTERNAL TABLE auth.users (id uuid)`);
  const text = written(model);
  assert.equal(
    text,
    `CREATE SCHEMA tools;
CREATE EXTENSION hstore SCHEMA tools VERSION '1.8';
CREATE EXTENSION pg_trgm SCHEMA public;
CREATE EXTENSION pgcrypto SCHEMA tools;
CREATE EXTENSION "uuid-ossp" SCHEMA public;
DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;
DECLARE EXTERNAL TABLE auth.users (
  id UUID
);
CREATE TABLE public.notes (
  id INTEGER PRIMARY KEY,
  body TEXT
);`,
  );
  const again = modelOf(text);
  assert.deepEqual(Effect.runSync(diffDatabases(model, again)).changes, []);
  assert.equal(written(again), text);
  const byName = (list: DatabaseSchema["extensions"]) => orderExtensions(list ?? []);
  assert.deepEqual(byName(again.extensions), byName(model.extensions));
  assert.deepEqual(again.externals, model.externals);
});

test("values that PostgreSQL cannot write are refused", () => {
  const base = modelOf("");
  for (const extensions of [
    [{ name: "citext" }],
    [{ name: "citext", schema: "public", version: 1 }],
    [{ extra: true, name: "citext", schema: "public" }],
  ]) {
    const result = Effect.runSync(
      Effect.result(fromDatabaseSchema({ ...base, extensions } as unknown as DatabaseSchema)),
    );
    assert.ok(Result.isFailure(result) && result.failure instanceof EncodeError);
  }
});

test("the canonical form keeps managed extensions and drops external ones", () => {
  const canonical = Effect.runSync(
    canonicalDatabaseSchema(
      modelOf(`CREATE EXTENSION pg_trgm; CREATE EXTENSION citext;
        DECLARE EXTERNAL EXTENSION hstore SCHEMA x`),
    ),
  );
  assert.deepEqual(
    canonical.extensions?.map((item) => item.name),
    ["citext", "pg_trgm", "plpgsql"],
  );
  assert.equal(canonical.externals, undefined);
});

test("CASCADE is a flag of CREATE EXTENSION, written last", () => {
  assert.equal(
    format("create extension citext cascade schema tools"),
    "CREATE EXTENSION citext SCHEMA tools CASCADE;",
  );
  assert.deepEqual(parse("CREATE EXTENSION citext CASCADE")[0], {
    _tag: "CreateExtension",
    cascade: true,
    ifNotExists: false,
    name: "citext",
  });
});

test("extensions the catalog does not list are accepted and recorded", () => {
  const model = modelOf(`CREATE SCHEMA tools; CREATE EXTENSION postgis SCHEMA tools VERSION '3.4';
    DECLARE EXTERNAL EXTENSION supabase_vault SCHEMA vault`);
  assert.deepEqual(model.extensions, [
    defaultEntry,
    { name: "postgis", schema: "tools", version: "3.4" },
  ]);
  assert.deepEqual(model.externals?.extensions, [{ name: "supabase_vault", schema: "vault" }]);
});

test("CREATE EXTENSION … CASCADE declares the required extensions in the same schema", () => {
  // No catalog extension requires another one (P1), so the closure is checked with its own entries.
  assert.deepEqual(
    requiredExtensions("aaa", (name) => dependent.get(name)),
    ["cube", "earthdistance"],
  );
  // CASCADE adds nothing for an extension that requires nothing, nor for one the catalog does not list.
  assert.deepEqual(modelOf("CREATE EXTENSION citext CASCADE").extensions, [
    defaultEntry,
    { name: "citext", schema: "public" },
  ]);
  assert.deepEqual(modelOf("CREATE EXTENSION postgis CASCADE").extensions, [
    defaultEntry,
    { name: "postgis", schema: "public" },
  ]);
});

// ADR 0061 Decision 13.4: `plpgsql` is present by default, like `public`.

const fn = "CREATE FUNCTION f() RETURNS integer LANGUAGE plpgsql AS 'BEGIN RETURN 1; END';";

test("plpgsql is present by default and IF NOT EXISTS has no effect", () => {
  assert.deepEqual(modelOf("").extensions, [defaultEntry]);
  assert.deepEqual(modelOf("CREATE EXTENSION IF NOT EXISTS plpgsql").extensions, [defaultEntry]);
  assert.deepEqual(modelOf("CREATE EXTENSION IF NOT EXISTS plpgsql SCHEMA pg_catalog").extensions, [
    defaultEntry,
  ]);
});

test("DROP EXTENSION plpgsql removes the entry and CREATE EXTENSION restores it", () => {
  assert.equal(modelOf("DROP EXTENSION plpgsql").extensions, undefined);
  assert.deepEqual(modelOf("DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql").extensions, [
    defaultEntry,
  ]);
  assert.deepEqual(
    modelOf("DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql SCHEMA pg_catalog").extensions,
    [defaultEntry],
  );
  assert.deepEqual(
    diagnosticsOf("DROP EXTENSION plpgsql; DROP EXTENSION plpgsql")[0]?.code,
    "UndeclaredExtension",
  );
});

test("DROP EXTENSION plpgsql with a plpgsql routine needs CASCADE", () => {
  const [refused] = diagnosticsOf(`${fn} DROP EXTENSION plpgsql`);
  assert.equal(refused?.code, "DependentObject");
  assert.match(refused!.message, /function f\(\) depends on language plpgsql/);
  const model = modelOf(`${fn} DROP EXTENSION plpgsql CASCADE`);
  assert.equal(model.extensions, undefined);
  assert.equal(model.functions, undefined);
  const procedure = "CREATE PROCEDURE p() LANGUAGE plpgsql AS 'BEGIN END';";
  assert.equal(diagnosticsOf(`${procedure} DROP EXTENSION plpgsql`)[0]?.code, "DependentObject");
  assert.match(
    diagnosticsOf(`${procedure} DROP EXTENSION plpgsql`)[0]!.message,
    /function p\(\) depends on language plpgsql/,
  );
  assert.match(
    diagnosticsOf(
      "CREATE SCHEMA s; CREATE FUNCTION s.f() RETURNS void LANGUAGE plpgsql AS 'BEGIN END'; DROP EXTENSION plpgsql",
    )[0]!.message,
    /function s\.f\(\) depends on language plpgsql/,
  );
});

test("without plpgsql, a plpgsql routine and DEPENDS ON EXTENSION plpgsql are refused", () => {
  for (const sql of [
    `DROP EXTENSION plpgsql; ${fn}`,
    "DROP EXTENSION plpgsql; CREATE PROCEDURE p() LANGUAGE plpgsql AS 'BEGIN END'",
    "DROP EXTENSION plpgsql; CREATE OR REPLACE FUNCTION f() RETURNS integer LANGUAGE plpgsql AS 'BEGIN RETURN 1; END'",
  ]) {
    const [found, ...more] = diagnosticsOf(sql);
    assert.equal(found?.code, "UndeclaredExtension", sql);
    assert.equal(more.length, 0, sql);
    assert.match(
      found!.message,
      /language "plpgsql" does not exist \(hint: Use CREATE EXTENSION to load the language into the database\.\)$/,
    );
  }
  const [depends] = diagnosticsOf(
    "DROP EXTENSION plpgsql; CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'select 1'; ALTER FUNCTION f() DEPENDS ON EXTENSION plpgsql",
  );
  assert.equal(depends?.code, "UndeclaredExtension");
  assert.match(depends!.message, /extension "plpgsql" does not exist/);
  // Other language names stay as written, and the extension restores the language.
  assert.ok(modelOf(`DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql; ${fn}`).functions);
});

test("a model without plpgsql is written with DROP EXTENSION plpgsql and reads back", () => {
  for (const sql of [
    "DROP EXTENSION plpgsql",
    "DROP EXTENSION plpgsql; CREATE EXTENSION citext",
    "COMMENT ON EXTENSION plpgsql IS 'procedural'",
  ]) {
    const model = modelOf(sql);
    const text = written(model);
    assert.equal(text.startsWith("DROP EXTENSION plpgsql;") || sql.startsWith("COMMENT"), true);
    const again = modelOf(text);
    assert.deepEqual(again.extensions, model.extensions, sql);
    assert.equal(written(again), text);
  }
  assert.equal(written(modelOf("")), "");
});

test("plpgsql is not relocatable and always in pg_catalog", () => {
  assert.deepEqual(modelOf("ALTER EXTENSION plpgsql SET SCHEMA pg_catalog").extensions, [
    defaultEntry,
  ]);
  assert.match(
    diagnosticsOf("CREATE SCHEMA s; ALTER EXTENSION plpgsql SET SCHEMA s")[0]!.message,
    /extension "plpgsql" does not support SET SCHEMA/,
  );
});

// ADR 0073 Decision 15.3: extensions whose control file fixes the schema.

test("a procedural language extension is recorded without schema, in pg_catalog", () => {
  assert.deepEqual(modelOf("CREATE EXTENSION plperl").extensions, [
    defaultEntry,
    { name: "plperl" },
  ]);
  assert.deepEqual(modelOf("CREATE EXTENSION plperl SCHEMA pg_catalog").extensions, [
    defaultEntry,
    { name: "plperl" },
  ]);
  assert.deepEqual(modelOf("DECLARE EXTERNAL EXTENSION pltcl").externals?.extensions, [
    { name: "pltcl" },
  ]);
  for (const call of [
    "plperl_validator(1::oid)::text",
    "pg_catalog.plperl_validator(1::oid)::text",
  ]) {
    assert.deepEqual(diagnosticsOfView(call), [], call);
  }
  assert.match(
    diagnosticsOfView("plperl_validator(1::oid)::text", "").map((item) => item.message)[0] ?? "",
    /plperl_validator/,
  );
});

const diagnosticsOfView = (call: string, extension = "CREATE EXTENSION plperl;") => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(parse(`${extension} CREATE VIEW v AS SELECT ${call} AS x`))),
  );
  return Result.isFailure(result) && result.failure instanceof SchemaDiffError
    ? result.failure.diagnostics
    : [];
};

test("SCHEMA naming another schema is refused for a fixed-schema extension", () => {
  const [refused] = diagnosticsOf("CREATE EXTENSION plperl SCHEMA public");
  assert.equal(refused?.code, "IncompatibleChange");
  assert.match(
    refused!.message,
    /^CREATE EXTENSION plperl: extension "plperl" must be installed in schema "pg_catalog"$/,
  );
  // With CASCADE, PostgreSQL ignores the schema of an extension that fixes it (checked natively).
  assert.deepEqual(modelOf("CREATE EXTENSION plperl SCHEMA public CASCADE").extensions, [
    defaultEntry,
    { name: "plperl" },
  ]);
  assert.deepEqual(
    modelOf("DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql SCHEMA public CASCADE").extensions,
    [defaultEntry],
  );
});

test("SET SCHEMA of a fixed-schema extension does nothing in pg_catalog and is refused elsewhere", () => {
  assert.deepEqual(
    modelOf("CREATE EXTENSION plperl; ALTER EXTENSION plperl SET SCHEMA pg_catalog").extensions,
    [defaultEntry, { name: "plperl" }],
  );
  assert.match(
    diagnosticsOf("CREATE EXTENSION plperl; ALTER EXTENSION plperl SET SCHEMA public")[0]!.message,
    /extension "plperl" does not support SET SCHEMA/,
  );
});

test("a fixed-schema extension is generated without SCHEMA and round-trips", () => {
  const model = modelOf("CREATE EXTENSION plperl; DECLARE EXTERNAL EXTENSION pltcl");
  const sql = written(model);
  assert.match(sql, /^CREATE EXTENSION plperl;$/m);
  assert.match(sql, /^DECLARE EXTERNAL EXTENSION pltcl;$/m);
  assert.doesNotMatch(sql, /SCHEMA/);
  assert.deepEqual(modelOf(sql), model);
  assert.equal(format("DECLARE EXTERNAL EXTENSION plperl"), "DECLARE EXTERNAL EXTENSION plperl;");
  assert.match(failureOf("DECLARE EXTERNAL EXTENSION citext"), /SCHEMA/);
});
