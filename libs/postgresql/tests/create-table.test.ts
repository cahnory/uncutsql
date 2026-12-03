import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec, SourceNode } from "@uncutsql/codec";

import { createSchema, createTable, grammar, schema } from "../src/index.ts";
import type { ColumnConstraint, CreateTable, Statement, TableConstraint } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const tables = document(createTable, trivia);
const decode = (source: string): CreateTable => run(tables.decode(source));

/** decode → encode gives `expected`, which reads back to the same AST, also after JSON. */
const roundTrip = <A>(codec: Codec<A>, source: string, expected: string): A => {
  const whole = document(codec, trivia);
  const value = run(whole.decode(source));
  const rendered = run(whole.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(whole.decode(rendered)), value, source);
  assert.equal(run(whole.encode(JSON.parse(JSON.stringify(value)) as A)), rendered, source);
  return value;
};

/** The constraints of the only column of `CREATE TABLE t (a integer …)`. */
const constraintsOf = (constraints: string): readonly ColumnConstraint[] => {
  const [column] = decode(`CREATE TABLE t (a integer ${constraints})`).elements;
  assert.ok(column?._tag === "ColumnDefinition");
  return column.constraints;
};

const tableConstraintOf = (source: string): TableConstraint => {
  const [constraint] = decode(`CREATE TABLE t (${source})`).elements;
  assert.ok(constraint !== undefined && constraint._tag !== "ColumnDefinition");
  return constraint;
};

