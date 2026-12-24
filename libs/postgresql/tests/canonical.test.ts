// The canonical model and the physical constraint set of ADR 0004 (Decisions 1 and 5): placement,
// order and `Null` erasure, implied NOT NULL, identity defaults, comparison modulo renames and
// stability under JSON restoration.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  MigrationPlanError,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import {
  applyRenames,
  physicalConstraints,
  renameExpression,
  sameDefinition,
  sameIndexDefinition,
} from "../src/migration/canonical.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const convert = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const canonical = (model: DatabaseSchema): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(model));

const canonicalOf = (sql: string): DatabaseSchema => canonical(convert(sql));

const publicNamespace = {
  identity: { name: "public" },
  name: "public",
  options: { "postgresql:predefined": true },
};

test("placement, declaration order and Null markers are erased", () => {
  assert.deepEqual(
    canonicalOf(`CREATE TABLE p (id integer PRIMARY KEY);
      CREATE TABLE t (a integer PRIMARY KEY, b text NULL UNIQUE CHECK (b <> ''),
        c integer REFERENCES p, d integer NULL)`),
    canonicalOf(`CREATE TABLE t (a integer, b text, c integer, d integer,
        FOREIGN KEY (c) REFERENCES p (id), CHECK (b <> ''), PRIMARY KEY (a), UNIQUE (b));
      CREATE TABLE p (id integer, PRIMARY KEY (id))`),
  );
  assert.notDeepEqual(
    canonicalOf("CREATE TABLE t (a integer, b integer)"),
    canonicalOf("CREATE TABLE t (b integer, a integer)"),
  );
});

test("a top-level COLLATE of an index expression becomes the term's collation", () => {
  const terms = (text: string) =>
    canonicalOf(`CREATE TABLE t (a text, b text); ${text}`).tables[0]!.indexes![0]!.terms;
  assert.deepEqual(terms(`CREATE INDEX i ON t ((a COLLATE "C"), (lower(b) COLLATE "C") DESC)`), [
    { collation: "C", column: "a" },
    { collation: "C", expression: null, order: "DESC" },
  ]);
  // The term's own collation wins over the expression's.
  assert.deepEqual(terms(`CREATE INDEX i ON t ((a COLLATE "C") COLLATE "POSIX")`), [
    { collation: "POSIX", column: "a" },
  ]);
  assert.deepEqual(terms(`CREATE INDEX i ON t ((a || b COLLATE "C"))`), [{ expression: null }]);
});

test("the canonical shape keeps only the facts the catalog states", () => {
  assert.deepEqual(
    canonicalOf(`CREATE SCHEMA z; CREATE SCHEMA a;
      CREATE TABLE z.t (
        a integer PRIMARY KEY,
        b text COLLATE "C" DEFAULT 'x' CONSTRAINT b_check CHECK (b <> ''),
        c text COLLATE "default",
        d integer GENERATED ALWAYS AS (a * 2) STORED,
        e integer REFERENCES z.t ON DELETE CASCADE DEFERRABLE);
      CREATE INDEX y ON z.t (b DESC NULLS LAST, lower(c) COLLATE "C") WHERE a > 0;
      CREATE UNIQUE INDEX x ON z.t (a);
      CREATE VIEW a.v (n) AS SELECT a FROM z.t`),
    {
      extensions: [{ name: "plpgsql" }],
      namespaces: [
        { identity: { name: "a" }, name: "a", options: {} },
        publicNamespace,
        { identity: { name: "z" }, name: "z", options: {} },
      ],
      tables: [
        {
          columns: [
            {
              constraints: [{ kind: "NotNull", properties: {} }],
              dataType: { name: "integer" },
              key: "a",
              name: "a",
            },
            {
              constraints: [
                { kind: "Collate", properties: { collation: "C" } },
                { kind: "Default", properties: {} },
              ],
              dataType: { name: "text" },
              key: "b",
              name: "b",
            },
            { constraints: [], dataType: { name: "text" }, key: "c", name: "c" },
            {
              constraints: [{ kind: "Generated", properties: { storage: "STORED" } }],
              dataType: { name: "integer" },
              key: "d",
              name: "d",
            },
            { constraints: [], dataType: { name: "integer" }, key: "e", name: "e" },
          ],
          constraints: [
            { kind: "Check", properties: { name: "b_check" } },
            {
              kind: "ForeignKey",
              properties: {
                columns: ["e"],
                deferrable: true,
                name: "t_e_fkey",
                onDelete: "CASCADE",
                referencedColumns: ["a"],
                schema: "z",
                table: "t",
              },
            },
            { kind: "PrimaryKey", properties: { columns: ["a"], name: "t_pkey" } },
          ],
          identity: { name: "t", schema: "z" },
          indexes: [
            { key: "x", name: "x", terms: [{ column: "a" }], unique: true, where: null },
            {
              key: "y",
              name: "y",
              terms: [
                { column: "b", nulls: "LAST", order: "DESC" },
                { collation: "C", expression: null },
              ],
              unique: false,
              where: true,
            },
          ],
          name: "t",
          options: {},
        },
      ],
      views: [{ identity: { name: "v", schema: "a" }, name: "v", query: null }],
    },
  );
});

