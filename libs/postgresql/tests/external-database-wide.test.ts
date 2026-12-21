// ADR 0073 Decision 17.2: DECLARE EXTERNAL PUBLICATION, FOREIGN DATA WRAPPER and SERVER: syntax,
// replay, refused targets, uses, seeded externals and write-back. Native: the
// `valid-external-foreign-data` fixture in native.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseSchema, ExternalUse } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { languageService } from "../src/language-service.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const parseFailure = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};

const diagnosticsOf = (
  sql: string,
  externals?: DatabaseExternals,
): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(schemaDocument.decode(sql), (items) =>
        toDatabaseSchema(items, "after", externals === undefined ? {} : { externals }),
      ),
    ),
  );
  if (Result.isSuccess(result)) {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};

const base = `DECLARE EXTERNAL PUBLICATION supabase_realtime;
DECLARE EXTERNAL FOREIGN DATA WRAPPER postgres_fdw_x;
DECLARE EXTERNAL SERVER remote;
`;

test("the three declarations keep their written form and format as a fixed point", () => {
  for (const [sql, expected] of [
    [
      "DECLARE EXTERNAL PUBLICATION supabase_realtime",
      "DECLARE EXTERNAL PUBLICATION supabase_realtime;",
    ],
    ['declare external publication "Mixed Name"', 'DECLARE EXTERNAL PUBLICATION "Mixed Name";'],
    ["DECLARE EXTERNAL FOREIGN DATA WRAPPER w", "DECLARE EXTERNAL FOREIGN DATA WRAPPER w;"],
    ["declare external foreign  data\nwrapper W", "DECLARE EXTERNAL FOREIGN DATA WRAPPER w;"],
    ["DECLARE EXTERNAL SERVER s", "DECLARE EXTERNAL SERVER s;"],
  ] as const) {
    const once = format(sql);
    assert.equal(once, expected);
    assert.equal(format(once), once);
    assert.deepEqual(parse(once), parse(sql));
  }
  assert.deepEqual(parse("DECLARE EXTERNAL SERVER S"), [
    { _tag: "DeclareExternalServer", name: "s" },
  ]);
});

test("every clause a declaration cannot carry is rejected by name", () => {
  const rejected: readonly [string, string][] = [
    ["DECLARE EXTERNAL PUBLICATION IF NOT EXISTS p", "IF NOT EXISTS"],
    ["DECLARE EXTERNAL PUBLICATION p FOR ALL TABLES", "FOR …"],
    ["DECLARE EXTERNAL PUBLICATION p FOR TABLE t", "FOR …"],
    ["DECLARE EXTERNAL PUBLICATION p WITH (publish = 'insert')", "WITH (…)"],
    ["DECLARE EXTERNAL FOREIGN DATA WRAPPER IF NOT EXISTS w", "IF NOT EXISTS"],
    ["DECLARE EXTERNAL FOREIGN DATA WRAPPER w HANDLER h", "HANDLER"],
    ["DECLARE EXTERNAL FOREIGN DATA WRAPPER w NO HANDLER", "NO HANDLER"],
    ["DECLARE EXTERNAL FOREIGN DATA WRAPPER w VALIDATOR v", "VALIDATOR"],
    ["DECLARE EXTERNAL FOREIGN DATA WRAPPER w NO VALIDATOR", "NO VALIDATOR"],
    ["DECLARE EXTERNAL FOREIGN DATA WRAPPER w OPTIONS (a 'b')", "OPTIONS"],
    ["DECLARE EXTERNAL SERVER IF NOT EXISTS s", "IF NOT EXISTS"],
    ["DECLARE EXTERNAL SERVER s TYPE 'x'", "TYPE"],
    ["DECLARE EXTERNAL SERVER s VERSION '1'", "VERSION"],
    ["DECLARE EXTERNAL SERVER s FOREIGN DATA WRAPPER w", "FOREIGN DATA WRAPPER"],
    ["DECLARE EXTERNAL SERVER s OPTIONS (a 'b')", "OPTIONS"],
  ];
  for (const [sql, what] of rejected) {
    assert.match(
      parseFailure(sql),
      new RegExp(
        `${what.replaceAll(/[()…]/gu, (c) => `\\${c}`)} in an external declaration is not supported yet`,
      ),
      sql,
    );
  }
  assert.match(
    parseFailure("DECLARE EXTERNAL FOREIGN TABLE t"),
    /DECLARE EXTERNAL FOREIGN TABLE is not supported yet/u,
  );
  assert.match(
    parseFailure("DECLARE EXTERNAL SUBSCRIPTION s"),
    /DECLARE EXTERNAL SUBSCRIPTION is not supported yet/u,
  );
});

