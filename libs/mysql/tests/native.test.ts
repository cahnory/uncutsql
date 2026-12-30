// Native MySQL checks (ADR 0009, Decision 7). All of them live in this file so that `node --test`,
// which runs each file in its own process, starts one server.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import {
  fromDatabaseSchema,
  resolveSemanticSchema,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";
import {
  canonicalCharset,
  canonicalCollation,
  collationCharsets,
  defaultCollations,
} from "../src/model/charsets.ts";
import {
  nonNullFunctionDefaults,
  nonNullKeywordDefaults,
  resolveTableColumns,
} from "../src/semantic/columns.ts";
import { nonReservedKeywords, reservedKeywords } from "../src/tokens.ts";
import { registerBaselineChecks } from "./native/baseline.ts";
import { catalogSnapshot, defaultDatabase } from "./native/catalog.ts";
import type { CatalogSnapshot } from "./native/catalog.ts";
import { registerDataFlowProbes } from "./native/data-flow.ts";
import { registerDataFlowDifferential } from "./native/differential.ts";
import { cacheDirectory, ensureServer, pinnedArchives, serverVersion } from "./native/download.ts";
import { registerExpandContractProbes } from "./native/expand-contract.ts";
import { registerExpandFillContract } from "./native/expand-fill-contract.ts";
import {
  externalKeyCases,
  externalKeySetupRefusals,
  externalTypeCases,
  otherDatabase,
  readExternalCatalog,
} from "./native/externals.ts";
import { registerExtractProbes } from "./native/extract.ts";
import { registerFitDifferential } from "./native/fit-differential.ts";
import { registerFoundationProbes } from "./native/foundations.ts";
import { registerInsertGate0Probes } from "./native/insert-gate0.ts";
import {
  caseModel,
  catalogNames,
  derivedNames,
  migrationScript,
  namingCases,
  refusalCases,
  scriptStatements,
} from "./native/migrations.ts";
import { registerOnlineDdlProbes } from "./native/online-ddl.ts";
import {
  columnType,
  decimalFits,
  decimalRefusals,
  expressionDefaultTypes,
  foreignKeyChildren,
  foreignKeyParents,
  integerBounds,
  integerTypes,
  omit,
  realRefusals,
  stepBeyond,
  store,
  timeFits,
  unusableLiterals,
  usableLiterals,
  yearFits,
  yearRefusals,
  zeroDateTypes,
  zeroLengthTypes,
} from "./native/semantic.ts";
import {
  externalCluster,
  nativeServer,
  offReason,
  pinnedVersion,
  resolveServerConfig,
  serverUnavailable,
  startEmbedded,
} from "./native/server.ts";
import { registerTypeChangeProbes } from "./native/type-changes.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_MYSQL=off`. */
const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

// ---------------------------------------------------------------------------
// 1. Version and settings: always the first test.

const defaultSqlMode =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

native(`the server is the pinned MySQL ${pinnedVersion} with the assumed settings`, async (t) => {
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT VERSION() AS version, @@GLOBAL.sql_mode AS globalSqlMode,
        @@SESSION.sql_mode AS sessionSqlMode, @@character_set_server AS characterSetServer,
        @@collation_server AS collationServer,
        @@default_collation_for_utf8mb4 AS defaultCollationForUtf8mb4,
        @@default_storage_engine AS defaultStorageEngine,
        @@lower_case_table_names AS lowerCaseTableNames`,
    );
    return rows[0];
  });
  assert.ok(row !== undefined);
  t.diagnostic(`lower_case_table_names: ${row["lowerCaseTableNames"]}`);
  const { lowerCaseTableNames: _, ...settings } = row;
  assert.deepEqual(settings, {
    characterSetServer: "utf8mb4",
    collationServer: "utf8mb4_0900_ai_ci",
    defaultCollationForUtf8mb4: "utf8mb4_0900_ai_ci",
    defaultStorageEngine: "InnoDB",
    globalSqlMode: defaultSqlMode,
    sessionSqlMode: defaultSqlMode,
    version: serverVersion,
  });
});

native("the embedded server has no TCP listener and no X plugin", async (t) => {
  const cluster = await server.cluster();
  if (server.config.kind !== "embedded") {
    return;
  }
  assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT @@skip_networking AS skipNetworking, @@socket AS socket,
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.PLUGINS
          WHERE PLUGIN_NAME = 'mysqlx' AND PLUGIN_STATUS = 'ACTIVE') AS activeX`,
    );
    return rows[0];
  });
  assert.deepEqual(
    { activeX: Number(row?.["activeX"]), skipNetworking: Number(row?.["skipNetworking"]) },
    { activeX: 0, skipNetworking: 1 },
  );
  assert.equal(row?.["socket"], cluster.socket);
  t.diagnostic(`embedded MySQL startup: ${Math.round(cluster.startupMs)} ms`);
  t.diagnostic(`server cache: ${cluster.cacheDirectory}`);
});

native("a check's databases are dropped afterward", async () => {
  const cluster = await server.cluster();
  let names: readonly string[] = [];
  await server.withDatabase(async (client) => {
    await client.query("CREATE DATABASE uncutsql_fixture_extra; CREATE TABLE t (a INT)");
    const [rows] = await client.query<RowDataPacket[]>("SELECT DATABASE() AS name");
    names = [String(rows[0]?.["name"]), "uncutsql_fixture_extra"];
  });
  assert.match(names[0] ?? "", new RegExp(`^uncutsql_${process.pid}_\\d+$`));
  const mysql = (await import("mysql2/promise")).default;
  const client = await mysql.createConnection(cluster.connection());
  try {
    const [rows] = await client.query<RowDataPacket[]>("SHOW DATABASES");
    const remaining = rows.map((row) => String(Object.values(row)[0]));
    for (const name of names) {
      assert.ok(!remaining.includes(name), name);
    }
  } finally {
    await client.end();
  }
});

native("a stopped embedded server leaves no directory behind", async () => {
  if (server.config.kind !== "embedded") {
    return;
  }
  const cluster = await startEmbedded();
  assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
  await cluster.stop();
  assert.ok(!existsSync(cluster.directory), cluster.directory);
});

native("stop distinguishes a probe exit from stop-induced termination", async () => {
  if (server.config.kind !== "embedded") {
    return;
  }
  const healthy = await startEmbedded();
  await healthy.stop({ expect: "live" });

  const exited = await startEmbedded();
  const mysql = (await import("mysql2/promise")).default;
  const client = await mysql.createConnection(exited.connection());
  await client.query("SHUTDOWN").catch(() => undefined);
  client.destroy();
  assert.equal(await exited.waitForExit(), 0);
  await assert.rejects(exited.stop({ expect: "live" }), /exited before stop-induced termination/);

  const running = await startEmbedded();
  await assert.rejects(running.stop({ expect: "exit" }), /had not exited before cleanup/);
});

test(
  "a replacement spawn failure preserves ENOENT and is reaped",
  { skip: server.skip, timeout: 30_000 },
  async () => {
    if (server.config.kind !== "embedded") {
      return;
    }
    const root = await mkdtemp(join(tmpdir(), "uncutsql-restart-spawn-"));
    const linkTree = async (source: string, target: string): Promise<void> => {
      await mkdir(target, { recursive: true });
      for (const entry of await readdir(source, { withFileTypes: true })) {
        const from = join(source, entry.name);
        const to = join(target, entry.name);
        if (entry.isDirectory()) {
          await linkTree(from, to);
        } else {
          await symlink(from, to);
        }
      }
    };
    let cluster: Awaited<ReturnType<typeof startEmbedded>> | undefined;
    let client: Connection | undefined;
    try {
      const cached = await ensureServer();
      const basedir = join(root, "server");
      await linkTree(cached, basedir);
      cluster = await startEmbedded({ load: async () => basedir, superviseRestart: true });
      const mysql = (await import("mysql2/promise")).default;
      client = await mysql.createConnection(cluster.connection());
      await rm(join(basedir, "bin", "mysqld"));
      const failure = assert.rejects(cluster.waitForExit(), (error: Error) => {
        assert.equal((error as { readonly code?: string }).code, "ENOENT");
        return true;
      });
      await client.query("RESTART").catch(() => undefined);
      client.destroy();
      client = undefined;
      await failure;
      assert.equal(cluster.restartCount(), 1);
      const stoppedAt = performance.now();
      await cluster.stop();
      assert.ok(performance.now() - stoppedAt < 10_000, "stop waited for the reap timeout");
      assert.equal(cluster.restartCount(), 1, "close must not restart a second time");
      assert.ok(!existsSync(cluster.directory), cluster.directory);
      assert.ok(existsSync(join(cached, "bin", "mysqld")), "the pinned cache was modified");
    } finally {
      client?.destroy();
      await cluster?.stop().catch(() => undefined);
      await rm(root, { force: true, recursive: true });
    }
  },
);

// ---------------------------------------------------------------------------
// 2. Word lists.