const failure = <A>(codec: Codec<A>, source: string): string => {
  const result = run(Effect.result(document(codec, trivia).decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return String(result.failure);
};

/** `source` is rejected with a committed error naming `what` as not supported. */
const unsupported = <A>(codec: Codec<A>, source: string, what: string) => {
  const message = failure(codec, source);
  assert.ok(message.includes(`(${what} is not supported)`), `${source}: ${message}`);
};

test("CREATE SCHEMA parses, formats and rejects AUTHORIZATION and schema elements", () => {
  assert.deepEqual(roundTrip(createSchema, "create schema app", "CREATE SCHEMA app"), {
    _tag: "CreateSchema",
    ifNotExists: false,
    name: "app",
  });
  roundTrip(
    createSchema,
    `CREATE SCHEMA IF NOT EXISTS "My Schema"`,
    `CREATE SCHEMA IF NOT EXISTS "My Schema"`,
  );
  // public and pg_ names are the model's concern: the parser accepts them.
  roundTrip(createSchema, "CREATE SCHEMA public", "CREATE SCHEMA public");
  roundTrip(createSchema, "CREATE SCHEMA pg_mine", "CREATE SCHEMA pg_mine");
  unsupported(createSchema, "CREATE SCHEMA s AUTHORIZATION r", "AUTHORIZATION");
  unsupported(createSchema, "CREATE SCHEMA AUTHORIZATION r", "AUTHORIZATION");
  unsupported(createSchema, "CREATE SCHEMA s CREATE TABLE t ()", "a schema element");
  unsupported(createSchema, "CREATE SCHEMA s GRANT USAGE ON SCHEMA s TO r", "a schema element");
  failure(createSchema, "CREATE SCHEMA");
  failure(createSchema, "CREATE SCHEMA a.b");
});

test("CREATE TABLE formats one element per line and keeps the qualified name", () => {
  const value = roundTrip(
    createTable,
    `create table if not exists App.T (Id int4 not null, "Name" text collate "C", primary key (id))`,
    `CREATE TABLE IF NOT EXISTS app.t (\n  id INTEGER NOT NULL,\n  "Name" TEXT COLLATE "C",\n  PRIMARY KEY (id)\n)`,
  );
  assert.equal(value.schema, "app");
  assert.equal(value.ifNotExists, true);
  assert.deepEqual(value.elements[1], {
    _tag: "ColumnDefinition",
    collation: "C",
    constraints: [],
    name: "Name",
    type: { name: "text" },
  });
  assert.deepEqual(roundTrip(createTable, "CREATE TABLE t ( )", "CREATE TABLE t ()"), {
    _tag: "CreateTable",
    elements: [],
    ifNotExists: false,
    name: "t",
  });
  // Key words that are not reserved stay column names.
  roundTrip(
    createTable,
    "CREATE TABLE s.select (period integer, exclude integer, value text)",
    `CREATE TABLE s."select" (\n  period INTEGER,\n  exclude INTEGER,\n  value TEXT\n)`,
  );
});

test("column constraints: NULL, NOT NULL, CHECK, keys and names", () => {
  assert.deepEqual(constraintsOf("CONSTRAINT nn NOT NULL NULL CHECK (a > 0) UNIQUE PRIMARY KEY"), [
    { _tag: "NotNull", name: "nn" },
    { _tag: "Null" },
    {
      _tag: "Check",
      expression: {
        _tag: "BinaryExpression",
        left: { _tag: "ColumnReference", column: "a" },
        operator: ">",
        right: { _tag: "NumericLiteral", value: "0" },
      },
    },
    { _tag: "Unique" },
    { _tag: "PrimaryKey" },
  ]);
  assert.deepEqual(constraintsOf("UNIQUE NULLS NOT DISTINCT UNIQUE NULLS DISTINCT"), [
    { _tag: "Unique", nulls: "NOT DISTINCT" },
    { _tag: "Unique", nulls: "DISTINCT" },
  ]);
  roundTrip(
    grammar.columnDefinition,
    `a int CONSTRAINT "U" UNIQUE NULLS NOT DISTINCT DEFERRABLE INITIALLY DEFERRED NOT NULL`,
    `a INTEGER CONSTRAINT "U" UNIQUE NULLS NOT DISTINCT DEFERRABLE INITIALLY DEFERRED NOT NULL`,
  );
});

test("deferrability is read in either order and written DEFERRABLE first", () => {
  assert.deepEqual(constraintsOf("PRIMARY KEY INITIALLY DEFERRED DEFERRABLE"), [
    { _tag: "PrimaryKey", deferrable: true, initially: "DEFERRED" },
  ]);
  assert.deepEqual(constraintsOf("UNIQUE NOT DEFERRABLE"), [{ _tag: "Unique", deferrable: false }]);
  assert.deepEqual(constraintsOf("UNIQUE INITIALLY IMMEDIATE"), [
    { _tag: "Unique", initially: "IMMEDIATE" },
  ]);
  roundTrip(
    grammar.columnConstraint,
    "PRIMARY KEY INITIALLY DEFERRED DEFERRABLE",
    "PRIMARY KEY DEFERRABLE INITIALLY DEFERRED",
  );
  failure(createTable, "CREATE TABLE t (a int UNIQUE INITIALLY DEFERRED NOT DEFERRABLE)");
  failure(createTable, "CREATE TABLE t (a int UNIQUE DEFERRABLE NOT DEFERRABLE)");
  failure(createTable, "CREATE TABLE t (a int UNIQUE INITIALLY DEFERRED INITIALLY IMMEDIATE)");
  // Deferrability only follows UNIQUE, PRIMARY KEY and REFERENCES.
  failure(createTable, "CREATE TABLE t (a int CHECK (a > 0) DEFERRABLE)");
  failure(createTable, "CREATE TABLE t (a int NOT NULL DEFERRABLE)");
  failure(createTable, "CREATE TABLE t (a int, CHECK (a > 0) DEFERRABLE)");
});

test("REFERENCES reads match, actions in either order and deferrability", () => {
  assert.deepEqual(
    constraintsOf(
      "CONSTRAINT fk REFERENCES s.p (id) MATCH FULL ON UPDATE SET DEFAULT ON DELETE SET NULL DEFERRABLE",
    ),
    [
      {
        _tag: "References",
        column: "id",
        deferrable: true,
        match: "FULL",
        name: "fk",
        onDelete: "SET NULL",
        onUpdate: "SET DEFAULT",
        schema: "s",
        table: "p",
      },
    ],
  );
  roundTrip(
    grammar.columnConstraint,
    "references p match simple on update cascade on delete no action",
    "REFERENCES p MATCH SIMPLE ON DELETE NO ACTION ON UPDATE CASCADE",
  );
  roundTrip(
    grammar.columnConstraint,
    "REFERENCES p ON DELETE RESTRICT",
    "REFERENCES p ON DELETE RESTRICT",
  );
  assert.deepEqual(
    tableConstraintOf(
      "FOREIGN KEY (a, b) REFERENCES p (x, y) ON DELETE CASCADE INITIALLY DEFERRED",
    ),
    {
      _tag: "ForeignKey",
      columns: ["a", "b"],
      initially: "DEFERRED",
      onDelete: "CASCADE",
      referencedColumns: ["x", "y"],
      table: "p",
    },
  );
  failure(createTable, "CREATE TABLE t (a int REFERENCES p (x, y))");
  failure(createTable, "CREATE TABLE t (a int REFERENCES p ON DELETE CASCADE ON DELETE CASCADE)");
  failure(createTable, "CREATE TABLE t (a int REFERENCES p ON DELETE)");
  failure(createTable, "CREATE TABLE t (a int REFERENCES p ON UPDATE CASCADE MATCH FULL)");
});

test("table constraints: CHECK, UNIQUE, PRIMARY KEY and FOREIGN KEY, named or not", () => {
  assert.deepEqual(tableConstraintOf("CONSTRAINT pk PRIMARY KEY (a, b) NOT DEFERRABLE"), {
    _tag: "PrimaryKey",
    columns: ["a", "b"],
    deferrable: false,
    name: "pk",
  });
  assert.deepEqual(tableConstraintOf("UNIQUE NULLS NOT DISTINCT (a)"), {
    _tag: "Unique",
    columns: ["a"],
    nulls: "NOT DISTINCT",
  });
  roundTrip(
    grammar.tableConstraint,
    `constraint "Ck" check (a > 0 or b is null)`,
    `CONSTRAINT "Ck" CHECK (a > 0 OR b IS NULL)`,
  );
  roundTrip(
    grammar.tableConstraint,
    "foreign key (a) references s.p match full on update restrict",
    "FOREIGN KEY (a) REFERENCES s.p MATCH FULL ON UPDATE RESTRICT",
  );
  failure(createTable, "CREATE TABLE t (a int, UNIQUE ())");
  failure(createTable, "CREATE TABLE t (a int, PRIMARY KEY (a,))");
  failure(createTable, "CREATE TABLE t (a int, FOREIGN KEY (a))");
  failure(createTable, "CREATE TABLE t (a int, CONSTRAINT c)");
});

test("GENERATED ALWAYS AS decodes a missing keyword as VIRTUAL and always writes it", () => {
  assert.deepEqual(constraintsOf("GENERATED ALWAYS AS (a + 1)"), [
    {
      _tag: "Generated",
      expression: {
        _tag: "BinaryExpression",
        left: { _tag: "ColumnReference", column: "a" },
        operator: "+",
        right: { _tag: "NumericLiteral", value: "1" },
      },
      storage: "VIRTUAL",
    },
  ]);
  roundTrip(
    grammar.columnConstraint,
    "generated always as (a * 2)",
    "GENERATED ALWAYS AS (a * 2) VIRTUAL",
  );
  roundTrip(
    grammar.columnConstraint,
    "GENERATED ALWAYS AS (a * 2) STORED",
    "GENERATED ALWAYS AS (a * 2) STORED",
  );
  assert.deepEqual(
    run(document(grammar.columnConstraint, trivia).decode("GENERATED ALWAYS AS (a) VIRTUAL")),
    run(document(grammar.columnConstraint, trivia).decode("GENERATED ALWAYS AS (a)")),
  );
  failure(createTable, "CREATE TABLE t (a int, b int GENERATED BY DEFAULT AS (a) STORED)");
  failure(createTable, "CREATE TABLE t (a int, b int GENERATED ALWAYS AS a STORED)");
});

test("identity columns read every sequence option and write the canonical spelling", () => {
  assert.deepEqual(
    constraintsOf(
      "GENERATED BY DEFAULT AS IDENTITY (START 5 INCREMENT -1 MINVALUE -10 MAXVALUE +10 CACHE 2 CYCLE)",
    ),
    [
      {
        _tag: "Identity",
        generation: "BY DEFAULT",
        options: [
          { _tag: "Start", value: "5" },
          { _tag: "Increment", value: "-1" },
          { _tag: "MinValue", value: "-10" },
          { _tag: "MaxValue", value: "10" },
          { _tag: "Cache", value: "2" },
          { _tag: "Cycle", cycle: true },
        ],
      },
    ],
  );
  roundTrip(
    grammar.columnConstraint,
    "GENERATED ALWAYS AS IDENTITY (START 1 INCREMENT 2 NO MINVALUE NO MAXVALUE NO CYCLE)",
    "GENERATED ALWAYS AS IDENTITY (START WITH 1 INCREMENT BY 2 NO MINVALUE NO MAXVALUE NO CYCLE)",
  );
  roundTrip(
    grammar.columnConstraint,
    "generated always as identity",
    "GENERATED ALWAYS AS IDENTITY",
  );
  // A large value keeps its text.
  assert.deepEqual(constraintsOf("GENERATED ALWAYS AS IDENTITY (MAXVALUE 9223372036854775807)"), [
    {
      _tag: "Identity",
      generation: "ALWAYS",
      options: [{ _tag: "MaxValue", value: "9223372036854775807" }],
    },
  ]);
  for (const options of [
    "()",
    "(START 1 START 2)",
    "(MINVALUE 1 NO MINVALUE)",
    "(CYCLE NO CYCLE)",
    "(START 1.5)",
    "(START -)",
    "(START 1, INCREMENT 1)",
  ]) {
    failure(createTable, `CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY ${options})`);
  }
  failure(createTable, "CREATE TABLE t (a int GENERATED AS IDENTITY)");
});

test("DEFAULT reads a b_expr: it stops before NOT NULL and other predicates", () => {
  assert.deepEqual(constraintsOf("DEFAULT 1 NOT NULL"), [
    { _tag: "Default", expression: { _tag: "NumericLiteral", value: "1" } },
    { _tag: "NotNull" },
  ]);
  assert.deepEqual(constraintsOf("DEFAULT -1 NULL"), [
    {
      _tag: "Default",
      expression: {
        _tag: "UnaryExpression",
        operand: { _tag: "NumericLiteral", value: "1" },
        operator: "-",
      },
    },
    { _tag: "Null" },
  ]);
  roundTrip(
    grammar.columnDefinition,
    "a boolean DEFAULT (b IS NULL) NOT NULL CHECK (a)",
    "a BOOLEAN DEFAULT (b IS NULL) NOT NULL CHECK (a)",
  );
  roundTrip(
    grammar.columnDefinition,
    "a int DEFAULT 1 + 2 * 3 UNIQUE",
    "a INTEGER DEFAULT 1 + 2 * 3 UNIQUE",
  );
  // A predicate in a DEFAULT node is written in parentheses, so it reads back.
  const predicate = {
    _tag: "Default" as const,
    expression: {
      _tag: "IsExpression" as const,
      expression: { _tag: "ColumnReference" as const, column: "b" },
      negated: false,
      test: "NULL" as const,
    },
  };
  const written = run(grammar.columnConstraint.encode(predicate));
  assert.equal(written, "DEFAULT (b IS NULL)");
  failure(createTable, "CREATE TABLE t (a boolean DEFAULT b IS NULL)");
  failure(createTable, "CREATE TABLE t (a boolean DEFAULT true AND false)");
  failure(createTable, "CREATE TABLE t (a int DEFAULT)");
});

test("each out-of-scope form of CREATE SCHEMA and CREATE TABLE is a parse error naming it", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["CREATE TEMPORARY TABLE t (a int)", "TEMPORARY"],
    ["CREATE TEMP TABLE t (a int)", "TEMPORARY"],
    ["CREATE GLOBAL TEMPORARY TABLE t (a int)", "TEMPORARY"],
    ["CREATE UNLOGGED TABLE t (a int)", "UNLOGGED"],
    ["CREATE TABLE b (LIKE a)", "LIKE"],
    ["CREATE TABLE c (b int) INHERITS (p)", "INHERITS"],
    ["CREATE TABLE p (a int) PARTITION BY RANGE (a)", "PARTITION BY"],
    ["CREATE TABLE c PARTITION OF p FOR VALUES IN (1)", "PARTITION OF"],
    ["CREATE TABLE t OF pair", "OF type"],
    ["CREATE TABLE t (a int) USING heap", "USING method"],
    ["CREATE TABLE t (a int) WITH (fillfactor = 70)", "WITH (…) storage parameters"],
    ["CREATE TABLE t (a int) WITHOUT OIDS", "WITHOUT OIDS"],
    ["CREATE TABLE t (a int) ON COMMIT DROP", "ON COMMIT"],
    ["CREATE TABLE t (a int) TABLESPACE pg_default", "TABLESPACE"],
    ["CREATE TABLE db.s.t (a int)", "a three-part name"],
    ["CREATE TABLE t (a int REFERENCES db.s.p)", "a three-part name"],
    ["CREATE TABLE t (a int CHECK (a > 0) NO INHERIT)", "NO INHERIT"],
    ["CREATE TABLE t (a int NOT NULL NO INHERIT)", "NO INHERIT"],
    ["CREATE TABLE t (a int, CHECK (a > 0) NO INHERIT)", "NO INHERIT"],
    ["CREATE TABLE t (a int, CHECK (a > 0) NOT VALID)", "NOT VALID"],
    ["CREATE TABLE t (a int, FOREIGN KEY (a) REFERENCES p NOT VALID)", "NOT VALID"],
    ["CREATE TABLE t (a int CHECK (a > 0) NOT ENFORCED)", "NOT ENFORCED"],
    ["CREATE TABLE t (a int REFERENCES p ENFORCED)", "ENFORCED"],
    ["CREATE TABLE t (a int, FOREIGN KEY (a) REFERENCES p NOT ENFORCED)", "NOT ENFORCED"],
    ["CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME s))", "SEQUENCE NAME"],
    ["CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY (AS bigint))", "AS type"],
    ["CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY (OWNED BY t.a))", "OWNED BY"],
    ["CREATE TABLE t (a int, b int, UNIQUE (a) INCLUDE (b))", "INCLUDE"],
    ["CREATE TABLE t (a int PRIMARY KEY WITH (fillfactor = 70))", "WITH (…) index parameters"],
    ["CREATE TABLE t (a int, PRIMARY KEY (a) WITH (fillfactor = 70))", "WITH (…) index parameters"],
    ["CREATE TABLE t (a int UNIQUE USING INDEX TABLESPACE x)", "USING INDEX TABLESPACE"],
    [
      "CREATE TABLE t (a int, FOREIGN KEY (a) REFERENCES p ON DELETE SET NULL (a))",
      "a column list after SET NULL",
    ],
    [
      "CREATE TABLE t (a int REFERENCES p ON DELETE SET DEFAULT (a))",
      "a column list after SET DEFAULT",
    ],
    ["CREATE TABLE t (a int REFERENCES p MATCH PARTIAL)", "MATCH PARTIAL"],
    ["CREATE TABLE t (a text STORAGE EXTERNAL)", "STORAGE"],
    ["CREATE TABLE t (a text COMPRESSION pglz)", "COMPRESSION"],
    ["CREATE TABLE t (a int, EXCLUDE USING gist (a WITH =))", "EXCLUDE"],
    ["CREATE TABLE t (a int, EXCLUDE (a WITH =))", "EXCLUDE"],
    ["CREATE TABLE t (a int, CONSTRAINT x EXCLUDE (a WITH =))", "EXCLUDE"],
    ["CREATE TABLE t (a int, NOT NULL a)", "a table-level NOT NULL constraint"],
    ["CREATE TABLE t (a int, CONSTRAINT nn NOT NULL a)", "a table-level NOT NULL constraint"],
    ["CREATE TABLE t (a int, r int, PRIMARY KEY (a, r WITHOUT OVERLAPS))", "WITHOUT OVERLAPS"],
    ["CREATE TABLE t (a int, r int, UNIQUE (a, r WITHOUT OVERLAPS))", "WITHOUT OVERLAPS"],
    ["CREATE TABLE t (a int, r int, FOREIGN KEY (a, PERIOD r) REFERENCES p)", "PERIOD"],
    ["CREATE TABLE t (a int, r int, FOREIGN KEY (a, r) REFERENCES p (a, PERIOD r))", "PERIOD"],
  ];
  for (const [source, what] of cases) {
    unsupported(createTable, source, what);
  }
  // CREATE TABLE AS and other statements are rejected too.
  unsupported(createTable, "CREATE TABLE t AS SELECT 1", "CREATE TABLE AS");
  const statements = document(schema, trivia);
  for (const source of ["CREATE DOMAIN x AS text", "CREATE OR REPLACE RULE f"]) {
    const result = run(Effect.result(statements.decode(source)));
    assert.ok(Result.isFailure(result), source);
    assert.match(
      String(result.failure),
      /INDEX, SCHEMA, SEQUENCE, TABLE, TRIGGER, TYPE or VIEW \(other statements are not supported\)/,
    );
  }
  // The modifiers reach CREATE TABLE, which names them.
  unsupported(schema, "CREATE LOCAL TEMPORARY TABLE t ()", "TEMPORARY");
});