test("declarations enter the model's externals, in the order they are written back", () => {
  const model = modelOf(`${base}DECLARE EXTERNAL SERVER another;`);
  assert.deepEqual(model.externals?.publications, [{ definition: {}, name: "supabase_realtime" }]);
  assert.deepEqual(model.externals?.foreignData, [
    { definition: {}, kind: "foreignDataWrapper", name: "postgres_fdw_x" },
    { definition: {}, kind: "server", name: "remote" },
    { definition: {}, kind: "server", name: "another" },
  ]);
});

test("write-back puts wrappers, then servers, then publications, by name, and round trips", () => {
  const model = modelOf(`DECLARE EXTERNAL PUBLICATION b;
DECLARE EXTERNAL PUBLICATION a;
DECLARE EXTERNAL SERVER z;
DECLARE EXTERNAL SERVER y;
DECLARE EXTERNAL FOREIGN DATA WRAPPER w2;
DECLARE EXTERNAL FOREIGN DATA WRAPPER w1;`);
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
      schemaDocument.encode(statements),
    ),
  );
  assert.ok(
    written.includes(`DECLARE EXTERNAL FOREIGN DATA WRAPPER w1;
DECLARE EXTERNAL FOREIGN DATA WRAPPER w2;
DECLARE EXTERNAL SERVER y;
DECLARE EXTERNAL SERVER z;
DECLARE EXTERNAL PUBLICATION a;
DECLARE EXTERNAL PUBLICATION b;`),
    written,
  );
  const again = modelOf(written);
  assert.deepEqual(again.externals?.publications?.map((item) => item.name).toSorted(), ["a", "b"]);
  assert.equal(again.externals?.foreignData?.length, 4);
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.equal(canonical.externals, undefined);
});

test("a declaration of a name that is too long is reported", () => {
  const long = "x".repeat(64);
  for (const sql of [
    `DECLARE EXTERNAL PUBLICATION ${long}`,
    `DECLARE EXTERNAL FOREIGN DATA WRAPPER ${long}`,
    `DECLARE EXTERNAL SERVER ${long}`,
  ]) {
    assert.equal(diagnosticsOf(sql)[0]![0], "NameTooLong", sql);
  }
});

test("two external declarations of one name are DuplicateExternal", () => {
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL SERVER s; DECLARE EXTERNAL SERVER s;").map(([code]) => code),
    ["DuplicateExternal"],
  );
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL PUBLICATION p; DECLARE EXTERNAL PUBLICATION p;").map(
      ([code]) => code,
    ),
    ["DuplicateExternal"],
  );
});