native("INFORMATION_SCHEMA.KEYWORDS equals lexer/keywords.ts", async () => {
  const rows = await server.withDatabase(async (client) => {
    const [result] = await client.query<RowDataPacket[]>(
      "SELECT WORD AS word, RESERVED AS reserved FROM INFORMATION_SCHEMA.KEYWORDS",
    );
    return result;
  });
  const wordsWith = (reserved: number) =>
    rows
      .filter((row) => Number(row["reserved"]) === reserved)
      .map((row) => String(row["word"]))
      .toSorted();
  assert.deepEqual([...reservedKeywords].toSorted(), wordsWith(1));
  assert.deepEqual([...nonReservedKeywords].toSorted(), wordsWith(0));
});

// ---------------------------------------------------------------------------
// 3. Collation table.

native(
  "INFORMATION_SCHEMA collations of the subset's charsets equal model/charsets.ts",
  async () => {
    const charsets = Object.keys(defaultCollations);
    const { aliases, collations, defaults } = await server.withDatabase(async (client) => {
      const [defaultRows] = await client.query<RowDataPacket[]>(
        `SELECT CHARACTER_SET_NAME AS charset, DEFAULT_COLLATE_NAME AS collation
        FROM INFORMATION_SCHEMA.CHARACTER_SETS WHERE CHARACTER_SET_NAME IN (?)`,
        [charsets],
      );
      const [collationRows] = await client.query<RowDataPacket[]>(
        `SELECT COLLATION_NAME AS collation, CHARACTER_SET_NAME AS charset
        FROM INFORMATION_SCHEMA.COLLATIONS WHERE CHARACTER_SET_NAME IN (?)`,
        [charsets],
      );
      // The `utf8` alias: the charset and every `utf8_` collation name resolve to `utf8mb3`.
      const aliasNames = Object.keys(collationCharsets)
        .filter((name) => name.startsWith("utf8mb3_"))
        .map((name) => `utf8_${name.slice("utf8mb3_".length)}`);
      const [aliasRows] = await client.query<RowDataPacket[]>(
        [
          "SELECT 'utf8' AS name, CHARSET(CONVERT('a' USING utf8)) AS resolved",
          ...aliasNames.map(
            (name) => `SELECT '${name}', COLLATION(CONVERT('a' USING utf8) COLLATE ${name})`,
          ),
        ].join(" UNION ALL "),
      );
      return { aliases: aliasRows, collations: collationRows, defaults: defaultRows };
    });
    assert.deepEqual(
      defaultCollations,
      Object.fromEntries(defaults.map((row) => [row["charset"], row["collation"]])),
    );
    const byName = (entries: readonly (readonly [string, string])[]) =>
      Object.fromEntries(entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    assert.deepEqual(
      byName(Object.entries(collationCharsets)),
      byName(collations.map((row) => [String(row["collation"]), String(row["charset"])])),
    );
    for (const row of aliases) {
      const name = String(row["name"]);
      const canonical = name === "utf8" ? canonicalCharset(name) : canonicalCollation(name);
      assert.equal(canonical, row["resolved"], name);
    }
  },
);

// ---------------------------------------------------------------------------
// 4. Acceptance oracle.

const fixtures = new URL("./fixtures/schema/", import.meta.url);
const filesOf = (directory: string): readonly string[] =>
  globSync("*.sql", { cwd: new URL(`${directory}/`, fixtures) })
    .map((file) => `${directory}/${file}`)
    .toSorted();
const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");

const schemaDocument = document(schema, trivia);
const parses = (text: string): boolean =>
  Result.isSuccess(Effect.runSync(Effect.result(schemaDocument.decode(text))));
const format = (text: string): string =>
  Effect.runSync(schemaDocument.encode(Effect.runSync(schemaDocument.decode(text))));

const valid = filesOf("valid");
const invalid = filesOf("rejected/invalid");
const outOfScope = filesOf("rejected/out-of-scope");

test("the fixture directories are not empty", () => {
  assert.ok(valid.length >= 5 && invalid.length >= 5 && outOfScope.length >= 5);
});

for (const file of valid) {
  native(`MySQL accepts ${file}`, async () => {
    await server.withDatabase(async (client) => {
      await client.query(source(file));
    });
  });
}

for (const file of outOfScope) {
  native(`MySQL accepts ${file}, which our parser rejects`, async () => {
    assert.equal(parses(source(file)), false);
    await server.withDatabase(async (client) => {
      await client.query(source(file));
    });
  });
}

for (const file of invalid) {
  native(`MySQL rejects ${file}`, async () => {
    await server.withDatabase(async (client) => {
      await assert.rejects(client.query(source(file)), (error: { sqlMessage?: unknown }) => {
        assert.equal(typeof error.sqlMessage, "string");
        return true;
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 5. Formatting fidelity.

/** Runs `text` on a fresh database and snapshots it with every database `text` created. */
const snapshot = (text: string) =>
  server.withDatabase(async (client) => {
    const [before] = await client.query<RowDataPacket[]>("SHOW DATABASES");
    const existing = new Set(before.map((row) => String(Object.values(row)[0])));
    await client.query(text);
    const [after] = await client.query<RowDataPacket[]>("SHOW DATABASES");
    const created = after
      .map((row) => String(Object.values(row)[0]))
      .filter((name) => !existing.has(name));
    return catalogSnapshot(client, created);
  });

native("catalog snapshots tell apart schemas that differ in any compared part", async () => {
  const base = `CREATE DATABASE uncutsql_snapshot_d CHARACTER SET latin1;
    CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE t (a INT NOT NULL AUTO_INCREMENT, b VARCHAR(10) COLLATE utf8mb4_bin DEFAULT 'x',
      c INT AS (d + 1) VIRTUAL, d INT, PRIMARY KEY (a), UNIQUE KEY k (b(4), c DESC),
      INDEX e ((d * 2)), CONSTRAINT f FOREIGN KEY (d) REFERENCES p (id) ON DELETE CASCADE,
      CHECK (b <> '')) ENGINE = InnoDB;
    CREATE VIEW v AS SELECT a FROM t WHERE a > 1`;
  const reference = await snapshot(base);
  assert.deepEqual(await snapshot(base), reference);
  assert.ok(reference.schemata.some((row) => row["name"] === defaultDatabase));
  assert.equal(reference.views.length, 1);
  for (const [from, to] of [
    ["CHARACTER SET latin1", "CHARACTER SET ascii"],
    ["uncutsql_snapshot_d", "uncutsql_snapshot_e"],
    ["a INT NOT NULL", "a BIGINT NOT NULL"],
    ["utf8mb4_bin", "utf8mb4_general_ci"],
    ["'x'", "'y'"],
    ["(d + 1)", "(d + 2)"],
    ["b(4)", "b(5)"],
    ["c DESC", "c"],
    ["UNIQUE KEY k", "UNIQUE KEY j"],
    ["(d * 2)", "(d * 3)"],
    ["ON DELETE CASCADE", "ON DELETE SET NULL"],
    ["b <> ''", "b <> 'z'"],
    ["ENGINE = InnoDB", "ENGINE = InnoDB COLLATE latin1_bin"],
    ["a > 1", "a > 2"],
    ["CREATE VIEW v", "CREATE SQL SECURITY INVOKER VIEW v"],
    ["a > 1", "a > 1 WITH LOCAL CHECK OPTION"],
  ] as const) {
    assert.notDeepEqual(await snapshot(base.replace(from, to)), reference, `${from} → ${to}`);
  }
});

for (const file of valid) {
  native(`${file} and its formatted form give equal catalogs`, async () => {
    const original = source(file);
    const before = await snapshot(original);
    assert.ok(before.tables.length + before.schemata.length > 1, `${file} creates objects`);
    assert.deepEqual(await snapshot(format(original)), before);
  });
}

// ---------------------------------------------------------------------------
// 6. Model fidelity.

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast)));

/** The text of `fromDatabaseSchema` over the JSON round trip of a document's model. */
const restored = (text: string): string =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(text))) as DatabaseSchema),
      (statements) => schemaDocument.encode(statements),
    ),
  );

/** Every resolved column charset and collation of `model` equals the server's; returns their count. */
const assertResolvedCharsets = (model: DatabaseSchema, catalog: CatalogSnapshot): number => {
  let count = 0;
  for (const table of model.tables) {
    for (const column of table.columns) {
      const type = column.dataType as { readonly charset?: string; readonly collation?: string };
      if (type.charset === undefined) {
        continue;
      }
      const row = catalog.columns.find(
        (item) =>
          item["schema"] === (table.identity.schema ?? defaultDatabase) &&
          item["table"] === table.name &&
          item["name"] === column.name,
      );
      assert.ok(row !== undefined, `${table.name}.${column.name} is in the catalog`);
      assert.deepEqual(
        [row["charset"], row["collation"]],
        [type.charset, type.collation],
        `${table.name}.${column.name}`,
      );
      count++;
    }
  }
  return count;
};

for (const file of valid) {
  native(`${file} and its JSON-restored model give equal catalogs and charsets`, async () => {
    const original = source(file);
    const before = await snapshot(original);
    assert.deepEqual(await snapshot(restored(original)), before);
    assertResolvedCharsets(modelOf(original), before);
  });
}

