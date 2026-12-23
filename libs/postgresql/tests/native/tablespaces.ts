// ADR 0074 Decision 8 against PostgreSQL 18.7: CREATE, ALTER and DROP TABLESPACE. Each refusal
// carries PostgreSQL's SQLSTATE, message and detail, and the cluster state of replay matches
// `pg_tablespace`. CREATE and DROP TABLESPACE run outside a transaction block, so statements are
// sent one at a time, with in-place tablespaces, on the embedded cluster only; every check drops
// what it created. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import { dialect } from "../../src/index.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const replay = (statements: readonly string[]) =>
  Effect.flatMap(dialect.parse(statements.join("; ")), (ast) =>
    dialect.toDatabaseSchema(ast, "after"),
  );

const create = (name: string) => `CREATE TABLESPACE ${name} LOCATION ''`;
const a = create("pgt_a");
const partitioned = "CREATE TABLE pgt_p (a int) PARTITION BY LIST (a) TABLESPACE pgt_a";

type Refusal = readonly [
  setup: readonly string[],
  sql: string,
  code: string,
  sqlstate: string,
  message: string,
  detail?: string | undefined,
];

const reserved = 'The prefix "pg_" is reserved for system tablespaces.';
const missing = (name = "pgt_no") => `tablespace "${name}" does not exist`;
const unrecognized = 'unrecognized parameter "foo"';

const refusals: readonly Refusal[] = [
  [
    [],
    "CREATE TABLESPACE pg_x OWNER pgt_nobody LOCATION ''",
    "UndeclaredRole",
    "42704",
    'role "pgt_nobody" does not exist',
  ],
  ...["pg_pgt", "pg_default"].map((name): Refusal => [
    [],
    create(name),
    "IncompatibleChange",
    "42939",
    `unacceptable tablespace name "${name}"`,
    reserved,
  ]),
  [[a], `${a} WITH (foo = 1)`, "DuplicateTablespace", "42710", 'tablespace "pgt_a" already exists'],
  [[], `${a} WITH (foo = 1)`, "IncompatibleChange", "22023", unrecognized],
  [[], "ALTER TABLESPACE pgt_no RENAME TO pg_x", "UndeclaredTablespace", "42704", missing()],
  [
    [a],
    "ALTER TABLESPACE pgt_a RENAME TO pg_x",
    "IncompatibleChange",
    "42939",
    'unacceptable tablespace name "pg_x"',
    reserved,
  ],
  ...["pgt_a", "pgt_b"].map((name): Refusal => [
    [a, create("pgt_b")],
    `ALTER TABLESPACE pgt_a RENAME TO ${name}`,
    "DuplicateTablespace",
    "42710",
    `tablespace "${name}" already exists`,
  ]),
  [
    [],
    "ALTER TABLESPACE pgt_no OWNER TO pgt_nobody",
    "UndeclaredRole",
    "42704",
    'role "pgt_nobody" does not exist',
  ],
  [[], "ALTER TABLESPACE pgt_no OWNER TO CURRENT_USER", "UndeclaredTablespace", "42704", missing()],
  [[], "ALTER TABLESPACE pgt_no SET (foo = 1)", "UndeclaredTablespace", "42704", missing()],
  ...(
    [
      ["SET (foo = 1)", "22023", unrecognized],
      ["SET (toast.seq_page_cost = 1)", "22023", 'unrecognized parameter namespace "toast"'],
      [
        "SET (random_page_cost = 1, random_page_cost = 2)",
        "22023",
        'parameter "random_page_cost" specified more than once',
      ],
      [
        "SET (random_page_cost = bogus)",
        "22023",
        'invalid value for floating point option "random_page_cost": bogus',
      ],
      [
        "SET (seq_page_cost = 'nan')",
        "22023",
        'invalid value for floating point option "seq_page_cost": nan',
      ],
      [
        "SET (seq_page_cost = -1)",
        "22023",
        'value -1 out of bounds for option "seq_page_cost"',
        'Valid values are between "0.000000" and "179769313486231570814527423731704356798070567525844996598917476803157260780028538760589558632766878171540458953514382464234321326889464182768467546703537516986049910576551282076245490090389328944075868508455133942304583236903222948165808559332123348274797826204144723168738177180919299881250404026184124858368.000000".',
      ],
      [
        "SET (effective_io_concurrency = 1.5e3)",
        "22023",
        'value 1.5e3 out of bounds for option "effective_io_concurrency"',
        'Valid values are between "0" and "1000".',
      ],
      [
        "SET (maintenance_io_concurrency = many)",
        "22023",
        'invalid value for integer option "maintenance_io_concurrency": many',
      ],
      ["RESET (seq_page_cost = 1)", "42601", "RESET must not include values for parameters"],
    ] as const
  ).map(([clause, sqlstate, message, detail]): Refusal => [
    [a],
    `ALTER TABLESPACE pgt_a ${clause}`,
    "IncompatibleChange",
    sqlstate,
    message,
    detail,
  ]),
  [[], "DROP TABLESPACE pgt_no", "UndeclaredTablespace", "42704", missing()],
  ...["pg_default", "pg_global"].map((name): Refusal => [
    [],
    `DROP TABLESPACE ${name}`,
    "IncompatibleChange",
    "42501",
    `permission denied for tablespace ${name}`,
  ]),
  ...[
    ["CREATE TABLE pgt_r (a int) TABLESPACE pgt_a"],
    ["CREATE TABLE pgt_r (a int PRIMARY KEY USING INDEX TABLESPACE pgt_a)"],
    ["CREATE TABLE pgt_r (a int)", "CREATE INDEX ON pgt_r (a) TABLESPACE pgt_a"],
    ["CREATE MATERIALIZED VIEW pgt_m TABLESPACE pgt_a AS SELECT 1 AS a"],
  ].map((uses): Refusal => [
    [a, ...uses],
    "DROP TABLESPACE pgt_a",
    "IncompatibleChange",
    "55000",
    'tablespace "pgt_a" is not empty',
  ]),
  ...[
    [partitioned],
    [partitioned, "CREATE TABLE pgt_r (a int) TABLESPACE pgt_a"],
    [
      "CREATE TABLE pgt_p (a int) PARTITION BY LIST (a)",
      "CREATE INDEX ON pgt_p (a) TABLESPACE pgt_a",
    ],
  ].map((uses): Refusal => [
    [a, ...uses],
    "DROP TABLESPACE pgt_a",
    "DependentObject",
    "2BP01",
    'tablespace "pgt_a" cannot be dropped because some objects depend on it',
  ]),
  [
    [a, "DROP TABLESPACE pgt_a"],
    "CREATE TABLE pgt_r (a int) TABLESPACE pgt_a",
    "UndeclaredTablespace",
    "42704",
    missing("pgt_a"),
  ],
  [
    ["CREATE ROLE pgt_o", `CREATE TABLESPACE pgt_a OWNER pgt_o LOCATION ''`],
    "DROP ROLE pgt_o",
    "DependentObject",
    "2BP01",
    'role "pgt_o" cannot be dropped because some objects depend on it',
  ],
];