test("NOT NULL implied by a primary key or an identity column is explicit", () => {
  const [table] = canonicalOf(`CREATE TABLE t (a integer, b bigint GENERATED ALWAYS AS IDENTITY,
    c integer NOT NULL, d integer NULL, PRIMARY KEY (a))`).tables;
  assert.deepEqual(
    table!.columns.map((column) => column.constraints.map((item) => item.kind)),
    [["NotNull"], ["NotNull", "Identity"], ["NotNull"], []],
  );
});

test("identity options equal to the type's defaults are removed", () => {
  const [table] = canonicalOf(`CREATE TABLE t (
    a integer CONSTRAINT named GENERATED BY DEFAULT AS IDENTITY
      (START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE),
    b smallint GENERATED ALWAYS AS IDENTITY (INCREMENT -1 MINVALUE -32768 MAXVALUE -1 START -1),
    c bigint GENERATED ALWAYS AS IDENTITY (START 5 MAXVALUE 100 CACHE 20 CYCLE),
    d integer GENERATED ALWAYS AS IDENTITY (MINVALUE 10),
    e bigint GENERATED ALWAYS AS IDENTITY (INCREMENT -2 MAXVALUE -5 START -5))`).tables;
  assert.deepEqual(
    table!.columns.map((column) => column.constraints.find((item) => item.kind === "Identity")),
    [
      { kind: "Identity", properties: { generation: "BY DEFAULT" } },
      { kind: "Identity", properties: { generation: "ALWAYS", increment: "-1" } },
      {
        kind: "Identity",
        properties: { cache: "20", cycle: true, generation: "ALWAYS", maxValue: "100", start: "5" },
      },
      // The default start follows the declared minimum.
      { kind: "Identity", properties: { generation: "ALWAYS", minValue: "10" } },
      { kind: "Identity", properties: { generation: "ALWAYS", increment: "-2", maxValue: "-5" } },
    ],
  );
});

test("a foreign key without a resolvable primary key fails with MigrationPlanError", () => {
  const result = Effect.runSync(
    Effect.result(
      canonicalDatabaseSchema(
        convert("CREATE TABLE p (id integer); CREATE TABLE c (p integer REFERENCES p)"),
      ),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => [item.code, item.column]),
    [["UnresolvedReference", "p"]],
  );
  assert.match(result.failure.message, /has no primary key/);
});

test("values the subset cannot write fail with EncodeError", () => {
  const model = convert("CREATE TABLE t (a integer)");
  for (const invalid of [
    {
      ...model,
      triggers: [{ definition: null, identity: { name: "x" }, name: "x", target: { name: "t" } }],
    },
    { ...model, tables: [{ ...model.tables[0]!, options: { unknown: true } }] },
    { ...model, namespaces: [] },
  ] as DatabaseSchema[]) {
    const result = Effect.runSync(Effect.result(canonicalDatabaseSchema(invalid)));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "EncodeError");
  }
});

test("triggers are kept sorted by key, with WHEN reduced to its presence", () => {
  const triggers = canonicalOf(
    `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TABLE t (a integer);
     CREATE TRIGGER z BEFORE UPDATE OF a ON t FOR EACH ROW WHEN (new.a > 0) EXECUTE FUNCTION f();
     CREATE TRIGGER b AFTER INSERT ON t EXECUTE FUNCTION f();`,
  ).triggers!;
  assert.deepEqual(
    triggers.map((trigger) => {
      const definition = trigger.definition as Readonly<Record<string, unknown>>;
      return [trigger.name, trigger.scope, definition["columns"], definition["when"]];
    }),
    [
      ["b", "target", undefined, undefined],
      ["z", "target", ["a"], true],
    ],
  );
});