native(
  "VIEW_DEFINITION is the fixture's for its formatted form and its restored model",
  async () => {
    let count = 0;
    for (const file of valid) {
      const original = source(file);
      const before = (await snapshot(original)).views;
      count += before.length;
      assert.deepEqual((await snapshot(format(original))).views, before, file);
      assert.deepEqual((await snapshot(restored(original))).views, before, file);
    }
    assert.ok(count >= 5, `${count} views in the valid fixtures`);
  },
);

native(
  "resolved charsets inherit column ← table ← declared database as the server does",
  async () => {
    const text = `CREATE DATABASE uncutsql_charsets_d CHARACTER SET latin1;
    CREATE TABLE uncutsql_charsets_d.a (x VARCHAR(5), y TEXT COLLATE latin1_bin,
      z CHAR(2) CHARACTER SET utf8mb4, w INT);
    CREATE TABLE uncutsql_charsets_d.b (x VARCHAR(5)) COLLATE ascii_bin;
    CREATE TABLE c (x ENUM('a') CHARACTER SET utf8, y SET('b'), z MEDIUMTEXT) CHARSET utf8mb4;
    CREATE TABLE d (x VARCHAR(3) COLLATE utf8mb4_bin) DEFAULT CHARSET = latin1`;
    const before = await snapshot(text);
    assert.equal(assertResolvedCharsets(modelOf(text), before), 8);
    assert.deepEqual(await snapshot(restored(text)), before);
  },
);

/** The `[database, table, name, unique]` of every index of `model`, as JSON. */
const modelIndexes = (model: DatabaseSchema): readonly string[] =>
  model.tables.flatMap((table) =>
    (table.indexes ?? []).map((index) =>
      JSON.stringify([
        table.identity.schema ?? defaultDatabase,
        table.name,
        index.name,
        index.unique,
      ]),
    ),
  );

/** The same for the server's indexes but PRIMARY; foreign keys add implicit ones. */
const catalogIndexes = (catalog: CatalogSnapshot): ReadonlySet<string> =>
  new Set(
    catalog.statistics
      .filter((row) => row["name"] !== "PRIMARY")
      .map((row) =>
        JSON.stringify([row["schema"], row["table"], row["name"], Number(row["nonUnique"]) === 0]),
      ),
  );

native("model index names are the server's, derived UNIQUE names included", async () => {
  for (const file of valid) {
    const text = source(file);
    const names = catalogIndexes(await snapshot(text));
    for (const item of modelIndexes(modelOf(text))) {
      assert.ok(names.has(item), `${file}: ${item}`);
    }
  }
  const text = `CREATE TABLE t (a INT UNIQUE, b INT, UNIQUE (a), UNIQUE (a, b), INDEX A_4 (b),
    UNIQUE (A), UNIQUE ((b + 1)), UNIQUE ((a + 1)));
    CREATE UNIQUE INDEX a_6 ON t (b DESC);
    CREATE TABLE u (b INT, INDEX b_2 (b), UNIQUE (b), UNIQUE (b))`;
  const model = modelOf(text);
  assert.deepEqual(
    model.tables[0]!.indexes!.map((index) => index.name),
    ["a", "a_2", "a_3", "A_4", "a_5", "functional_index", "functional_index_2", "a_6"],
  );
  // An earlier declared name is skipped; a later one would be ER_DUP_KEYNAME (database tests).
  assert.deepEqual(
    model.tables[1]!.indexes!.map((index) => index.name),
    ["b_2", "b", "b_3"],
  );
  assert.deepEqual(new Set(modelIndexes(model)), catalogIndexes(await snapshot(text)));
});

// ---------------------------------------------------------------------------
// 7. Migrations (ADR 0010 Decision 8), item 1: derived names.

for (const file of valid) {
  native(`${file}: server-assigned CHECK, foreign-key and index names are names.ts's`, async () => {
    const text = format(source(file));
    assert.deepEqual(
      catalogNames(await snapshot(text), modelOf(text)),
      derivedNames(modelOf(text)),
    );
  });
}

for (const { name, sql } of namingCases) {
  native(`derived names: ${name}`, async () => {
    const text = format(sql);
    const expected = derivedNames(modelOf(text));
    assert.ok(expected.length > 0);
    assert.deepEqual(catalogNames(await snapshot(text), modelOf(text)), expected);
  });
}

const diagnosticCodes = (text: string): readonly string[] => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast))),
  );
  assert.ok(Result.isFailure(result), "the model rejects the schema");
  return (result.failure as SchemaDiffError).diagnostics.map((item) => item.code);
};

for (const { code, equivalent, error, sql } of refusalCases) {
  native(
    `derived names: ${code} matches the server (${sql.split("\n").at(-1)!.trim()})`,
    async () => {
      assert.deepEqual(diagnosticCodes(sql), [code]);
      if (error !== undefined) {
        await assert.rejects(snapshot(sql), (thrown: { code?: unknown }) => {
          assert.equal(thrown.code, error);
          return true;
        });
        return;
      }
      // The server's names follow the statement form: the same model built from `equivalent`
      // gets supportIndexes, and `sql` gets other names.
      const model = modelOf(equivalent!);
      assert.deepEqual(catalogNames(await snapshot(equivalent!), model), derivedNames(model));
      assert.notDeepEqual(catalogNames(await snapshot(sql), model), derivedNames(model));
    },
  );
}

// ---------------------------------------------------------------------------
// 8. Migrations, items 2 and 3: corpus migrations and pair cases. Statements run one at a time.

/** Runs each statement of a script on its own, as the driver will. */
const execute = async (client: Connection, script: string) => {
  for (const statement of scriptStatements(script)) {
    await client.query(statement);
  }
};

/** The databases a model declares. */
const databasesOf = (...models: readonly DatabaseSchema[]): readonly string[] => [
  ...new Set(models.flatMap((model) => (model.namespaces ?? []).map((item) => item.name))),
];

const emptySnapshot = () => server.withDatabase((client) => catalogSnapshot(client, []));

for (const file of valid) {
  native(`${file}: empty → fixture → empty migrates to the fresh catalogs`, async () => {
    const model = modelOf(source(file));
    const empty = modelOf("");
    const fresh = await snapshot(source(file));
    const databases = databasesOf(model);
    const [migrated, emptied] = await server.withDatabase(async (client) => {
      await execute(client, migrationScript(empty, model));
      const up = await catalogSnapshot(client, databases);
      await execute(client, migrationScript(model, empty));
      return [up, await catalogSnapshot(client, databases)] as const;
    });
    assert.deepEqual(migrated, fresh);
    assert.deepEqual(emptied, await emptySnapshot());
  });
}

native("foreign-key cycles are created through phase 9 and dropped through phase 4", async () => {
  // No schema document can declare a cycle, so the up migration builds it.
  const model =
    modelOf(`CREATE TABLE x (id INT PRIMARY KEY, y INT, FOREIGN KEY (y) REFERENCES y (id));
    CREATE TABLE y (id INT PRIMARY KEY, x INT, CONSTRAINT yx FOREIGN KEY (x) REFERENCES x (id));
    CREATE TABLE z (id INT PRIMARY KEY, up INT, FOREIGN KEY (up) REFERENCES z (id))`);
  const empty = modelOf("");
  const up = migrationScript(empty, model);
  const down = migrationScript(model, empty);
  assert.match(up, /^ALTER TABLE y ADD CONSTRAINT yx FOREIGN KEY/m);
  assert.match(down, /^ALTER TABLE \w+ DROP FOREIGN KEY/m);
  const [names, emptied] = await server.withDatabase(async (client) => {
    await execute(client, up);
    const names = catalogNames(await catalogSnapshot(client, []), model);
    await execute(client, down);
    return [names, await catalogSnapshot(client, [])] as const;
  });
  assert.deepEqual(names, derivedNames(model));
  assert.deepEqual(emptied, await emptySnapshot());
});

// Drop guards (ADR 0010 Decision 4): the check passes on an empty table or an all-NULL column
// and the drop proceeds; otherwise it fails before any other statement.

native("drop guards: an empty table and an all-NULL column let the drops proceed", async () => {
  const before = modelOf("CREATE TABLE audit (a INT); CREATE TABLE account (id INT, note TEXT)");
  const after = modelOf("CREATE TABLE account (id INT)");
  const script = migrationScript(before, after, {
    "account.note": { action: "drop_if_empty" },
    audit: { action: "drop_if_empty" },
  });
  assert.match(script, /^ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK \(FALSE\);$/m);
  const migrated = await server.withDatabase(async (client) => {
    await client.query(
      format("CREATE TABLE audit (a INT); CREATE TABLE account (id INT, note TEXT)"),
    );
    await client.query("INSERT INTO account (id, note) VALUES (1, NULL)");
    await execute(client, script);
    return catalogSnapshot(client, []);
  });
  // The guards vanished with the drops.
  assert.deepEqual(migrated, await snapshot("CREATE TABLE account (id INT)"));
});