const cleanup = [
  "ROLLBACK",
  "DROP MATERIALIZED VIEW IF EXISTS pgt_m",
  "DROP TABLE IF EXISTS pgt_r, pgt_p, pgt_t",
  ...["pgt_a", "pgt_b", "pgt_c", "pgt_d"].map((name) => `DROP TABLESPACE IF EXISTS ${name}`),
  "DROP ROLE IF EXISTS pgt_o",
];

/** Accepted forms, compared with `pg_tablespace` and the tablespaces of the relations. */
const script = [
  "CREATE ROLE pgt_o",
  "CREATE TABLESPACE pgt_a OWNER pgt_o LOCATION '' WITH (seq_page_cost = 1, random_page_cost = 2)",
  create("pgt_b"),
  create("pgt_d"),
  "ALTER TABLESPACE pgt_a SET (effective_io_concurrency = 3, seq_page_cost = '1.5')",
  "ALTER TABLESPACE pgt_a RESET (random_page_cost, foo)",
  "ALTER TABLESPACE pgt_b SET (maintenance_io_concurrency = 0x10)",
  "ALTER TABLESPACE pgt_b OWNER TO pgt_o",
  "ALTER TABLESPACE pgt_b OWNER TO CURRENT_USER",
  "CREATE TABLE pgt_t (a int PRIMARY KEY USING INDEX TABLESPACE pgt_b) TABLESPACE pgt_b",
  "ALTER TABLESPACE pgt_b RENAME TO pgt_c",
  "ALTER ROLE pgt_o RENAME TO pgt_o2",
  "ALTER ROLE pgt_o2 RENAME TO pgt_o",
  "ALTER TABLESPACE pg_global SET (seq_page_cost = 1)",
  "ALTER TABLESPACE pg_global RESET (seq_page_cost)",
  "DROP TABLESPACE pgt_d",
  "DROP TABLESPACE IF EXISTS pgt_d",
];

const stored = `SELECT spcname AS name, spcoptions AS options,
    CASE WHEN spcowner = current_user::regrole THEN NULL ELSE pg_get_userbyid(spcowner) END AS owner
  FROM pg_tablespace WHERE spcname LIKE 'pgt\\_%' ORDER BY spcname`;
const placed = `SELECT c.relname AS name, t.spcname AS tablespace FROM pg_class c
  LEFT JOIN pg_tablespace t ON t.oid = c.reltablespace
  WHERE c.relname IN ('pgt_t', 'pgt_t_pkey', 'pgt_u') ORDER BY c.relname`;