test("a managed object and an external of one name are duplicates in both orders", () => {
  assert.deepEqual(diagnosticsOf("DECLARE EXTERNAL PUBLICATION p; CREATE PUBLICATION p;"), [
    ["DuplicatePublication", 'CREATE PUBLICATION p: publication "p" already exists'],
  ]);
  assert.deepEqual(diagnosticsOf("CREATE PUBLICATION p; DECLARE EXTERNAL PUBLICATION p;"), [
    ["DuplicatePublication", 'DECLARE EXTERNAL PUBLICATION p: publication "p" already exists'],
  ]);
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL FOREIGN DATA WRAPPER w; CREATE FOREIGN DATA WRAPPER w;"),
    [
      [
        "DuplicateForeignDataWrapper",
        'CREATE FOREIGN DATA WRAPPER w: foreign-data wrapper "w" already exists',
      ],
    ],
  );
  assert.deepEqual(
    diagnosticsOf("CREATE FOREIGN DATA WRAPPER w; DECLARE EXTERNAL FOREIGN DATA WRAPPER w;"),
    [
      [
        "DuplicateForeignDataWrapper",
        'DECLARE EXTERNAL FOREIGN DATA WRAPPER w: foreign-data wrapper "w" already exists',
      ],
    ],
  );
  assert.deepEqual(
    diagnosticsOf(
      "CREATE FOREIGN DATA WRAPPER w; DECLARE EXTERNAL SERVER s; CREATE SERVER s FOREIGN DATA WRAPPER w;",
    ),
    [["DuplicateServer", 'CREATE SERVER s: server "s" already exists']],
  );
  assert.deepEqual(
    diagnosticsOf(
      "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; DECLARE EXTERNAL SERVER s;",
    ),
    [["DuplicateServer", 'DECLARE EXTERNAL SERVER s: server "s" already exists']],
  );
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL SERVER s; CREATE FOREIGN DATA WRAPPER w; CREATE SERVER IF NOT EXISTS s FOREIGN DATA WRAPPER w;",
    ).map(([code]) => code),
    ["IgnoredIfNotExists"],
  );
});

test("a wrapper that a declared catalog extension provides is a duplicate", () => {
  assert.deepEqual(
    diagnosticsOf(
      "CREATE EXTENSION postgres_fdw; DECLARE EXTERNAL FOREIGN DATA WRAPPER postgres_fdw;",
    ),
    [
      [
        "DuplicateForeignDataWrapper",
        'DECLARE EXTERNAL FOREIGN DATA WRAPPER postgres_fdw: foreign-data wrapper "postgres_fdw" already exists',
      ],
    ],
  );
});

test("a foreign table and a user mapping on an external server are managed", () => {
  const model =
    modelOf(`${base}CREATE FOREIGN TABLE ft (id integer) SERVER remote OPTIONS (table_name 'x');
CREATE USER MAPPING FOR CURRENT_USER SERVER remote OPTIONS (user 'u');
ALTER USER MAPPING FOR CURRENT_USER SERVER remote OPTIONS (SET user 'v');`);
  assert.equal(model.tables.length, 1);
  assert.equal(model.foreignData?.length, 1);
  assert.equal(model.foreignData?.[0]?.kind, "userMapping");
  assert.deepEqual(diagnosticsOf("CREATE FOREIGN TABLE ft (id integer) SERVER missing;"), [
    ["UndeclaredServer", 'CREATE FOREIGN TABLE public.ft: server "missing" does not exist'],
  ]);
});

test("a server on an external wrapper and the names IMPORT FOREIGN SCHEMA checks resolve", () => {
  const model = modelOf(
    "DECLARE EXTERNAL FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (host 'h');",
  );
  assert.equal(model.foreignData?.[0]?.kind, "server");
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL SERVER s; CREATE SCHEMA app; IMPORT FOREIGN SCHEMA remote FROM SERVER s INTO app;",
    ).map(([code]) => code),
    ["OpaqueStatement"],
  );
});