for (const [label, seed] of [
  ["a nonempty table", "INSERT INTO audit (a) VALUES (1)"],
  ["a non-NULL column", "INSERT INTO account (id, note) VALUES (1, 'kept')"],
] as const) {
  native(`drop guards: ${label} fails the guard with nothing dropped`, async () => {
    const sql = "CREATE TABLE audit (a INT); CREATE TABLE account (id INT, note TEXT)";
    const before = modelOf(sql);
    const after = modelOf("CREATE TABLE account (id INT)");
    const script = migrationScript(before, after, {
      "account.note": { action: "drop_if_empty" },
      audit: { action: "drop_if_empty" },
    });
    const [initial, failed] = await server.withDatabase(async (client) => {
      await client.query(format(sql));
      await client.query(seed);
      const initial = await catalogSnapshot(client, []);
      const failure = await execute(client, script).then(
        () => undefined,
        (error: Error) => error,
      );
      assert.match(
        String(failure?.message),
        /^Check constraint '__uncutsql_guard_\d' is violated\.$/,
      );
      // Drop the guards already added, as the driver does, then compare.
      for (const statement of scriptStatements(script).filter((line) =>
        line.includes("__uncutsql_guard_"),
      )) {
        const [, table, name] = /^ALTER TABLE (\S+) ADD CONSTRAINT (\S+)/.exec(statement)!;
        await client.query(`ALTER TABLE ${table} DROP CHECK ${name}`).catch(() => undefined);
      }
      return [initial, await catalogSnapshot(client, [])] as const;
    });
    assert.deepEqual(failed, initial);
  });
}

const migrationCases = new URL("./fixtures/migrations/", import.meta.url);
const pairCases = globSync("*/expected.sql", { cwd: migrationCases })
  .map((file) => file.slice(0, -"/expected.sql".length))
  .toSorted();

for (const name of pairCases) {
  native(
    `pair case ${name}: the up script turns the seeded before into the fresh after, and down.sql (or reverse.sql) back`,
    async () => {
      const directory = new URL(`${name}/`, migrationCases);
      const read = (file: string) => {
        const url = new URL(file, directory);
        return existsSync(url) ? readFileSync(url, "utf8") : undefined;
      };
      const before = caseModel(directory, "before");
      const after = caseModel(directory, "after");
      const script = readFileSync(new URL("expected.sql", directory), "utf8");
      const down = read("down.sql") ?? read("reverse.sql");
      // A down script whose first drop guard must fail on the migrated rows.
      const refused = read("down-refused.txt")?.trim();
      const fresh = await snapshot(read("after.sql")!);
      const databases = databasesOf(before, after);
      const { checks, migrated, restored } = await server.withDatabase(async (client) => {
        await client.query(read("before.sql")!);
        const seed = read("seed.sql");
        if (seed !== undefined) {
          await client.query(seed);
        }
        await execute(client, script);
        const migrated = await catalogSnapshot(client, databases);
        const check = read("check.sql");
        const [results] = check === undefined ? [[]] : await client.query<RowDataPacket[][]>(check);
        if (refused !== undefined) {
          await assert.rejects(execute(client, down!), { message: refused });
          // The guard failed first: nothing was applied.
          assert.deepEqual(await catalogSnapshot(client, databases), migrated);
          return { checks: results, migrated, restored: undefined };
        }
        if (down !== undefined) {
          await execute(client, down);
        }
        const restored = down === undefined ? undefined : await catalogSnapshot(client, databases);
        return { checks: results, migrated, restored };
      });
      assert.deepEqual(migrated, fresh);
      if (restored !== undefined) {
        // The down script restores the fresh before snapshot.
        assert.deepEqual(restored, await snapshot(read("before.sql")!));
      }
      const rows = (Array.isArray(checks[0]) ? checks : [checks]) as RowDataPacket[][];
      assert.ok(rows.length > 0);
      for (const result of rows) {
        assert.deepEqual(
          result.map((row) => Number(row["ok"])),
          [1],
        );
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Configuration: the environment switches and the errors of a missing server.

test("configuration: the embedded server is the default", () => {
  assert.deepEqual(resolveServerConfig({}), { kind: "embedded" });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL: "", UNCUTSQL_MYSQL_URL: " " }), {
    kind: "embedded",
  });
});

test("configuration: UNCUTSQL_MYSQL=off skips with a visible reason", () => {
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL: "off" }), {
    kind: "off",
    reason: "UNCUTSQL_MYSQL=off: native MySQL tests are disabled (unset it to run them)",
  });
  assert.equal(
    resolveServerConfig({ UNCUTSQL_MYSQL: "off", UNCUTSQL_MYSQL_URL: "mysql://u@h" }).kind,
    "off",
  );
  assert.throws(() => resolveServerConfig({ UNCUTSQL_MYSQL: "no" }), /must be "off" or unset/);
  const off = nativeServer({ UNCUTSQL_MYSQL: "off" });
  assert.equal(off.skip, offReason);
  assert.equal(server.skip, process.env["UNCUTSQL_MYSQL"] === "off" ? offReason : false);
  return assert.rejects(off.cluster(), { message: offReason });
});

test("configuration: UNCUTSQL_MYSQL_URL selects an external server", () => {
  const url = "mysql://user:se%40cret@db.example:3307";
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL_URL: url }), { kind: "external", url });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL_URL: "mysql://root@localhost/" }), {
    kind: "external",
    url: "mysql://root@localhost/",
  });
  for (const bad of [
    "postgres://user@h",
    "mysqlx://user@h",
    "mysql://h:3306",
    "mysql://user@h/db",
    "mysql://user@h?ssl=true",
    "not a url",
  ]) {
    assert.throws(
      () => resolveServerConfig({ UNCUTSQL_MYSQL_URL: bad }),
      /UNCUTSQL_MYSQL_URL must be mysql:\/\/user\[:password\]@host\[:port\]/,
      bad,
    );
  }
  assert.deepEqual(externalCluster(url).connection("uncutsql_1"), {
    database: "uncutsql_1",
    flags: ["-IGNORE_SPACE"],
    host: "db.example",
    multipleStatements: true,
    password: "se@cret",
    port: 3307,
    user: "user",
  });
  assert.equal(externalCluster("mysql://root@localhost").connection().port, 3306);
});

test("configuration: a failing start reports the underlying error and the remedy", async () => {
  const missing = new Error("network unreachable");
  await assert.rejects(
    startEmbedded({
      load: async () => {
        throw missing;
      },
    }),
    (error: Error) => {
      assert.equal(error.cause, missing);
      assert.match(error.message, /could not start: network unreachable/);
      assert.match(error.message, /network access/);
      assert.match(error.message, /UNCUTSQL_MYSQL_URL/);
      assert.match(error.message, /UNCUTSQL_MYSQL=off/);
      return true;
    },
  );
  assert.match(serverUnavailable(undefined, ["[ERROR] mysqld: boom"]).message, /mysqld: boom/);
});