test("the schema document splits statements on semicolons and dispatches by keyword", () => {
  const statements = document(schema, trivia);
  const value = run(
    statements.decode(
      ";; create schema s ; -- comment\nCREATE TABLE s.t () ;; CREATE TABLE u (a int)",
    ),
  );
  assert.deepEqual(
    value.map((statement: Statement) => statement._tag),
    ["CreateSchema", "CreateTable", "CreateTable"],
  );
  assert.equal(
    run(statements.encode(value)),
    "CREATE SCHEMA s;\nCREATE TABLE s.t ();\nCREATE TABLE u (\n  a INTEGER\n);",
  );
  assert.deepEqual(run(statements.decode("")), []);
  assert.deepEqual(run(statements.decode(" ; ; ")), []);
  assert.equal(run(statements.encode([])), "");
  failure(schema, "CREATE TABLE a () CREATE TABLE b ()");
  failure(schema, "DROP SCHEMA s");
  // No fallback: a node no statement member claims fails to encode.
  const unknown = run(
    Effect.result(statements.encode([{ _tag: "CreateRule" } as unknown as Statement])),
  );
  assert.ok(Result.isFailure(unknown));
  assert.match(String(unknown.failure.message), /No statement member writes CreateRule/);
  // Source nodes span each statement.
  const parsed = run(statements.decodeWithSourceMap("CREATE SCHEMA s; CREATE TABLE t ()"));
  assert.deepEqual(
    parsed.sourceMap.map((node) => [node.kind, node.start, node.end]),
    [
      ["CreateSchema", 0, 16],
      ["CreateTable", 17, 34],
    ],
  );
});