test("lossy canonical models are refused by fromDatabaseSchema", () => {
  for (const sql of [
    "CREATE TABLE t (a integer CHECK (a > 0))",
    "CREATE TABLE t (a integer DEFAULT 1)",
    "CREATE TABLE t (a integer); CREATE INDEX i ON t (a)",
    "CREATE VIEW v AS SELECT 1",
  ]) {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(canonicalOf(sql))));
    assert.ok(Result.isFailure(result), sql);
  }
});

// ---------------------------------------------------------------------------
// Comparison modulo renames.

const before = convert(`CREATE TABLE p (k integer PRIMARY KEY);
  CREATE TABLE t (a integer PRIMARY KEY, b integer CHECK (b > 0) CHECK (t.b > a),
    c integer UNIQUE REFERENCES t (a), d integer REFERENCES p, CONSTRAINT kept UNIQUE (b, c));
  CREATE INDEX i ON t (b, (lower(c::text))) WHERE public.t.b > 0`);
const after = convert(`CREATE TABLE q (key integer PRIMARY KEY);
  CREATE TABLE u (id integer PRIMARY KEY, x integer CHECK (x > 0) CHECK (u.x > id),
    c integer UNIQUE REFERENCES u (id), d integer REFERENCES q, CONSTRAINT kept UNIQUE (x, c));
  CREATE INDEX i ON u (x, (lower(c::text))) WHERE public.u.x > 0`);
const renames = {
  columns: new Map([
    [tableKey({ name: "p", schema: "public" }), new Map([["k", "key"]])],
    [
      tableKey({ name: "t", schema: "public" }),
      new Map([
        ["a", "id"],
        ["b", "x"],
      ]),
    ],
  ]),
  tables: new Map([
    [tableKey({ name: "p", schema: "public" }), { name: "q", schema: "public" }],
    [tableKey({ name: "t", schema: "public" }), { name: "u", schema: "public" }],
  ]),
};

const physical = (model: DatabaseSchema, index: number) =>
  Effect.runSync(physicalConstraints(model.tables[index]!, model));

test("renames rewrite columns, referenced tables and expressions, and rederive names", () => {
  const renamed = applyRenames(before, renames);
  assert.deepEqual(physical(renamed, 1), physical(after, 1));
  assert.deepEqual(
    physical(renamed, 1).map((item) => item.properties["name"]),
    ["kept", "u_c_fkey", "u_c_key", "u_check", "u_d_fkey", "u_pkey", "u_x_check"],
  );
  assert.deepEqual(renamed.tables[1]!.indexes, after.tables[1]!.indexes);
  assert.deepEqual(canonical(renamed), canonical(after));
});

test("definitions compare without names, and differ without the renames", () => {
  const original = physical(before, 1);
  const renamed = physical(applyRenames(before, renames), 1);
  const target = physical(after, 1);
  assert.ok(renamed.every((item, position) => sameDefinition(item, target[position]!)));
  const kept = (items: typeof original) =>
    items.find((item) => item.properties["name"] === "kept")!;
  assert.ok(!sameDefinition(kept(original), kept(target)));
  assert.ok(
    sameDefinition(
      { kind: "Check", properties: { expression: 1, name: "a" } },
      { kind: "Check", properties: { expression: 1, name: "b" } },
    ),
  );
  assert.ok(
    !sameDefinition(
      { kind: "Check", properties: { expression: 1, name: "a" } },
      { kind: "Check", properties: { expression: 2, name: "a" } },
    ),
  );
  const index = before.tables[1]!.indexes![0]!;
  const target_ = after.tables[1]!.indexes![0]!;
  assert.ok(!sameIndexDefinition(index, target_));
  assert.ok(sameIndexDefinition(applyRenames(before, renames).tables[1]!.indexes![0]!, target_));
  assert.ok(sameIndexDefinition(index, { ...index, key: "j", name: "j" }));
});

test("renameExpression leaves references to other tables unchanged", () => {
  const expression = {
    _tag: "BinaryExpression",
    left: { _tag: "ColumnReference", column: "a", table: "other" },
    operator: "=",
    right: { _tag: "ColumnReference", column: "a", schema: "s", table: "t" },
  };
  assert.deepEqual(
    renameExpression(expression, { name: "t", schema: "public" }, renames),
    expression,
  );
  assert.deepEqual(
    renameExpression(
      { _tag: "ColumnReference", column: "a", schema: "public", table: "t" },
      { name: "t", schema: "public" },
      renames,
    ),
    { _tag: "ColumnReference", column: "id", schema: "public", table: "u" },
  );
});