test("configuration: a spawn failure preserves the original ENOENT cause", async () => {
  const empty = await mkdtemp(join(tmpdir(), "uncutsql-empty-server-"));
  try {
    await assert.rejects(
      startEmbedded({ load: async () => empty, timeoutMs: 1_000 }),
      (error: Error) => {
        assert.equal((error.cause as { readonly code?: string }).code, "ENOENT");
        assert.match(error.message, /ENOENT/);
        assert.doesNotMatch(error.message, /exited with code -2/);
        return true;
      },
    );
  } finally {
    await rm(empty, { force: true, recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Downloader: pinned archives, checksum and cache, without network access.

test("download: darwin-arm64 is pinned with a SHA-256", () => {
  const archive = pinnedArchives["darwin-arm64"];
  assert.ok(archive !== undefined, "darwin-arm64 has no pinned archive");
  assert.match(archive.file, new RegExp(`^mysql-${pinnedVersion.replaceAll(".", "\\.")}-macos`));
  assert.match(archive.sha256, /^[0-9a-f]{64}$/);
});

test("download: an unpinned platform fails with the remedy", async () => {
  await assert.rejects(ensureServer({ archives: {}, platform: "plan9-mips" }), (error: Error) => {
    assert.match(error.message, /No MySQL 8\.4\.13\.1 archive is pinned for platform plan9-mips/);
    assert.match(error.message, /UNCUTSQL_MYSQL_URL/);
    assert.match(error.message, /UNCUTSQL_MYSQL=off/);
    return true;
  });
});

const fakeFetch =
  (body: Uint8Array<ArrayBuffer>, calls: string[]): typeof fetch =>
  async (input) => {
    calls.push(String(input));
    return new Response(body);
  };

test("download: a checksum mismatch deletes the archive and fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mysql-test-"));
  try {
    const archives = { "test-x": { file: "server.tar.gz", sha256: "0".repeat(64) } };
    const calls: string[] = [];
    await assert.rejects(
      ensureServer({
        archives,
        fetch: fakeFetch(new TextEncoder().encode("not a server"), calls),
        platform: "test-x",
        root,
      }),
      (error: Error) => {
        assert.match(error.message, /SHA-256 mismatch for server\.tar\.gz/);
        assert.match(error.message, /UNCUTSQL_MYSQL_URL/);
        return true;
      },
    );
    assert.deepEqual(calls, ["https://cdn.mysql.com/Downloads/MySQL-8.4/server.tar.gz"]);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("download: a verified archive is extracted into the cache and reused", async () => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mysql-test-"));
  try {
    const source = join(root, "source");
    mkdirSync(join(source, "mysql-test", "bin"), { recursive: true });
    writeFileSync(join(source, "mysql-test", "bin", "mysqld"), "");
    const tarball = join(root, "server.tar.gz");
    const tar = spawnSync("tar", ["-czf", tarball, "-C", source, "mysql-test"]);
    assert.equal(tar.status, 0, String(tar.stderr));
    const body = new Uint8Array(readFileSync(tarball));
    await rm(source, { recursive: true });
    await rm(tarball);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const archives = { "test-x": { file: "server.tar.gz", sha256 } };
    const calls: string[] = [];
    const options = { archives, fetch: fakeFetch(body, calls), platform: "test-x", root };
    const first = await ensureServer(options);
    assert.equal(first, cacheDirectory("test-x", root));
    assert.equal(first, join(root, `${pinnedVersion}-test-x`));
    assert.ok(existsSync(join(first, "bin", "mysqld")));
    assert.equal(await ensureServer(options), first);
    assert.equal(calls.length, 1);
    assert.deepEqual(await readdir(root), [`${pinnedVersion}-test-x`]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("download: a corrupt archive fails at extraction with the remedy", async () => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mysql-test-"));
  try {
    const body = new TextEncoder().encode("not a tarball");
    const sha256 = createHash("sha256").update(body).digest("hex");
    await assert.rejects(
      ensureServer({
        archives: { "test-x": { file: "server.tar.gz", sha256 } },
        fetch: fakeFetch(body, []),
        platform: "test-x",
        root,
      }),
      /Could not extract server\.tar\.gz with the system tar[\s\S]*UNCUTSQL_MYSQL=off/,
    );
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Semantic probes 1 to 5 (ADR 0011, Decision 7): the domains of `src/semantic/column-type.ts`.

native("semantic probe 1: the settings the resolver asserts", async () => {
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT CAST(@@SESSION.sql_mode AS CHAR) AS sqlMode,
        CAST(@@explicit_defaults_for_timestamp AS CHAR) AS explicitDefaults,
        CAST(@@restrict_fk_on_non_standard_key AS CHAR) AS restrictForeignKeys`,
    );
    return rows[0];
  });
  assert.deepEqual(row, {
    explicitDefaults: "1",
    restrictForeignKeys: "1",
    sqlMode: defaultSqlMode,
  });
});

native(
  "semantic probe 2: integer bounds are stored exactly, and one beyond each fails",
  async () => {
    await server.withDatabase(async (client) => {
      for (const { bits, name } of integerTypes) {
        for (const unsigned of [false, true]) {
          const type = unsigned ? `${name} unsigned` : name;
          const { maximum, minimum } = integerBounds(bits, unsigned);
          assert.equal(await store(client, type, minimum), minimum, type);
          assert.equal(await store(client, type, maximum), maximum, type);
          await assert.rejects(store(client, type, stepBeyond(minimum, -1)), Error, type);
          await assert.rejects(store(client, type, stepBeyond(maximum, 1)), Error, type);
        }
      }
    });
  },
);

native(
  "semantic probe 3: BOOLEAN is tinyint(1), which stores 5, -128 and 127 but not 128",
  async () => {
    await server.withDatabase(async (client) => {
      assert.equal(await columnType(client, "BOOLEAN"), "tinyint(1)");
      assert.equal(await store(client, "BOOLEAN", "5"), "5");
      assert.equal(await store(client, "BOOLEAN", "-128"), "-128");
      assert.equal(await store(client, "BOOLEAN", "127"), "127");
      await assert.rejects(store(client, "BOOLEAN", "128"), Error, "128");
    });
  },
);

native(
  "semantic probe 4: decimal(5, 2) bounds, and float and double refuse overflow and non-finite text",
  async () => {
    await server.withDatabase(async (client) => {
      for (const [literal, expected] of decimalFits) {
        assert.equal(await store(client, "decimal(5,2)", literal), expected, literal);
      }
      for (const literal of decimalRefusals) {
        await assert.rejects(store(client, "decimal(5,2)", literal), Error, literal);
      }
      for (const [type, literal] of realRefusals) {
        await assert.rejects(store(client, type, literal), Error, `${type} ${literal}`);
      }
    });
  },
);

native("semantic probe 4b: CHAR(0) and VARCHAR(0) store only the empty text", async () => {
  await server.withDatabase(async (client) => {
    for (const type of zeroLengthTypes) {
      assert.equal(await store(client, type, ""), "", type);
      for (const value of ["x", "😀"]) {
        await assert.rejects(store(client, type, value), Error, `${type} ${value}`);
      }
    }
  });
});

native("enum and set labels in the model are the labels MySQL returns", async () => {
  const columns = [
    "a ENUM('a ', ' b', 'c\\t', 'D  ', '　 ')",
    "b ENUM('x ') COLLATE utf8mb4_bin",
    "s SET('s ', ' t ')",
  ];
  const source = `CREATE TABLE t (${columns.join(", ")})`;
  const labels = modelOf(source).tables[0]!.columns.map(
    ({ dataType }) => (dataType as unknown as { readonly values: readonly string[] }).values,
  );
  await server.withDatabase(async (client) => {
    await client.query(source);
    for (const [index, name] of ["a", "b", "s"].entries()) {
      const returned: string[] = [];
      for (let member = 0; member < labels[index]!.length; member++) {
        await client.query("DELETE FROM t");
        // An `enum` member by its 1-based index, a `set` member by its bit.
        await client.query(`INSERT INTO t (${name}) VALUES (?)`, [
          name === "s" ? 2 ** member : member + 1,
        ]);
        const [rows] = await client.query<RowDataPacket[]>(`SELECT ${name} AS v FROM t`);
        returned.push(String(rows[0]?.["v"]));
      }
      assert.deepEqual(returned, labels[index], name);
    }
  });
});

native("semantic probe 5: TIME and YEAR bounds, and zero dates fail", async () => {
  await server.withDatabase(async (client) => {
    for (const [literal, expected] of timeFits) {
      assert.equal(await store(client, "time", literal), expected, literal);
    }
    for (const [literal, expected] of yearFits) {
      assert.equal(await store(client, "year", literal), expected, String(literal));
    }
    for (const literal of yearRefusals) {
      await assert.rejects(store(client, "year", literal), Error, literal);
    }
    for (const type of zeroDateTypes) {
      await assert.rejects(store(client, type, "0000-00-00"), Error, type);
    }
  });
});

// ---------------------------------------------------------------------------
// 10. Semantic probes 6 to 13 (ADR 0011, Decision 7): the facts of `src/semantic/columns.ts`.

/** The resolved omission of column `v` in the table `omit` creates. */
const resolvedOmission = (definition: string) =>
  resolveTableColumns(modelOf(`CREATE TABLE probe (id int, v ${definition})`).tables[0]!, [])
    .columns[1]!.insert.omission;

/** The rows of `probe`, ordered by `x`. */
const probeRow = async (client: Connection, columns: string) => {
  const [rows] = await client.query<RowDataPacket[]>(`SELECT ${columns} FROM probe ORDER BY x`);
  return rows;
};

native("semantic probe 6: fitting literal defaults are stored, and counterparts fail", async () => {
  await server.withDatabase(async (client) => {
    for (const [definition, expected] of usableLiterals) {
      assert.deepEqual(
        resolvedOmission(definition),
        { status: "known", value: "allowed" },
        definition,
      );
      assert.deepEqual(await omit(client, definition), { stored: expected }, definition);
    }
    for (const [definition, failed] of unusableLiterals) {
      assert.equal(resolvedOmission(definition).status, "conditional", definition);
      assert.deepEqual(await omit(client, definition), { failed }, definition);
    }
  });
});

native(
  "semantic probe 7: now needs the column's precision, and listed functions store a value",
  async () => {
    await server.withDatabase(async (client) => {
      assert.deepEqual(await omit(client, "datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP"), {
        failed: "create",
      });
      const definitions = [
        "datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
        "timestamp NOT NULL DEFAULT NOW()",
        ...Object.entries(nonNullKeywordDefaults).flatMap(([name, functions]) =>
          functions.map((item) => `${expressionDefaultTypes[name]} NOT NULL DEFAULT (${item})`),
        ),
        ...Object.entries(nonNullFunctionDefaults).flatMap(([name, functions]) =>
          functions.map((item) => `${expressionDefaultTypes[name]} NOT NULL DEFAULT (${item}())`),
        ),
      ];
      for (const definition of definitions) {
        assert.deepEqual(
          resolvedOmission(definition),
          { status: "known", value: "allowed" },
          definition,
        );
        const outcome = await omit(client, definition);
        assert.ok("stored" in outcome && outcome.stored !== null, definition);
      }
    });
  },
);

native(
  "semantic probe 8: omission without a default fails on NOT NULL, stores NULL otherwise",
  async () => {
    await server.withDatabase(async (client) => {
      assert.deepEqual(await omit(client, "int NOT NULL"), { failed: "insert" });
      assert.deepEqual(await omit(client, "int"), { stored: null });
      assert.deepEqual(await omit(client, "timestamp"), { stored: null });
    });
  },
);

native(
  "semantic probes 9 and 10: AUTO_INCREMENT generates on omission and NULL; NULL updates fail",
  async () => {
    await server.withDatabase(async (client) => {
      // Every AUTO_INCREMENT column is stored NOT NULL, even declared without NOT NULL or with
      // NULL, which the resolver derives (ADR 0011 Decision 2 item 1).
      for (const definition of [
        "v int AUTO_INCREMENT PRIMARY KEY",
        "v int AUTO_INCREMENT UNIQUE",
        "v int NULL AUTO_INCREMENT, UNIQUE (v)",
      ]) {
        const create = `CREATE TABLE probe (${definition}, x int)`;
        const resolved = resolveTableColumns(modelOf(create).tables[0]!, []).columns[0]!;
        assert.deepEqual(resolved.readNullable, { status: "known", value: false }, definition);
        assert.deepEqual(
          resolved.update.explicitNull,
          { status: "known", value: "rejected" },
          definition,
        );
        await client.query(create);
        const [nullable] = await client.query<RowDataPacket[]>(
          `SELECT IS_NULLABLE AS value FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'probe' AND COLUMN_NAME = 'v'`,
        );
        assert.equal(nullable[0]?.["value"], "NO", definition);
        const key = definition;
        await client.query("INSERT INTO probe (x) VALUES (1)");
        await client.query("INSERT INTO probe (v, x) VALUES (NULL, 2)");
        await client.query("INSERT INTO probe (v, x) VALUES (10, 3)");
        await client.query("UPDATE probe SET v = 20 WHERE x = 3");
        assert.deepEqual(
          (await probeRow(client, "CAST(v AS CHAR) AS v")).map((row) => row["v"]),
          ["1", "2", "20"],
          key,
        );
        // Probe 10.
        await assert.rejects(client.query("UPDATE probe SET v = NULL WHERE x = 1"), Error, key);
        await client.query("DROP TABLE probe");
      }
    });
  },
);

native("semantic probe 11: generated columns refuse values, NULL and updates", async () => {
  await server.withDatabase(async (client) => {
    for (const storage of ["VIRTUAL", "STORED"]) {
      await client.query(`CREATE TABLE probe (x int, v int AS (x + 1) ${storage})`);
      await assert.rejects(client.query("INSERT INTO probe (x, v) VALUES (1, 5)"), Error, storage);
      await assert.rejects(
        client.query("INSERT INTO probe (x, v) VALUES (1, NULL)"),
        Error,
        storage,
      );
      await client.query("INSERT INTO probe (x) VALUES (1)");
      await assert.rejects(client.query("UPDATE probe SET v = 3"), Error, storage);
      await client.query("DROP TABLE probe");
    }
  });
});

native(
  "semantic probe 12: ON UPDATE keeps an explicit value and refreshes an unset column",
  async () => {
    await server.withDatabase(async (client) => {
      await client.query(
        `CREATE TABLE probe (x int, v datetime(6) NOT NULL
          DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6))`,
      );
      await client.query("INSERT INTO probe (x) VALUES (1)");
      await client.query("UPDATE probe SET x = 2, v = '2000-01-01 00:00:00'");
      const value = async () => String((await probeRow(client, "CAST(v AS CHAR) AS v"))[0]?.["v"]);
      assert.equal(await value(), "2000-01-01 00:00:00.000000");
      await client.query("UPDATE probe SET x = 3");
      assert.notEqual(await value(), "2000-01-01 00:00:00.000000");
    });
  },
);

native(
  "semantic probe 13: AUTO_INCREMENT or a generated column with DEFAULT fails at CREATE TABLE",
  async () => {
    await server.withDatabase(async (client) => {
      for (const definition of [
        "v int AUTO_INCREMENT DEFAULT 1 PRIMARY KEY",
        "x int, v int GENERATED ALWAYS AS (x) VIRTUAL DEFAULT 1",
        "x int, v int DEFAULT 1 GENERATED ALWAYS AS (x) STORED",
      ]) {
        await assert.rejects(client.query(`CREATE TABLE probe (${definition})`), Error, definition);
      }
    });
  },
);

// ---------------------------------------------------------------------------
// 11. Semantic probe 14 (ADR 0011, Decision 7): the foreign keys of `src/semantic/keys.ts`.

native(
  "semantic probe 14: permuted, non-unique, prefix and view targets fail; unique and cross-database succeed",
  async () => {
    await server.withDatabase(async (client) => {
      await client.query(foreignKeyParents);
      for (const [child, accepted] of foreignKeyChildren) {
        // `toDatabaseSchema` refuses a view target: the model's foreign key is retargeted instead.
        const view = child.includes("REFERENCES v ");
        const model = modelOf(
          `${foreignKeyParents}\n${child.replace("REFERENCES v ", "REFERENCES p ")};`,
        );
        const tables = model.tables.map((item) =>
          view && item.name === "c"
            ? {
                ...item,
                constraints: item.constraints.map((constraint) => ({
                  ...constraint,
                  properties: { ...constraint.properties, table: "v" },
                })),
              }
            : item,
        );
        const relation = Effect.runSync(
          resolveSemanticSchema({ ...model, tables }),
        ).schema.relations.find(({ name }) => name === "c");
        assert.ok(relation !== undefined && "foreignKeys" in relation, child);
        assert.equal(
          relation.foreignKeys[0]?.target.status,
          accepted ? "resolved" : "unresolved",
          child,
        );
        if (accepted) {
          await client.query(child);
          await client.query("DROP TABLE c");
        } else {
          await assert.rejects(client.query(child), Error, child);
        }
      }
    });
  },
);

// MYF-03 (ADR 0065 Decision 10.4): raw native facts for external-table keys and catalog checks.
native(
  "MYF-03 externals: InnoDB target eligibility matches exact ordered full-column unique keys",
  async () => {
    await server.withDatabase(async (client) => {
      const [settings] = await client.query<RowDataPacket[]>(
        "SELECT CAST(@@SESSION.restrict_fk_on_non_standard_key AS CHAR) AS restrictForeignKeys",
      );
      assert.equal(settings[0]?.["restrictForeignKeys"], "1");
      for (const item of externalKeyCases) {
        await client.query(item.setup);
        for (const child of item.children) {
          if (child.errno === undefined) {
            await client.query(child.sql);
            await client.query("DROP TABLE c_case");
          } else {
            await assert.rejects(
              client.query(child.sql),
              { errno: child.errno },
              `${item.name}: ${child.sql}`,
            );
          }
        }
      }
      for (const refusal of externalKeySetupRefusals) {
        await assert.rejects(client.query(refusal.sql), { errno: refusal.errno }, refusal.sql);
      }
    });
  },
);

// MYF-03 (user decision 2026-12-24): the proven foreign-key column type alignment the static
// generate rule follows for managed and external targets alike. Every refusal is errno 3780,
// the only incompatibility errno the probes observed; INT(n) display width and UNSIGNED on
// DECIMAL are raw SQL here because the schema grammar refuses them.
native(
  "MYF-03 externals: foreign-key column types align as the proven server behavior",
  async () => {
    await server.withDatabase(async (client) => {
      for (const item of externalTypeCases) {
        await client.query(item.setup);
        for (const child of item.children) {
          if (child.errno === undefined) {
            await client.query(child.sql);
            await client.query("DROP TABLE c_case");
          } else {
            await assert.rejects(
              client.query(child.sql),
              { errno: child.errno },
              `${item.name}: ${child.sql}`,
            );
          }
        }
        await client.query("DROP TABLE p_type");
      }
    });
  },
);

native(
  "MYF-03 externals: INFORMATION_SCHEMA preserves table kinds and ordered key parts",
  async () => {
    await server.withDatabase(async (client) => {
      for (const item of externalKeyCases) {
        await client.query(item.setup);
      }
      const catalog = await readExternalCatalog(client);
      const statistics = (table: string) =>
        catalog.statistics.filter((row) => row["tbl"] === table);

      assert.deepEqual(
        catalog.tables.find((row) => row["name"] === "p_myisam"),
        {
          db: "<default>",
          engine: "MyISAM",
          name: "p_myisam",
          options: "",
          type: "BASE TABLE",
        },
      );
      assert.deepEqual(
        catalog.tables.find((row) => row["name"] === "p_view"),
        { db: "<default>", engine: null, name: "p_view", options: null, type: "VIEW" },
      );
      assert.deepEqual(
        catalog.tables.find((row) => row["name"] === "p_cross"),
        {
          db: otherDatabase,
          engine: "InnoDB",
          name: "p_cross",
          options: "",
          type: "BASE TABLE",
        },
      );
      assert.deepEqual(
        catalog.tables.find((row) => row["name"] === "p_partitioned"),
        {
          db: "<default>",
          engine: "InnoDB",
          name: "p_partitioned",
          options: "partitioned",
          type: "BASE TABLE",
        },
      );
      assert.deepEqual(
        catalog.columns.filter((row) => row["tbl"] === "p_prefix"),
        [
          {
            charset: "utf8mb4",
            collation: "utf8mb4_0900_ai_ci",
            db: "<default>",
            name: "a",
            nullable: "NO",
            position: 1,
            tbl: "p_prefix",
            type: "varchar(20)",
          },
        ],
      );
      assert.deepEqual(
        catalog.columns
          .filter((row) => row["tbl"] === "p_primary")
          .map((row) => [
            row["db"],
            row["position"],
            row["name"],
            row["type"],
            row["nullable"],
            row["charset"],
            row["collation"],
          ]),
        [
          ["<default>", 1, "a", "int", "NO", null, null],
          ["<default>", 2, "b", "int", "NO", null, null],
        ],
      );
      assert.deepEqual(
        catalog.columns
          .filter((row) => row["tbl"] === "p_cross")
          .map((row) => [row["db"], row["position"], row["name"], row["type"]]),
        [
          [otherDatabase, 1, "a", "int"],
          [otherDatabase, 2, "b", "int"],
        ],
      );

      assert.deepEqual(statistics("p_primary"), [
        {
          col: "a",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "PRIMARY",
          nonUnique: 0,
          position: 1,
          subPart: null,
          tbl: "p_primary",
          visible: "YES",
        },
        {
          col: "b",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "PRIMARY",
          nonUnique: 0,
          position: 2,
          subPart: null,
          tbl: "p_primary",
          visible: "YES",
        },
      ]);
      assert.deepEqual(statistics("p_composite"), [
        {
          col: "a",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "u_ab",
          nonUnique: 0,
          position: 1,
          subPart: null,
          tbl: "p_composite",
          visible: "YES",
        },
        {
          col: "b",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "u_ab",
          nonUnique: 0,
          position: 2,
          subPart: null,
          tbl: "p_composite",
          visible: "YES",
        },
        {
          col: "a",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "u_abc",
          nonUnique: 0,
          position: 1,
          subPart: null,
          tbl: "p_composite",
          visible: "YES",
        },
        {
          col: "b",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "u_abc",
          nonUnique: 0,
          position: 2,
          subPart: null,
          tbl: "p_composite",
          visible: "YES",
        },
        {
          col: "c",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "u_abc",
          nonUnique: 0,
          position: 3,
          subPart: null,
          tbl: "p_composite",
          visible: "YES",
        },
      ]);
      assert.deepEqual(statistics("p_cross"), [
        {
          col: "a",
          collation: "A",
          db: otherDatabase,
          expression: null,
          indexType: "BTREE",
          name: "u_ab",
          nonUnique: 0,
          position: 1,
          subPart: null,
          tbl: "p_cross",
          visible: "YES",
        },
        {
          col: "b",
          collation: "A",
          db: otherDatabase,
          expression: null,
          indexType: "BTREE",
          name: "u_ab",
          nonUnique: 0,
          position: 2,
          subPart: null,
          tbl: "p_cross",
          visible: "YES",
        },
      ]);
      assert.deepEqual(
        statistics("p_ordered").map((row) => [row["name"], row["position"], row["col"]]),
        [
          ["u_ba", 1, "b"],
          ["u_ba", 2, "a"],
        ],
      );
      assert.deepEqual(
        statistics("p_desc").map((row) => [row["name"], row["position"], row["collation"]]),
        [
          ["u_a", 1, "D"],
          ["u_ab", 1, "D"],
          ["u_ab", 2, "D"],
        ],
      );
      assert.deepEqual(
        statistics("p_functional").map((row) => [
          row["name"],
          row["position"],
          row["col"],
          row["expression"],
        ]),
        [["u_func", 1, null, "(`a` + 1)"]],
      );
      assert.deepEqual(
        statistics("p_mixed").map((row) => [
          row["name"],
          row["position"],
          row["col"],
          row["expression"],
        ]),
        [
          ["u_mixed", 1, "a", null],
          ["u_mixed", 2, null, "(`b` + 1)"],
        ],
      );
      assert.deepEqual(
        statistics("p_invisible").map((row) => [
          row["name"],
          row["position"],
          row["col"],
          row["visible"],
        ]),
        [
          ["PRIMARY", 1, "id", "YES"],
          ["u_a", 1, "a", "NO"],
        ],
      );
      assert.deepEqual(
        statistics("p_prefix").map((row) => [row["col"], row["subPart"]]),
        [["a", 5]],
      );
      assert.deepEqual(
        statistics("p_nonunique").map((row) => [row["col"], row["nonUnique"]]),
        [["a", 1]],
      );
      assert.deepEqual(statistics("p_constraint"), [
        {
          col: "a",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "uq_a",
          nonUnique: 0,
          position: 1,
          subPart: null,
          tbl: "p_constraint",
          visible: "YES",
        },
      ]);
      assert.deepEqual(statistics("p_standalone"), [
        {
          col: "a",
          collation: "A",
          db: "<default>",
          expression: null,
          indexType: "BTREE",
          name: "uq_a",
          nonUnique: 0,
          position: 1,
          subPart: null,
          tbl: "p_standalone",
          visible: "YES",
        },
      ]);
      assert.equal(statistics("p_view").length, 0);
      assert.equal(
        catalog.tableConstraints.some((row) => row["tbl"] === "p_nonunique"),
        false,
      );

      assert.deepEqual(
        catalog.tableConstraints.find(
          (row) => row["tbl"] === "p_primary" && row["name"] === "PRIMARY",
        ),
        {
          db: "<default>",
          enforced: "YES",
          name: "PRIMARY",
          tbl: "p_primary",
          type: "PRIMARY KEY",
        },
      );
      assert.deepEqual(
        catalog.tableConstraints.find(
          (row) => row["tbl"] === "p_constraint" && row["name"] === "uq_a",
        ),
        {
          db: "<default>",
          enforced: "YES",
          name: "uq_a",
          tbl: "p_constraint",
          type: "UNIQUE",
        },
      );
      assert.deepEqual(
        catalog.tableConstraints.find(
          (row) => row["tbl"] === "p_standalone" && row["name"] === "uq_a",
        ),
        {
          db: "<default>",
          enforced: "YES",
          name: "uq_a",
          tbl: "p_standalone",
          type: "UNIQUE",
        },
      );
      assert.deepEqual(
        catalog.tableConstraints
          .filter((row) => row["tbl"] === "p_functional" || row["tbl"] === "p_mixed")
          .map((row) => [row["tbl"], row["name"], row["type"], row["enforced"]]),
        [
          ["p_functional", "u_func", "UNIQUE", "YES"],
          ["p_mixed", "u_mixed", "UNIQUE", "YES"],
        ],
      );
      assert.equal(
        catalog.tableConstraints.some((row) => row["tbl"] === "p_view"),
        false,
      );
    });
  },
);

// ADR 0036 S6-3: the column actions of ALTER TABLE as static replay applies them.

native("H6: what refuses or follows a dropped or renamed column (S6-3)", async () => {
  const refusals: readonly (readonly [string, string, number])[] = [
    ["a INT, b INT, CHECK (a > b)", "DROP COLUMN a, DROP COLUMN b, ADD COLUMN c INT", 3959],
    ["a INT, b INT, CHECK (a > 0)", "RENAME COLUMN a TO z", 3959],
    ["a INT, g INT AS (a)", "DROP COLUMN a", 3108],
    ["a INT, g INT AS (a)", "RENAME COLUMN a TO z", 3108],
    ["a INT, d INT DEFAULT (a)", "RENAME COLUMN a TO z", 3766],
    ["a INT, b INT, KEY f ((a + 1))", "DROP COLUMN a", 3837],
    ["a INT, b INT, KEY a (a), FOREIGN KEY (a) REFERENCES p (id)", "DROP COLUMN a", 1828],
    ["a INT", "DROP COLUMN a", 1090],
    ["a INT, b INT", "RENAME COLUMN a TO z, MODIFY COLUMN z TEXT", 1054],
    ["a INT, b INT", "MODIFY COLUMN a INT, ALTER COLUMN a SET DEFAULT 1", 1054],
    ["a INT, b INT", "DROP COLUMN a, ADD COLUMN y INT AFTER a", 1054],
    ["a INT PRIMARY KEY", "MODIFY COLUMN a INT NULL", 1171],
    ["a INT PRIMARY KEY", "ADD COLUMN b INT PRIMARY KEY", 1068],
    ["a INT, g INT AS (a)", "MODIFY COLUMN g INT", 3106],
  ];
  await server.withDatabase(async (client) => {
    await client.query("CREATE TABLE p (id INT PRIMARY KEY)");
    for (const [elements, actions, errno] of refusals) {
      await client.query(`CREATE TABLE t (${elements})`);
      await assert.rejects(client.query(`ALTER TABLE t ${actions}`), { errno }, actions);
      await client.query("DROP TABLE t");
    }
  });
});

native("a replayed column script is the live structure (S6-3)", async () => {
  const script = `
    CREATE TABLE p (id INT NOT NULL PRIMARY KEY, up INT, KEY up (up),
      CONSTRAINT own FOREIGN KEY (up) REFERENCES p (id));
    CREATE TABLE c (p INT, KEY p (p), CONSTRAINT c_p FOREIGN KEY (p) REFERENCES p (id));
    CREATE TABLE t (a INT, b INT, c INT, d INT, e TEXT CHARACTER SET latin1,
      g INT AS (d + 1), PRIMARY KEY (a, c), UNIQUE KEY ab (a, b), KEY ka (a),
      CONSTRAINT only_a CHECK (a > 0), CONSTRAINT only_c CHECK (c > 0))
      CHARACTER SET utf8mb4;
    ALTER TABLE p RENAME COLUMN id TO ident, CHANGE COLUMN up parent INT;
    ALTER TABLE t DROP COLUMN a, ADD COLUMN a INT, CHANGE COLUMN d z INT AFTER c,
      MODIFY COLUMN g INT AS (z + 2), ADD COLUMN y INT AFTER z, ADD COLUMN x INT UNIQUE FIRST;
    ALTER TABLE t ADD COLUMN s TEXT, MODIFY COLUMN e TEXT AFTER b,
      DEFAULT CHARACTER SET = ascii COLLATE = ascii_general_ci;
    ALTER TABLE t RENAME COLUMN y TO x, RENAME COLUMN x TO y, ALTER COLUMN z SET DEFAULT (b + 1);
    ALTER TABLE t MODIFY COLUMN b BIGINT, MODIFY COLUMN x INT UNIQUE, ALTER COLUMN c SET DEFAULT 3;
    ALTER TABLE t RENAME COLUMN a TO w, ADD COLUMN a INT FIRST`;
  const replayed = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(modelOf(script)), (statements) =>
      document(schema, trivia).encode(statements),
    ),
  );
  const catalog = (sql: string) =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      return catalogSnapshot(client, []);
    });
  assert.deepEqual(await catalog(`SET FOREIGN_KEY_CHECKS = 0; ${replayed}`), await catalog(script));
});

// ADR 0036 S6-4: the key and constraint actions of ALTER TABLE as static replay applies them.

native("what MySQL refuses of a key or constraint action (S6-4)", async () => {
  const refusals: readonly (readonly [string, number])[] = [
    ["ALTER TABLE t DROP INDEX i", 1553],
    ["ALTER TABLE p DROP INDEX pu, ADD KEY pv (u)", 1553],
    ["ALTER TABLE p DROP INDEX pu, ADD UNIQUE KEY pv (u, id)", 1553],
    ["ALTER TABLE t ADD FOREIGN KEY (b) REFERENCES p (k)", 6125],
    ["ALTER TABLE t DROP FOREIGN KEY f, ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p (u)", 1826],
    ["ALTER TABLE t ADD CONSTRAINT i FOREIGN KEY (b) REFERENCES p (id)", 1061],
    ["ALTER TABLE t DROP INDEX i, RENAME INDEX i TO j", 1176],
  ];
  await server.withDatabase(async (client) => {
    await client.query("CREATE TABLE p (id INT PRIMARY KEY, u INT, k INT, UNIQUE KEY pu (u))");
    await client.query(
      "CREATE TABLE t (a INT, b INT, KEY i (a), CONSTRAINT f FOREIGN KEY (a) REFERENCES p (u))",
    );
    for (const [statement, errno] of refusals) {
      await assert.rejects(client.query(statement), { errno }, statement);
    }
  });
});

native("a replayed key and constraint script is the live structure (S6-4)", async () => {
  const script = `
    CREATE TABLE p (id INT NOT NULL, u INT, k INT);
    ALTER TABLE p ADD PRIMARY KEY (id), ADD UNIQUE KEY pu (u);
    CREATE TABLE t (a INT, b INT, c INT, d INT NOT NULL, CHECK (a > 0), CHECK (b > 0),
      FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id),
      CONSTRAINT f FOREIGN KEY (c) REFERENCES p (u));
    ALTER TABLE t DROP CHECK t_chk_1, DROP FOREIGN KEY t_ibfk_1;
    ALTER TABLE t ADD CHECK (c > 0), ADD FOREIGN KEY ix (d) REFERENCES p (u);
    ALTER TABLE t ADD COLUMN e INT, ADD FOREIGN KEY (e) REFERENCES p (id), ADD UNIQUE (e),
      ADD KEY ef ((e + 1)), ADD CHECK (e > a);
    ALTER TABLE t DROP FOREIGN KEY f;
    ALTER TABLE t ADD KEY cd (c, d);
    ALTER TABLE t ADD CONSTRAINT g FOREIGN KEY (c) REFERENCES p (id);
    ALTER TABLE t DROP FOREIGN KEY g;
    ALTER TABLE t RENAME INDEX b TO z, DROP INDEX a;
    ALTER TABLE t ADD KEY b2 (b), ADD PRIMARY KEY (d), ADD CONSTRAINT __uncutsql_guard_1 CHECK (c IS NULL);
    ALTER TABLE t DROP COLUMN c, DROP PRIMARY KEY;
    ALTER TABLE t DROP FOREIGN KEY t_ibfk_4, ADD FOREIGN KEY (e) REFERENCES p (id)`;
  const replayed = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(modelOf(script)), (statements) =>
      document(schema, trivia).encode(statements),
    ),
  );
  const catalog = (sql: string) =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      return catalogSnapshot(client, []);
    });
  assert.deepEqual(await catalog(`SET FOREIGN_KEY_CHECKS = 0; ${replayed}`), await catalog(script));
});

// Keep the version and settings check first and share this file's one native server.
registerFoundationProbes(server, defaultSqlMode);
registerBaselineChecks(server, defaultSqlMode);
registerTypeChangeProbes(server, defaultSqlMode);
registerExtractProbes(server);
registerDataFlowProbes(server, defaultSqlMode);
registerDataFlowDifferential(server, defaultSqlMode);
registerFitDifferential(server, defaultSqlMode);
registerOnlineDdlProbes(server, defaultSqlMode);
registerExpandContractProbes(server, defaultSqlMode);
registerExpandFillContract(server, defaultSqlMode);
if (
  process.env["UNCUTSQL_MYF05_GATE0"] === "1" ||
  process.env["UNCUTSQL_MYF05_GATE0_CLEANUP"] === "1"
) {
  registerInsertGate0Probes(server, defaultSqlMode);
}

// ---------------------------------------------------------------------------
// Data statements: the replay accepts and refuses what the server does.

const dataSetup = `CREATE DATABASE data_db;
  CREATE TABLE data_db.p (id INT PRIMARY KEY);
  CREATE TABLE data_db.c (p INT, FOREIGN KEY (p) REFERENCES data_db.p (id));
  CREATE TABLE data_db.s (id INT PRIMARY KEY, parent INT, FOREIGN KEY (parent) REFERENCES data_db.s (id));
  CREATE TABLE data_db.t (a INT, b INT, g INT AS (a + 1));`;

/** A statement, run in `data_db`, with the server's error number when it refuses it. */
const dataCases: readonly (readonly [string, number | undefined])[] = [
  ["TRUNCATE TABLE data_db.p", 1701],
  ["TRUNCATE TABLE data_db.s", undefined],
  ["TRUNCATE TABLE data_db.c", undefined],
  ["UPDATE data_db.t SET t.a = 1 WHERE t.b = 1", undefined],
  ["UPDATE data_db.t SET data_db.t.a = 1 WHERE data_db.t.b = 1", undefined],
  ["UPDATE data_db.t AS x SET x.a = 1 WHERE x.b = 1", undefined],
  ["UPDATE data_db.t AS x SET t.a = 1", 1054],
  ["UPDATE data_db.t AS x SET a = 1 WHERE data_db.t.b = 1", 1054],
  ["UPDATE data_db.t SET a = 1, a = a + 1", undefined],
  ["UPDATE data_db.t SET g = 1", 3105],
  ["DELETE FROM data_db.t WHERE t.a = 1", undefined],
  ["INSERT INTO data_db.t (a, b) VALUES (1, a + 1), (2, t.a)", undefined],
  ["INSERT INTO data_db.t (a, a) VALUES (1, 2)", 1110],
  ["INSERT INTO data_db.t (a, b) VALUES (1)", 1136],
  ["INSERT INTO data_db.t (a, g) VALUES (1, 2)", 3105],
  ["INSERT INTO data_db.t VALUES (1, 2, 3)", 3105],
];

test(
  "data statements: the replay accepts and refuses what the server does",
  {
    skip: server.skip,
  },
  async () => {
    await server.withDatabase(async (client) => {
      await execute(client, dataSetup);
      for (const [statement, errno] of dataCases) {
        const run = client.query(statement);
        if (errno === undefined) {
          await run;
        } else {
          await assert.rejects(run, { errno }, statement);
        }
        const replayed = Effect.runSync(
          Effect.result(
            Effect.flatMap(document(schema, trivia).decode(`${dataSetup}\n${statement}`), (value) =>
              toDatabaseSchema(value),
            ),
          ),
        );
        assert.equal(Result.isSuccess(replayed), errno === undefined, statement);
      }
    });
  },
);