test("every statement that targets an external is refused", () => {
  const refused = (sql: string, code: string, message: string) =>
    assert.deepEqual(diagnosticsOf(`${base}${sql}`), [[code, message]], sql);
  const owned = (verb: string, noun: string, name: string) =>
    `${verb}: ${noun} "${name}" is external, which another tool owns`;
  for (const [sql, verb] of [
    ["ALTER PUBLICATION supabase_realtime OWNER TO u;", "ALTER PUBLICATION supabase_realtime"],
    [
      "ALTER PUBLICATION supabase_realtime SET (publish = 'insert');",
      "ALTER PUBLICATION supabase_realtime",
    ],
    [
      "ALTER PUBLICATION supabase_realtime RENAME TO q;",
      "ALTER PUBLICATION supabase_realtime RENAME TO q",
    ],
    [
      "ALTER PUBLICATION supabase_realtime ADD TABLES IN SCHEMA public;",
      "ALTER PUBLICATION supabase_realtime",
    ],
  ] as const) {
    refused(sql, "UndeclaredPublication", owned(verb, "publication", "supabase_realtime"));
  }
  for (const sql of [
    "DROP PUBLICATION supabase_realtime;",
    "DROP PUBLICATION IF EXISTS supabase_realtime;",
  ]) {
    refused(
      sql,
      "UndeclaredPublication",
      owned("DROP PUBLICATION supabase_realtime", "publication", "supabase_realtime"),
    );
  }
  for (const [sql, verb] of [
    [
      "ALTER FOREIGN DATA WRAPPER postgres_fdw_x OWNER TO u;",
      "ALTER FOREIGN DATA WRAPPER postgres_fdw_x OWNER TO",
    ],
    [
      "ALTER FOREIGN DATA WRAPPER postgres_fdw_x OPTIONS (ADD a 'b');",
      "ALTER FOREIGN DATA WRAPPER postgres_fdw_x",
    ],
    [
      "ALTER FOREIGN DATA WRAPPER postgres_fdw_x RENAME TO q;",
      "ALTER FOREIGN DATA WRAPPER postgres_fdw_x RENAME TO q",
    ],
    ["DROP FOREIGN DATA WRAPPER postgres_fdw_x;", "DROP FOREIGN DATA WRAPPER postgres_fdw_x"],
    [
      "DROP FOREIGN DATA WRAPPER IF EXISTS postgres_fdw_x;",
      "DROP FOREIGN DATA WRAPPER postgres_fdw_x",
    ],
  ] as const) {
    refused(
      sql,
      "UndeclaredForeignDataWrapper",
      owned(verb, "foreign-data wrapper", "postgres_fdw_x"),
    );
  }
  for (const [sql, verb] of [
    ["ALTER SERVER remote OWNER TO u;", "ALTER SERVER remote OWNER TO"],
    ["ALTER SERVER remote VERSION '2';", "ALTER SERVER remote"],
    ["ALTER SERVER remote RENAME TO q;", "ALTER SERVER remote RENAME TO q"],
    ["DROP SERVER remote;", "DROP SERVER remote"],
    ["DROP SERVER IF EXISTS remote;", "DROP SERVER remote"],
  ] as const) {
    refused(sql, "UndeclaredServer", owned(verb, "server", "remote"));
  }
});

test("a rename onto an external name is a duplicate", () => {
  assert.deepEqual(
    diagnosticsOf(
      `${base}CREATE PUBLICATION mine; ALTER PUBLICATION mine RENAME TO supabase_realtime;`,
    ).map(([code]) => code),
    ["DuplicatePublication"],
  );
  assert.deepEqual(
    diagnosticsOf(
      `${base}CREATE FOREIGN DATA WRAPPER mine; ALTER FOREIGN DATA WRAPPER mine RENAME TO postgres_fdw_x;`,
    ).map(([code]) => code),
    ["DuplicateForeignDataWrapper"],
  );
  assert.deepEqual(
    diagnosticsOf(
      `${base}CREATE FOREIGN DATA WRAPPER mine; CREATE SERVER s FOREIGN DATA WRAPPER mine; ALTER SERVER s RENAME TO remote;`,
    ).map(([code]) => code),
    ["DuplicateServer"],
  );
});

test("COMMENT ON and SECURITY LABEL ON an external are ExternalObjectComment", () => {
  for (const [target, noun, name] of [
    ["PUBLICATION supabase_realtime", "publication", "supabase_realtime"],
    ["FOREIGN DATA WRAPPER postgres_fdw_x", "foreign-data wrapper", "postgres_fdw_x"],
    ["SERVER remote", "server", "remote"],
  ] as const) {
    const [code, message] = diagnosticsOf(`${base}COMMENT ON ${target} IS 'x';`)[0]!;
    assert.equal(code, "ExternalObjectComment");
    assert.match(
      message!,
      new RegExp(`${noun} ${name} is external; its comment belongs to the tool`, "u"),
    );
  }
  // PostgreSQL labels publications, not wrappers or servers.
  const label = diagnosticsOf(`${base}SECURITY LABEL ON PUBLICATION supabase_realtime IS 'x';`)[0]!;
  assert.equal(label[0], "ExternalObjectComment");
  assert.match(label[1], /^SECURITY LABEL ON PUBLICATION supabase_realtime: /u);
});

