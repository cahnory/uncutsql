// `extract` without a server: the omissions from plain values, and the scope errors and the
// transaction through the executor over a fake server.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { formatExtractOmissions } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { executor, mysqlExecutor, mysqlProfile } from "../src/index.ts";
import { unitKey } from "../src/inspect.ts";
import { omitUnits } from "../src/omissions.ts";
import { fakeServer, withConnections } from "./fake-server.ts";
import type { Row } from "./fake-server.ts";

const table = (name: string, references: readonly string[] = [], schema?: string) =>
  ({
    columns: [],
    constraints: references.map((target) => ({
      kind: "ForeignKey",
      properties: {
        ...(target.includes(".") ? { database: target.split(".")[0]! } : {}),
        name: `${name}_${target.replace(".", "_")}`,
        table: target.split(".").at(-1)!,
      },
    })),
    identity: schema === undefined ? { name } : { name, schema },
    name,
    options: {},
  }) as DatabaseTable;

const view = (name: string) => ({ identity: { name }, name, query: null });

const lines = (
  schema: DatabaseSchema,
  ...rest: Parameters<typeof omitUnits> extends [string, DatabaseSchema, ...infer R] ? R : never
) => formatExtractOmissions(omitUnits("shop", schema, ...rest).omitted);

test("extract omissions: dependents of a refused table and an omitted database", () => {
  assert.deepEqual(
    lines(
      {
        namespaces: [{ identity: { name: "audit" }, name: "audit", options: {} }],
        tables: [table("child", ["gone"]), table("grandchild", ["child"]), table("t", [], "audit")],
        views: [view("v")],
      },
      [
        {
          kind: "partitioned table",
          name: "shop.gone",
          unit: unitKey("relation", "shop", "gone"),
        },
        { kind: "character set", name: "audit", unit: unitKey("database", "audit") },
      ],
      [
        {
          database: "shop",
          kind: "table",
          readsDatabase: "shop",
          readsName: "grandchild",
          view: "v",
        },
      ],
    ),
    [
      "unsupported character set audit",
      "unsupported partitioned table shop.gone",
      "dependent table audit.t (depends on character set audit)",
      "dependent table shop.child (depends on partitioned table shop.gone)",
      "dependent table shop.grandchild (depends on table shop.child)",
      "dependent view shop.v (depends on table shop.grandchild)",
    ],
  );
});

test("extract omissions: a foreign-key loop, a self-reference, a missing relation and an external function", () => {
  const { omitted, units } = omitUnits(
    "shop",
    {
      tables: [
        table("a", ["b"]),
        table("b", ["a", "b"]),
        table("self", ["self"]),
        table("after", ["a"]),
        table("reader", ["auth.users"]),
      ],
      views: [view("lost"), view("outside")],
    },
    [],
    [
      { database: "shop", readsDatabase: "shop", readsName: "dropped", view: "lost" },
      {
        database: "shop",
        kind: "function",
        readsDatabase: "auth",
        readsName: "f",
        view: "outside",
      },
    ],
  );
  assert.deepEqual(formatExtractOmissions(omitted), [
    "unsupported external function auth.f",
    "unsupported foreign key shop.a.a_b (loop of shop.a, shop.b)",
    "unsupported foreign key shop.b.b_a (loop of shop.a, shop.b)",
    "unsupported view shop.lost (shop.dropped)",
    "dependent table shop.after (depends on foreign key shop.a.a_b)",
    "dependent view shop.outside (depends on external function auth.f)",
  ]);
  assert.ok(!units.has(unitKey("relation", "shop", "self")));
  // The reader of an external table is kept: the table is declared.
  assert.ok(!units.has(unitKey("relation", "shop", "reader")));
});

const target = "mysql://app@localhost/shop";

const databases = ["app", "mysql", "other", "shop", "sys"].map((name) => ({ name }));

/** A server with the databases above and nothing in them. */
const server = (override?: (sql: string) => readonly Row[] | undefined) =>
  fakeServer(
    (sql) => (sql.includes("SCHEMATA ORDER BY") ? databases : []),
    override === undefined ? {} : { override },
  );

const extract = (fake: ReturnType<typeof server>, managedSchemas: readonly string[]) =>
  withConnections(fake.open, () =>
    Effect.runPromise(Effect.result(executor.extract!(target, { managedSchemas }))),
  );

const snapshot = (statements: readonly string[]) =>
  statements.filter((sql) => /TRANSACTION|ROLLBACK|COMMIT|LOCK\(/.test(sql));

const transaction = [
  "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
  "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY",
  "ROLLBACK",
];

test("extract: one read-only snapshot without the lock, ended on success and on failure", async () => {
  const fake = server();
  const done = await extract(fake, ["app"]);
  assert.ok(done._tag === "Success", JSON.stringify(done));
  assert.deepEqual(done.success.notes, ["Not extracted (not in managedSchemas): other"]);
  assert.deepEqual(snapshot(fake.statements), transaction);

  const failing = server((sql) => {
    if (sql.includes("VIEW_TABLE_USAGE")) {
      throw new Error("denied");
    }
    return undefined;
  });
  const failed = await extract(failing, ["app"]);
  assert.ok(failed._tag === "Failure");
  assert.equal(failed.failure.message, "Read what the views read: denied");
  assert.deepEqual(snapshot(failing.statements), transaction);
});

test("extract: a missing managed database and a listed connection database fail", async () => {
  for (const [managed, message] of [
    [
      ["Other"],
      "Database Other is in managedSchemas but the server has no such database; create it or remove it from managedSchemas",
    ],
    [
      ["shop"],
      "Database shop is the connection database, which is always managed; remove it from managedSchemas",
    ],
  ] as const) {
    const fake = server();
    const result = await extract(fake, managed);
    assert.ok(result._tag === "Failure");
    assert.equal(result.failure.message, message);
    assert.ok(!fake.statements.some((sql) => sql.includes("INFORMATION_SCHEMA.TABLES")));
    assert.deepEqual(snapshot(fake.statements), transaction);
  }
});

test("extract: a profile without the member gives an executor without extract", () => {
  const { extract: _extract, ...without } = mysqlProfile;
  assert.equal("extract" in mysqlExecutor(without), false);
  assert.equal(typeof mysqlExecutor(mysqlProfile).extract, "function");
});