// ---------------------------------------------------------------------------
// JSON restoration stability (ADR 0004 Decision 7, native item 5, checked without a server).

const fixtures = new URL("./fixtures/schema/valid/", import.meta.url);

for (const file of globSync("*.sql", { cwd: fixtures }).toSorted()) {
  const model = convert(readFileSync(new URL(file, fixtures), "utf8"));
  test(`the canonical form of valid/${file} is stable under JSON restoration`, () => {
    const result = canonical(model);
    assert.deepEqual(canonical(JSON.parse(JSON.stringify(model))), result);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  });
}

test("canonical sequences: sorted by identity, with definition and owner (ADR 0022)", () => {
  const model = canonicalOf(`CREATE SCHEMA app;
    CREATE SEQUENCE z START 5; CREATE TABLE t (id serial); CREATE SEQUENCE app.a AS integer`);
  assert.deepEqual(model.sequences, [
    {
      definition: { dataType: "integer" },
      identity: { name: "a", schema: "app" },
      name: "a",
    },
    {
      definition: { dataType: "integer" },
      identity: { name: "t_id_seq", schema: "public" },
      name: "t_id_seq",
      owner: { column: "id", table: { name: "t", schema: "public" } },
    },
    {
      definition: { dataType: "bigint", start: "5" },
      identity: { name: "z", schema: "public" },
      name: "z",
    },
  ]);
  assert.equal(canonicalOf("CREATE TABLE t (a integer)").sequences, undefined);
});

test("canonical functions: sorted by key, defaults reduced to presence, bodies kept (ADR 0023)", () => {
  const model = canonicalOf(`CREATE FUNCTION z(a integer DEFAULT 1 + 1) RETURNS integer
      LANGUAGE sql AS $$ SELECT a $$;
    CREATE FUNCTION b(t text, n integer DEFAULT length('x')) RETURNS text
      LANGUAGE plpgsql STABLE AS $body$
  BEGIN RETURN t; END;\r\n$body$`);
  assert.deepEqual(
    model.functions!.map((fn) => [fn.name, fn.definition["arguments"], fn.definition["body"]]),
    [
      [
        "b",
        [
          { name: "t", type: { name: "text" } },
          { default: true, name: "n", type: { name: "integer" } },
        ],
        "\n  BEGIN RETURN t; END;\r\n",
      ],
      ["z", [{ default: true, name: "a", type: { name: "integer" } }], " SELECT a "],
    ],
  );
  assert.equal(model.functions![0]!.definition["volatility"], "stable");
  assert.equal(canonicalOf("CREATE TABLE t (a integer)").functions, undefined);
});

test("applyRenames renames sequences, their nextval readers and their owners", () => {
  const before = convert(`CREATE SEQUENCE t_id_seq AS integer;
    CREATE TABLE t (id integer NOT NULL DEFAULT nextval('t_id_seq'), b bigint DEFAULT nextval('t_id_seq'));
    ALTER SEQUENCE t_id_seq OWNED BY t.id`);
  const renamed = applyRenames(before, {
    columns: new Map([[tableKey({ name: "t", schema: "public" }), new Map([["id", "k"]])]]),
    sequences: new Map([[tableKey({ name: "t_id_seq", schema: "public" }), "u_k_seq"]]),
    tables: new Map([[tableKey({ name: "t", schema: "public" }), { name: "u", schema: "public" }]]),
  });
  assert.deepEqual(renamed.sequences, [
    {
      definition: { dataType: "integer" },
      identity: { name: "u_k_seq", schema: "public" },
      name: "u_k_seq",
      owner: { column: "k", table: { name: "u", schema: "public" } },
    },
  ]);
  for (const column of renamed.tables[0]!.columns) {
    assert.deepEqual(
      column.constraints.find((item) => item.kind === "Default")!.properties["expression"],
      { _tag: "NextValue", sequence: { name: "u_k_seq", schema: "public" } },
    );
  }
});