export const tablespaceTests = (native: Native, server: NativeServer): void => {
  /** A check on the embedded cluster, which `CREATE TABLESPACE` may write to. */
  const check = (name: string, body: (client: Client) => Promise<void>) =>
    native(name, async (t) => {
      if (server.config.kind !== "embedded") {
        t.skip("creates tablespaces: the embedded server only");
        return;
      }
      await server.withDatabase(async (client) => {
        await client.query("SET allow_in_place_tablespaces = on");
        await body(client);
      });
    });

  const cleaned = async (client: Client, body: () => Promise<void>): Promise<void> => {
    try {
      await body();
    } finally {
      for (const statement of cleanup) {
        await client.query(statement);
      }
    }
  };

  check("tablespaces: each refusal is PostgreSQL's", async (client) => {
    for (const [setup, sql, code, sqlstate, message, detail] of refusals) {
      await cleaned(client, async () => {
        for (const statement of setup) {
          await client.query(statement);
        }
        const error = await client.query(sql).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, sql);
        assert.equal(error.code, sqlstate, `${sql}: ${error.message}`);
        assert.equal(error.message, message, sql);
        // The dependent objects and the bounds of an option are not part of replay's message.
        if (sqlstate === "42939") {
          assert.equal(error.detail, detail, sql);
        }
        const { diagnostics } = (await Effect.runPromise(
          Effect.flip(replay([...setup, sql])).pipe(
            Effect.tapError(() => Effect.sync(() => assert.fail(`replay accepts ${sql}`))),
          ),
        )) as unknown as { diagnostics: readonly { code: string; message: string }[] };
        assert.equal(diagnostics.length, 1, `${sql}: ${JSON.stringify(diagnostics)}`);
        assert.equal(diagnostics[0]!.code, code, sql);
        const expected = sqlstate === "42939" ? `${message}. ${detail}` : message;
        assert.ok(diagnostics[0]!.message.includes(expected), diagnostics[0]!.message);
      });
    }
  });

  check("tablespaces: the cluster state matches pg_tablespace", (client) =>
    cleaned(client, async () => {
      for (const statement of script) {
        await client.query(statement);
      }
      const model = await Effect.runPromise(replay(script));
      assert.deepEqual(
        (model.environment?.tablespaces ?? []).map(({ definition, name }) => ({
          name,
          options: definition["postgresql:options"] ?? null,
          owner: definition["postgresql:owner"] ?? null,
        })),
        (await client.query(stored)).rows,
      );
      const table = model.tables.find((item) => item.name === "pgt_t")!;
      assert.equal(table.options["postgresql:tablespace"], "pgt_c");
      assert.deepEqual(
        (await client.query(placed)).rows.map((row: { tablespace: string }) => row.tablespace),
        ["pgt_c", "pgt_c"],
      );
    }),
  );

  check("tablespaces: a renamed pg_default keeps its meaning", (client) =>
    cleaned(client, async () => {
      await client.query(a);
      const statements = [
        "ALTER TABLESPACE pg_default RENAME TO pgt_x",
        "CREATE TABLE pgt_t (a int PRIMARY KEY USING INDEX TABLESPACE pgt_x) TABLESPACE pgt_x",
        "CREATE TABLE pgt_u (a int) TABLESPACE pgt_a",
        "ALTER TABLE ALL IN TABLESPACE pgt_x SET TABLESPACE pgt_a",
      ];
      // The rename is undone with its transaction: the `pg_` rule refuses renaming it back.
      await client.query("BEGIN");
      await client.query(statements[0]!);
      await client.query(statements[1]!);
      await client.query(statements[2]!);
      assert.deepEqual(
        (await client.query(placed)).rows.map(
          (row: { tablespace: string | null }) => row.tablespace,
        ),
        [null, null, "pgt_a"],
      );
      await client.query(statements[3]!);
      assert.deepEqual(
        (await client.query(placed)).rows.map(
          (row: { tablespace: string | null }) => row.tablespace,
        ),
        // The index of the key is not moved by ALL IN TABLESPACE of tables.
        ["pgt_a", null, "pgt_a"],
      );
      for (const [sql, sqlstate] of [
        ["CREATE TABLE pgt_r (a int) TABLESPACE pg_default", "42704"],
        ["ALTER TABLESPACE pgt_x RENAME TO pg_default", "42939"],
      ] as const) {
        await client.query("SAVEPOINT s");
        await assert.rejects(client.query(sql), { code: sqlstate });
        await client.query("ROLLBACK TO SAVEPOINT s");
      }
      await client.query("ROLLBACK");
      const model = await Effect.runPromise(replay([a, ...statements]));
      const tables = new Map(model.tables.map((item) => [item.name, item]));
      assert.equal(tables.get("pgt_t")!.options["postgresql:tablespace"], "pgt_a");
      assert.equal(tables.get("pgt_u")!.options["postgresql:tablespace"], "pgt_a");
      assert.ok(!JSON.stringify(tables.get("pgt_t")!.constraints).includes("tablespace"));
      assert.ok(!JSON.stringify(tables.get("pgt_t")!.columns).includes("tablespace"));
    }),
  );
};