type Shape = readonly [string, number, number, ...Shape[]];
const shape = (node: SourceNode): Shape => [
  node.kind,
  node.start,
  node.end,
  ...node.children.map(shape),
];
const tableNodes = (source: string): readonly Shape[] =>
  run(tables.decodeWithSourceMap(source)).sourceMap.map(shape);

test("CREATE TABLE emits QualifiedName, ReferencesClause and ReferencedColumns nodes", () => {
  // The table name, qualified or not.
  assert.deepEqual(tableNodes("CREATE TABLE s.t ()"), [
    [
      "CreateTable",
      0,
      19,
      ["QualifiedName", 13, 16, ["Identifier", 13, 14], ["Identifier", 15, 16]],
    ],
  ]);
  assert.deepEqual(tableNodes("CREATE TABLE t ()"), [
    ["CreateTable", 0, 17, ["QualifiedName", 13, 14, ["Identifier", 13, 14]]],
  ]);
  // Column REFERENCES: the clause runs from the target to its last action, trivia inside kept,
  // deferrability outside.
  const column =
    "CREATE TABLE t (a int REFERENCES  s.u /*c*/ ( id ) ON DELETE CASCADE NOT DEFERRABLE)";
  assert.deepEqual(tableNodes(column), [
    [
      "CreateTable",
      0,
      84,
      ["QualifiedName", 13, 14, ["Identifier", 13, 14]],
      [
        "ColumnDefinition",
        16,
        83,
        ["Identifier", 16, 17],
        ["TypeName", 17, 21],
        [
          "ColumnConstraint",
          21,
          83,
          [
            "ReferencesClause",
            34,
            68,
            ["QualifiedName", 34, 37, ["Identifier", 34, 35], ["Identifier", 36, 37]],
            ["ReferencedColumns", 44, 50, ["Identifier", 46, 48]],
          ],
        ],
      ],
    ],
  ]);
  assert.deepEqual(tableNodes("CREATE TABLE t (a int REFERENCES u)"), [
    [
      "CreateTable",
      0,
      35,
      ["QualifiedName", 13, 14, ["Identifier", 13, 14]],
      [
        "ColumnDefinition",
        16,
        34,
        ["Identifier", 16, 17],
        ["TypeName", 17, 21],
        [
          "ColumnConstraint",
          21,
          34,
          ["ReferencesClause", 33, 34, ["QualifiedName", 33, 34, ["Identifier", 33, 34]]],
        ],
      ],
    ],
  ]);
  // Table FOREIGN KEY: the key columns stay outside the clause.
  const foreignKeys =
    "CREATE TABLE t (FOREIGN KEY (a) REFERENCES app.u (x, y) MATCH FULL, FOREIGN KEY (a) REFERENCES u)";
  assert.deepEqual(tableNodes(foreignKeys), [
    [
      "CreateTable",
      0,
      97,
      ["QualifiedName", 13, 14, ["Identifier", 13, 14]],
      [
        "TableConstraint",
        16,
        66,
        ["ConstraintColumns", 28, 31, ["Identifier", 29, 30]],
        [
          "ReferencesClause",
          43,
          66,
          ["QualifiedName", 43, 48, ["Identifier", 43, 46], ["Identifier", 47, 48]],
          ["ReferencedColumns", 49, 55, ["Identifier", 50, 51], ["Identifier", 53, 54]],
        ],
      ],
      [
        "TableConstraint",
        67,
        96,
        ["ConstraintColumns", 80, 83, ["Identifier", 81, 82]],
        ["ReferencesClause", 95, 96, ["QualifiedName", 95, 96, ["Identifier", 95, 96]]],
      ],
    ],
  ]);
  // PRIMARY KEY and UNIQUE lists get the same node.
  assert.deepEqual(tableNodes("CREATE TABLE t (PRIMARY KEY (a, b), UNIQUE (c))"), [
    [
      "CreateTable",
      0,
      47,
      ["QualifiedName", 13, 14, ["Identifier", 13, 14]],
      [
        "TableConstraint",
        16,
        34,
        ["ConstraintColumns", 28, 34, ["Identifier", 29, 30], ["Identifier", 32, 33]],
      ],
      ["TableConstraint", 35, 46, ["ConstraintColumns", 43, 46, ["Identifier", 44, 45]]],
    ],
  ]);
  // The nodes change no AST value.
  assert.deepEqual(
    run(tables.decodeWithSourceMap(foreignKeys)).value,
    run(tables.decode(foreignKeys)),
  );
});