test("applyRenames moves a table, its references, trigger and owned sequence to another schema", () => {
  const before = convert(`CREATE SCHEMA a;
    CREATE SCHEMA b;
    CREATE FUNCTION a.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
    CREATE SEQUENCE a.t_id_seq AS integer;
    CREATE TABLE a.t (id integer NOT NULL DEFAULT nextval('a.t_id_seq'), n integer,
      PRIMARY KEY (id), CHECK (a.t.n > 0));
    ALTER SEQUENCE a.t_id_seq OWNED BY a.t.id;
    CREATE INDEX t_n ON a.t ((a.t.n + 1));
    CREATE TABLE a.r (t integer REFERENCES a.t (id));
    CREATE TRIGGER g BEFORE INSERT ON a.t FOR EACH ROW EXECUTE FUNCTION a.f()`);
  const key = tableKey({ name: "t", schema: "a" });
  const renamed = applyRenames(before, {
    tables: new Map([[key, { name: "t", schema: "b" }]]),
  });
  const moved = renamed.tables.find((table) => table.name === "t")!;
  assert.deepEqual(moved.identity, { name: "t", schema: "b" });
  const other = renamed.tables.find((table) => table.name === "r")!;
  const reference =
    other.columns[0]!.constraints.find((item) => item.kind === "References") ??
    other.columns[0]!.constraints[0]!;
  assert.equal(reference.properties["table"], "t");
  assert.equal(reference.properties["schema"], "b");
  assert.deepEqual(renamed.triggers![0]!.target, { name: "t", schema: "b" });
  assert.deepEqual(renamed.sequences![0]!.identity, { name: "t_id_seq", schema: "b" });
  assert.deepEqual(renamed.sequences![0]!.owner!.table, { name: "t", schema: "b" });
  const text = JSON.stringify(moved);
  assert.ok(!text.includes('"schema":"a"'), text);
  assert.ok(text.includes('"sequence":{"name":"t_id_seq","schema":"b"}'), text);
});

test("collations and domains are canonical: identity only, no owner, defaults and checks reduced (ADR 0057 Decision 5.10)", () => {
  const model = canonicalOf(`CREATE SCHEMA s;
    CREATE COLLATION s.z (provider = icu, locale = 'und', deterministic = false);
    CREATE COLLATION a (locale = 'C');
    CREATE DOMAIN s.d AS text COLLATE "C" DEFAULT 'x' NOT NULL CHECK (length(value) > 1);
    ALTER DOMAIN s.d ADD CONSTRAINT lim CHECK (length(value) < 9) NOT VALID;
    ALTER DOMAIN s.d OWNER TO CURRENT_USER;
    CREATE DOMAIN b AS s.d`);
  assert.deepEqual(
    model.collations?.map((item) => [item.identity, item.definition]),
    [
      [{ name: "a", schema: "public" }, {}],
      [{ name: "z", schema: "s" }, {}],
    ],
  );
  assert.deepEqual(
    model.domains?.map((item) => [item.identity, item.definition]),
    [
      [
        { name: "b", schema: "public" },
        { "postgresql:type": { kind: "domain", name: "d", schema: "s" } },
      ],
      [
        { name: "d", schema: "s" },
        {
          "postgresql:checks": [{ name: "d_check" }, { name: "lim", notValid: true }],
          "postgresql:collation": "C",
          "postgresql:default": true,
          "postgresql:notNull": { name: "d_not_null" },
          "postgresql:type": { name: "text" },
        },
      ],
    ],
  );
  const plain = canonicalOf("CREATE TABLE t (a integer)");
  assert.ok(!("collations" in plain) && !("domains" in plain));
});

test("canonical types drop the owner and keep the rest (ADR 0057 Decision 5.10)", () => {
  const model = canonicalOf(`CREATE TYPE pair AS (a integer, b text COLLATE "C");
    ALTER TYPE pair OWNER TO CURRENT_USER;
    CREATE TYPE span AS RANGE (subtype = integer);
    ALTER TYPE span OWNER TO CURRENT_USER;
    CREATE TYPE shelly`);
  assert.deepEqual(
    model.types?.map((item) => [item.name, item.kind, Object.keys(item.definition).toSorted()]),
    [
      ["pair", "composite", ["postgresql:attributes"]],
      ["shelly", "shell", []],
      ["span", "range", ["postgresql:subtype"]],
    ],
  );
  assert.ok(!("types" in canonicalOf("CREATE TABLE t (a integer)")));
});

test("canonicalDatabaseSchema drops the cluster environment", () => {
  const model = convert("CREATE TABLE t (id integer)");
  const withEnvironment: DatabaseSchema = {
    ...model,
    environment: {
      changes: [{ action: "create", kind: "role", name: "r" }],
      roles: [{ definition: { login: true }, name: "r" }],
    },
  };
  const result = canonical(withEnvironment);
  assert.equal(Object.hasOwn(result, "environment"), false);
  assert.deepEqual(result, canonical(model));
});