test("ALTER EXTENSION ADD and DROP of an external wrapper or server is refused", () => {
  for (const [member, code, noun, name] of [
    [
      "FOREIGN DATA WRAPPER postgres_fdw_x",
      "UndeclaredForeignDataWrapper",
      "foreign data wrapper",
      "postgres_fdw_x",
    ],
    ["SERVER remote", "UndeclaredServer", "server", "remote"],
  ] as const) {
    for (const action of ["ADD", "DROP"]) {
      const found = diagnosticsOf(
        `${base}CREATE SCHEMA ext; CREATE EXTENSION citext SCHEMA ext; ALTER EXTENSION citext ${action} ${member};`,
      );
      assert.equal(found[0]![0], code);
      assert.match(
        found[0]![1]!,
        new RegExp(
          `${noun} "${name}" is external, which another tool owns, so it cannot be a member`,
          "u",
        ),
      );
    }
  }
});

const usesOf = (sql: string, externals?: DatabaseExternals) => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(sql), "after", {
      ...(externals === undefined ? {} : { externals }),
      onExternalUse: (use) => uses.push(use),
    }),
  );
  return uses.map((use) => [use.statement, use.externals]);
};

test("a reference to an external server or wrapper is reported as a use", () => {
  const server: DatabaseExternals = {
    foreignData: [{ definition: {}, kind: "server", name: "remote" }],
  };
  const wrapper: DatabaseExternals = {
    foreignData: [{ definition: {}, kind: "foreignDataWrapper", name: "postgres_fdw_x" }],
  };
  assert.deepEqual(
    usesOf(`${base}CREATE FOREIGN TABLE ft (id integer) SERVER remote;
CREATE USER MAPPING FOR CURRENT_USER SERVER remote;
CREATE SERVER mine FOREIGN DATA WRAPPER postgres_fdw_x;`),
    [
      [3, server],
      [4, server],
      [5, wrapper],
    ],
  );
});

test("seeded externals include them and resolve the references", () => {
  const seed = modelOf(base).externals!;
  const sql = `CREATE FOREIGN TABLE ft (id integer) SERVER remote;
CREATE SERVER mine FOREIGN DATA WRAPPER postgres_fdw_x;`;
  const model = Effect.runSync(
    Effect.flatMap(schemaDocument.decode(sql), (items) =>
      toDatabaseSchema(items, "after", { externals: seed }),
    ),
  );
  assert.equal(model.tables.length, 1);
  assert.equal(model.foreignData?.length, 1);
  assert.deepEqual(model.externals?.publications, seed.publications);
  assert.deepEqual(model.externals?.foreignData, seed.foreignData);
  assert.deepEqual(
    diagnosticsOf("ALTER SERVER remote OWNER TO u;", seed).map(([code]) => code),
    ["UndeclaredServer"],
  );
  assert.deepEqual(
    diagnosticsOf("CREATE PUBLICATION supabase_realtime;", seed).map(([code]) => code),
    ["DuplicatePublication"],
  );
  // A managed object of the seeded name hides the seeded external, as for extensions.
  const declared: DatabaseSchema = Effect.runSync(
    Effect.flatMap(schemaDocument.decode("DECLARE EXTERNAL SERVER remote;"), (items) =>
      toDatabaseSchema(items, "after", { externals: seed }),
    ),
  );
  assert.deepEqual(
    declared.externals?.foreignData?.filter((item) => item.name === "remote").length,
    1,
  );
});

test("the language service accepts the declarations", () => {
  const analysis = languageService.analyze(
    `${base}CREATE FOREIGN TABLE ft (id integer) SERVER remote;`,
  );
  assert.deepEqual(analysis.diagnostics, []);
});
