// Native MariaDB checks (ADR 0012, Decision 7). All of them live in this file so that `node --test`,
// which runs each file in its own process, starts one server.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";
import { mariadbSchemas, schemas } from "@uncutsql/mariadb/conformance";

import { collationCharsets, defaultCollations } from "../src/charsets.ts";
import { fromDatabaseSchema, grammar, schema, toDatabaseSchema, trivia } from "../src/index.ts";
import { catalogSnapshot, defaultDatabase } from "./native/catalog.ts";
import type { CatalogSnapshot } from "./native/catalog.ts";
import {
  catalogNames,
  derivedNames,
  migrationScript,
  namingCases,
  scriptStatements,
  withoutCheckLevels,
} from "./native/migrations.ts";
import type { Resolutions } from "./native/migrations.ts";
import {
  atomicityProbe,
  castProbe,
  castTypes,
  catalogProbe,
  charsetProbe,
  checkNameProbe,
  clientProbe,
  columnTypeProbe,
  columnTypes,
  commentCases,
  databaseProbe,
  descCoveredIndexes,
  embeddedDatabases,
  expectedAtomicity,
  expectedCatalog,
  expectedCharsets,
  expectedCheckNames,
  expectedClient,
  expectedForeignKeyNames,
  expectedFormDependence,
  expectedGenerated,
  expectedInlineReferences,
  expectedKeywords,
  expectedLock,
  expectedRenames,
  expectedSemantic,
  expectedSession,
  foreignKeyAlterations,
  foreignKeyExamples,
  foreignKeyNamingCases,
  foreignKeyProbe,
  foreignKeyRefusalCases,
  generatedProbe,
  inlineReferencesProbe,
  keywordProbe,
  lexicalCases,
  lockProbe,
  mysqlNames,
  outcomes,
  precedenceCases,
  renameProbe,
  semanticProbe,
  sessionProbe,
  setOperationCases,
  setOperationProbe,
  systemDatabases,
} from "./native/probes.ts";
import {
  buildFromSource,
  cacheDirectory,
  ensureServer,
  externalCluster,
  mariadb,
  nativeServer,
  offReason,
  pinnedVersion,
  resolveServerConfig,
  serverUnavailable,
  serverVersion,
  startEmbedded,
} from "./native/server.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_MARIADB=off`. */
const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

// ---------------------------------------------------------------------------
// 1. Version and settings (probe P1): always the first test.

const defaultSqlMode = [
  "STRICT_TRANS_TABLES",
  "ERROR_FOR_DIVISION_BY_ZERO",
  "NO_AUTO_CREATE_USER",
  "NO_ENGINE_SUBSTITUTION",
];

const defaultCharacterSetCollations = [
  "utf8mb3=utf8mb3_uca1400_ai_ci",
  "ucs2=ucs2_uca1400_ai_ci",
  "utf8mb4=utf8mb4_uca1400_ai_ci",
  "utf16=utf16_uca1400_ai_ci",
  "utf32=utf32_uca1400_ai_ci",
];

const modeSet = (value: unknown): string[] =>
  String(value)
    .split(",")
    .filter((mode) => mode !== "")
    .sort();

native(`the server is the pinned MariaDB ${pinnedVersion} with the assumed settings`, async (t) => {
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT VERSION() AS version, @@version_comment AS versionComment,
        @@GLOBAL.sql_mode AS globalSqlMode, @@SESSION.sql_mode AS sessionSqlMode,
        @@character_set_server AS characterSetServer, @@collation_server AS collationServer,
        @@character_set_collations AS characterSetCollations,
        @@default_storage_engine AS defaultStorageEngine,
        CAST(@@explicit_defaults_for_timestamp AS CHAR) AS explicitDefaultsForTimestamp,
        @@lower_case_table_names AS lowerCaseTableNames`,
    );
    return rows[0];
  });
  assert.ok(row !== undefined);
  t.diagnostic(`VERSION(): ${row["version"]}`);
  t.diagnostic(`version_comment: ${row["versionComment"]}`);
  t.diagnostic(`lower_case_table_names: ${row["lowerCaseTableNames"]}`);
  assert.equal(row["version"], serverVersion);
  assert.match(String(row["version"]), /^12\.3\.4.*-MariaDB/);
  assert.deepEqual(modeSet(row["globalSqlMode"]), [...defaultSqlMode].sort());
  assert.deepEqual(modeSet(row["sessionSqlMode"]), [...defaultSqlMode].sort());
  assert.deepEqual(
    modeSet(row["characterSetCollations"]),
    [...defaultCharacterSetCollations].sort(),
  );
  assert.deepEqual(
    {
      characterSetServer: row["characterSetServer"],
      collationServer: row["collationServer"],
      defaultStorageEngine: row["defaultStorageEngine"],
      explicitDefaultsForTimestamp: row["explicitDefaultsForTimestamp"],
    },
    {
      characterSetServer: "utf8mb4",
      collationServer: "utf8mb4_uca1400_ai_ci",
      defaultStorageEngine: "InnoDB",
      explicitDefaultsForTimestamp: "ON",
    },
  );
});

native("the embedded server listens on its socket only", async (t) => {
  const cluster = await server.cluster();
  if (server.config.kind !== "embedded") {
    return;
  }
  assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      "SELECT @@skip_networking AS skipNetworking, @@socket AS socket",
    );
    return rows[0];
  });
  assert.equal(Number(row?.["skipNetworking"]), 1);
  assert.equal(row?.["socket"], cluster.socket);
  t.diagnostic(`embedded MariaDB startup: ${Math.round(cluster.startupMs)} ms`);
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

// ---------------------------------------------------------------------------
// 2. Word lists (ADR 0012, Decision 7): KEYWORDS has no RESERVED column, so reserved-ness is
// checked per word.

const nameLike = /^[A-Za-z_][A-Za-z0-9_]*$/;

native("INFORMATION_SCHEMA.KEYWORDS without operators equals the grammar's words", async () => {
  const words = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      "SELECT WORD AS word FROM INFORMATION_SCHEMA.KEYWORDS",
    );
    return rows.map((row) => String(row["word"]).toUpperCase()).filter((w) => nameLike.test(w));
  });
  assert.deepEqual([...new Set(words)].sort(), [...grammar.lexicon.keywords].sort());
});

native("a keyword is reserved iff CREATE TEMPORARY TABLE t (<word> INT) fails", async () => {
  const refused = await server.withDatabase(async (client) => {
    const result: string[] = [];
    for (const word of grammar.lexicon.keywords) {
      try {
        // A temporary table has the same grammar as CREATE TABLE and creates no file (P4).
        await client.query(`CREATE TEMPORARY TABLE t (${word} INT)`);
        await client.query("DROP TEMPORARY TABLE t");
      } catch {
        result.push(word);
      }
    }
    return result;
  });
  assert.deepEqual(refused.sort(), [...grammar.lexicon.reserved].sort());
});

// ---------------------------------------------------------------------------
// 3. Collation table (ADR 0009 Decision 7 item 3, P9).

native("the collations of the subset's charsets equal src/charsets.ts", async () => {
  const charsets = Object.keys(defaultCollations);
  const utf8Names = Object.keys(collationCharsets)
    .filter((name) => name.startsWith("utf8mb3_"))
    .map((name) => `utf8_${name.slice("utf8mb3_".length)}`);
  const observed = await server.withDatabase(async (client) => {
    const pairs = async (sql: string) => {
      const [rows] = await client.query<RowDataPacket[]>(sql, [charsets]);
      return rows.map((row) => [String(row["name"]), String(row["charset"])] as const);
    };
    const [aliasRows] = await client.query<RowDataPacket[]>(
      [
        "SELECT 'utf8' AS name, CHARSET(CONVERT('a' USING utf8)) AS resolved",
        ...utf8Names.map(
          (name) => `SELECT '${name}', COLLATION(CONVERT('a' USING utf8) COLLATE ${name})`,
        ),
      ].join(" UNION ALL "),
    );
    return {
      aliases: aliasRows.map((row) => [String(row["name"]), String(row["resolved"])] as const),
      applicability: await pairs(
        `SELECT FULL_COLLATION_NAME AS name, CHARACTER_SET_NAME AS charset
        FROM INFORMATION_SCHEMA.COLLATION_CHARACTER_SET_APPLICABILITY
        WHERE CHARACTER_SET_NAME IN (?)`,
      ),
      collations: await pairs(
        `SELECT COLLATION_NAME AS name, CHARACTER_SET_NAME AS charset
        FROM INFORMATION_SCHEMA.COLLATIONS WHERE CHARACTER_SET_NAME IN (?)`,
      ),
      defaults: await pairs(
        `SELECT CHARACTER_SET_NAME AS name, DEFAULT_COLLATE_NAME AS charset
        FROM INFORMATION_SCHEMA.CHARACTER_SETS WHERE CHARACTER_SET_NAME IN (?)`,
      ),
    };
  });
  assert.deepEqual(Object.fromEntries(observed.defaults), defaultCollations);
  assert.deepEqual(Object.fromEntries(observed.applicability), collationCharsets);
  assert.equal(observed.applicability.length, Object.keys(collationCharsets).length);
  // Every COLLATIONS row, the `0900` aliases included, is in the table under its own name.
  assert.equal(observed.collations.length, 4 + 10 + 35 + 78);
  for (const [name, charset] of observed.collations) {
    assert.equal(collationCharsets[name], charset, name);
  }
  // `utf8` and every `utf8_` name resolve to `utf8mb3` and its `utf8mb3_` collation.
  for (const [name, resolved] of observed.aliases) {
    assert.equal(
      resolved,
      name === "utf8" ? "utf8mb3" : `utf8mb3_${name.slice("utf8_".length)}`,
      name,
    );
  }
  assert.equal(observed.aliases.length, utf8Names.length + 1);
});

// ---------------------------------------------------------------------------
// 4. Acceptance oracle (ADR 0009 Decision 7 item 4): MariaDB's fixtures and the accepted MySQL
// fixtures of the corpus.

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

const invalid = filesOf("rejected/invalid");
const outOfScope = filesOf("rejected/out-of-scope");

test("the fixture directories are not empty", () => {
  assert.ok(mariadbSchemas.length >= 5 && invalid.length >= 5 && outOfScope.length >= 5);
});

for (const { file, text } of schemas) {
  native(`MariaDB accepts ${file}`, async () => {
    assert.ok(parses(text), file);
    await server.withDatabase(async (client) => {
      await client.query(text);
    });
  });
}

for (const file of outOfScope) {
  native(`MariaDB accepts ${file}, which our parser rejects`, async () => {
    assert.equal(parses(source(file)), false);
    await server.withDatabase(async (client) => {
      await client.query(source(file));
    });
  });
}

for (const file of invalid) {
  native(`MariaDB rejects ${file}`, async () => {
    assert.equal(parses(source(file)), false);
    await server.withDatabase(async (client) => {
      await assert.rejects(client.query(source(file)), (error: { sqlMessage?: unknown }) => {
        assert.equal(typeof error.sqlMessage, "string");
        return true;
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 5. Formatting fidelity (ADR 0009 Decision 7 item 5), with the catalog snapshot of rows 26–29.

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
      c INT AS (d + 1) VIRTUAL, d INT CHECK (d > 0), e VARCHAR(5) DEFAULT NULL,
      PRIMARY KEY (a), UNIQUE KEY k (b(4), c DESC), INDEX i (d),
      CONSTRAINT f FOREIGN KEY (d) REFERENCES p (id) ON DELETE CASCADE,
      CHECK (b <> '')) ENGINE = InnoDB;
    CREATE VIEW v AS SELECT a FROM t WHERE a > 1`;
  const reference = await snapshot(base);
  assert.deepEqual(await snapshot(base), reference);
  assert.ok(reference.schemata.some((row) => row["name"] === defaultDatabase));
  assert.equal(reference.views.length, 1);
  // Row 28: a column check is named after its column, a table check `CONSTRAINT_<n>`.
  assert.deepEqual(
    reference.checkConstraints.map((row) => [row["table"], row["name"], row["level"]]),
    [
      ["t", "CONSTRAINT_1", "Table"],
      ["t", "d", "Column"],
    ],
  );
  // Row 26: a string default is quoted, a NULL default reads `NULL`.
  const defaults = Object.fromEntries(
    reference.columns.map((row) => [row["name"], row["default"]] as const),
  );
  assert.deepEqual([defaults["b"], defaults["e"]], ["'x'", "NULL"]);
  // Temporary tables are not part of the snapshot (P16).
  const withTemporary = await server.withDatabase(async (client) => {
    await client.query(base);
    await client.query("CREATE TEMPORARY TABLE tt (a INT CHECK (a > 0), KEY (a))");
    return catalogSnapshot(client, ["uncutsql_snapshot_d"]);
  });
  assert.deepEqual(withTemporary, reference);
  for (const [from, to] of [
    ["CHARACTER SET latin1", "CHARACTER SET ascii"],
    ["uncutsql_snapshot_d", "uncutsql_snapshot_e"],
    ["a INT NOT NULL", "a BIGINT NOT NULL"],
    ["utf8mb4_bin", "utf8mb4_general_ci"],
    ["'x'", "'y'"],
    ["e VARCHAR(5) DEFAULT NULL", "e VARCHAR(5) DEFAULT 'NULL'"],
    ["(d + 1)", "(d + 2)"],
    ["d > 0", "d > 1"],
    ["b(4)", "b(5)"],
    ["c DESC", "c"],
    ["UNIQUE KEY k", "UNIQUE KEY j"],
    ["INDEX i (d)", "INDEX i (d) IGNORED"],
    // MariaDB refuses SET NULL on `d`, whose column check reads it (errno 1901).
    ["ON DELETE CASCADE", "ON DELETE RESTRICT"],
    ["b <> ''", "b <> 'z'"],
    ["CHECK (b <> '')", "CONSTRAINT named CHECK (b <> '')"],
    ["ENGINE = InnoDB", "ENGINE = InnoDB COLLATE latin1_bin"],
    ["a > 1", "a > 2"],
  ] as const) {
    assert.notDeepEqual(await snapshot(base.replace(from, to)), reference, `${from} → ${to}`);
  }
});

for (const { file, text } of schemas) {
  native(`${file} and its formatted form give equal catalogs`, async () => {
    const before = await snapshot(text);
    assert.ok(before.tables.length + before.schemata.length > 1, `${file} creates objects`);
    assert.deepEqual(await snapshot(format(text)), before);
  });
}

// ---------------------------------------------------------------------------
// 6. Model fidelity (ADR 0009 Decision 7 item 6).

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

for (const { file, text } of schemas) {
  native(`${file} and its JSON-restored model give equal catalogs and charsets`, async () => {
    const before = await snapshot(text);
    assert.deepEqual(await snapshot(restored(text)), before);
    assertResolvedCharsets(modelOf(text), before);
  });
}

native("resolved charsets, aliases and defaults are the server's (P9's declarations)", async () => {
  const text = `CREATE DATABASE uncutsql_charsets_d CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
    CREATE TABLE uncutsql_charsets_d.t1 (a VARCHAR(5), b TEXT CHARSET utf8mb4, c INT);
    CREATE TABLE uncutsql_charsets_d.t2 (a VARCHAR(5) CHARACTER SET utf8mb4) COLLATE utf8mb4_bin;
    CREATE TABLE uncutsql_charsets_d.t3 (a VARCHAR(5) COLLATE utf8mb4_0900_ai_ci,
      b ENUM('x') CHARACTER SET utf8, c SET('y') COLLATE utf8_general_ci)
      COLLATE utf8mb4_0900_as_cs;
    CREATE TABLE uncutsql_charsets_d.t4 (a MEDIUMTEXT, b CHAR(2) CHARSET ascii) CHARACTER SET latin1;
    CREATE TABLE t5 (a VARCHAR(3) COLLATE utf8mb4_uca1400_swedish_nopad_as_cs,
      b TEXT CHARSET utf8mb3, c VARCHAR(4)) DEFAULT CHARSET = utf8mb4`;
  const before = await snapshot(text);
  assert.equal(assertResolvedCharsets(modelOf(text), before), 11);
  assert.deepEqual(await snapshot(restored(text)), before);
});

// ---------------------------------------------------------------------------
// Probes P2–P20 (ADR 0012, Decision 7), each in a fresh database. The expected values are the
// observations of the "Probe results (DIA-11-3)" amendment, so a server change fails here.

const probe = (
  name: string,
  body: (client: Connection) => Promise<unknown>,
  expected: unknown,
): void => {
  native(name, async () => {
    assert.deepEqual(await server.withDatabase(body), expected);
  });
};

const cases = (statements: Readonly<Record<string, string>>) => (client: Connection) =>
  outcomes(client, Object.keys(statements));

probe("P2: the session settings are accepted and read back", sessionProbe, expectedSession);
probe("P3: /*M! and /*! execute, /*+ and nesting", cases(commentCases), commentCases);
probe("P4: the reserved words among INFORMATION_SCHEMA.KEYWORDS", keywordProbe, expectedKeywords);
probe("P5: strings, double quotes, names and numbers", cases(lexicalCases), lexicalCases);
probe("P6: COLUMN_TYPE of every type of the closed list", columnTypeProbe, columnTypes);
probe("P7: the cast types of the subset", castProbe, castTypes);
probe("P8: operator precedence", cases(precedenceCases), precedenceCases);
probe("P8: set operators, LIMIT and OFFSET", setOperationProbe, setOperationCases);
probe(
  "P9: charsets, collations, aliases and charset-only declarations",
  charsetProbe,
  expectedCharsets,
);
probe(
  "P10: inline REFERENCES creates a foreign key",
  inlineReferencesProbe,
  expectedInlineReferences,
);
probe("P11: generated columns", generatedProbe, expectedGenerated);
probe(
  "P12: derived CHECK and foreign-key names, and their scope",
  checkNameProbe,
  expectedCheckNames,
);
probe("P14: renames", renameProbe, expectedRenames);
probe("P15: catalog columns, VIEW_DEFINITION and COLUMN_DEFAULT", catalogProbe, expectedCatalog);
probe("P16: implicit commits and statement atomicity", atomicityProbe, expectedAtomicity);
probe("P17: GET_LOCK across DDL and the name length", lockProbe, expectedLock);
probe("P20: ADR 0011's probes 2–14", semanticProbe, expectedSemantic);

native("P13: foreign-key keys and names against ADR 0010 fact 5", async () => {
  const observed = await server.withDatabase(foreignKeyProbe);
  assert.deepEqual(
    observed.naming.map((item) => item.foreignKeys),
    expectedForeignKeyNames,
  );
  // Every index name is the one `@uncutsql/mysql` derives, except the DESC-covered ones.
  assert.deepEqual(
    observed.naming.map((item) => item.indexes),
    foreignKeyNamingCases.map((sql, i) =>
      mysqlNames(sql).indexes.filter((name) => !descCoveredIndexes[i]!.includes(name)),
    ),
  );
  assert.deepEqual(observed.refusals, foreignKeyRefusalCases);
  assert.deepEqual(observed.formDependent, expectedFormDependence);
  assert.deepEqual(observed.examples, foreignKeyExamples);
  assert.deepEqual(observed.alterations, foreignKeyAlterations);
});

native("P18: mysql2 authentication, the charset option and -IGNORE_SPACE", async () => {
  const cluster = await server.cluster();
  const observed = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>("SELECT DATABASE() AS name");
    return clientProbe(cluster.connection(String(rows[0]?.["name"])));
  });
  // An external server's account may use another plugin.
  const { plugin, ...settings } = observed;
  const { plugin: expectedPlugin, ...expectedSettings } = expectedClient;
  assert.deepEqual(settings, expectedSettings);
  if (server.config.kind === "embedded") {
    assert.equal(plugin, expectedPlugin);
  }
});

native("P19: the system databases", async () => {
  const databases = await server.withDatabase(databaseProbe);
  for (const name of systemDatabases) {
    assert.ok(databases.includes(name), name);
  }
  if (server.config.kind === "embedded") {
    assert.deepEqual(databases, embeddedDatabases);
  }
});

// ---------------------------------------------------------------------------
// 7. Migrations (ADR 0012 slice 7): derived names, corpus migrations and pair cases for rows 19,
// 22, 25 and 31. Statements run one at a time, as the driver will.

for (const { file, text } of schemas) {
  native(
    `${file}: server-assigned CHECK, foreign-key and index names are the derived ones`,
    async () => {
      const formatted = format(text);
      const model = modelOf(formatted);
      assert.deepEqual(catalogNames(await snapshot(formatted), model), derivedNames(model));
    },
  );
}

for (const { name, sql } of namingCases) {
  native(`derived names: ${name}`, async () => {
    const text = format(sql);
    const expected = derivedNames(modelOf(text));
    assert.ok(expected.length > 0);
    assert.deepEqual(catalogNames(await snapshot(text), modelOf(text)), expected);
  });
}

const execute = async (client: Connection, script: string) => {
  for (const statement of scriptStatements(script)) {
    await client.query(statement);
  }
};

const databasesOf = (...models: readonly DatabaseSchema[]): readonly string[] => [
  ...new Set(models.flatMap((model) => (model.namespaces ?? []).map((item) => item.name))),
];

for (const { file, text } of schemas) {
  native(`${file}: empty → fixture → empty migrates to the fresh catalogs`, async () => {
    const model = modelOf(text);
    const empty = modelOf("");
    const fresh = await snapshot(text);
    const databases = databasesOf(model);
    const [migrated, emptied, cleared] = await server.withDatabase(async (client) => {
      const cleared = await catalogSnapshot(client, []);
      await execute(client, migrationScript(empty, model));
      const up = await catalogSnapshot(client, databases);
      await execute(client, migrationScript(model, empty));
      return [up, await catalogSnapshot(client, databases), cleared] as const;
    });
    assert.deepEqual(withoutCheckLevels(migrated), withoutCheckLevels(fresh));
    assert.deepEqual(emptied, cleared);
  });
}

/**
 * Builds `before` from its document, runs `seed`, applies the up script and returns the script's
 * statements; the migrated catalog must equal the fresh catalog of `after`'s document.
 */
const pairCase = async (
  before: string,
  after: string,
  options: { readonly resolutions?: Resolutions; readonly seed?: string } = {},
): Promise<readonly string[]> => {
  const script = migrationScript(modelOf(before), modelOf(after), options.resolutions);
  const fresh = await snapshot(after);
  const migrated = await server.withDatabase(async (client) => {
    await client.query(before);
    if (options.seed !== undefined) {
      await client.query(options.seed);
    }
    await execute(client, script);
    return catalogSnapshot(client, []);
  });
  assert.deepEqual(withoutCheckLevels(migrated), withoutCheckLevels(fresh));
  return scriptStatements(script);
};

// ADR 0036 S6-5: the ALTER TABLE and DROP TABLE forms where static replay differs from MySQL's.

native("what MariaDB refuses of an ALTER TABLE or DROP TABLE action (S6-5)", async () => {
  const refusals: readonly (readonly [string, number])[] = [
    ["ALTER TABLE t DROP CHECK c", 1064],
    ["ALTER TABLE t DROP CONSTRAINT a", 1091],
    ["ALTER TABLE t DROP CONSTRAINT c, DROP CONSTRAINT c", 1091],
    ["ALTER TABLE t DROP COLUMN b", 1054],
    ["DROP TABLE p, t", 1451],
  ];
  await server.withDatabase(async (client) => {
    await client.query("CREATE TABLE p (id INT PRIMARY KEY)");
    await client.query(
      "CREATE TABLE t (a INT CHECK (a > 0), b INT, d INT CHECK (b > 0), CONSTRAINT c CHECK (a < 9), FOREIGN KEY (a) REFERENCES p (id))",
    );
    for (const [statement, errno] of refusals) {
      await assert.rejects(client.query(statement), { errno }, statement);
    }
  });
});

native("a replayed ALTER TABLE and DROP TABLE script is the live structure (S6-5)", async () => {
  const scripts = globSync("*.a.sql", {
    cwd: new URL("./fixtures/equivalence/", import.meta.url),
  }).toSorted();
  assert.ok(scripts.length >= 4);
  for (const file of scripts) {
    const script = readFileSync(new URL(`./fixtures/equivalence/${file}`, import.meta.url), "utf8");
    const catalog = (sql: string) =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        return catalogSnapshot(client, []);
      });
    assert.deepEqual(
      await catalog(`SET FOREIGN_KEY_CHECKS = 0; ${restored(script)}`),
      await catalog(script),
      file,
    );
  }
});

native(
  "view characteristics: a characteristics-only change replaces the view (ADR 0021)",
  async () => {
    const table = "CREATE TABLE items (id INT PRIMARY KEY, qty INT NOT NULL);";
    const reader = "CREATE VIEW small AS SELECT id, qty FROM positive WHERE qty < 100";
    const plain = `${table} CREATE VIEW positive AS SELECT id, qty FROM items WHERE qty > 0; ${reader} WITH CHECK OPTION`;
    const changed = `${table} CREATE SQL SECURITY INVOKER VIEW positive AS SELECT id, qty FROM items WHERE qty > 0; ${reader} WITH LOCAL CHECK OPTION`;
    const seed = "INSERT INTO items (id, qty) VALUES (1, 5), (2, 200)";
    assert.deepEqual(await pairCase(plain, changed, { seed }), [
      "DROP VIEW small, positive",
      "CREATE SQL SECURITY INVOKER VIEW positive AS SELECT id, qty FROM items WHERE qty > 0",
      `${reader} WITH LOCAL CHECK OPTION`,
    ]);
    assert.deepEqual(await pairCase(changed, plain, { seed }), [
      "DROP VIEW small, positive",
      "CREATE VIEW positive AS SELECT id, qty FROM items WHERE qty > 0",
      `${reader} WITH CASCADED CHECK OPTION`,
    ]);
  },
);

native("row 19: STORED → plain and plain → STORED migrate a table with rows", async () => {
  const seed = "INSERT INTO g (x, v) VALUES (1, DEFAULT)";
  assert.deepEqual(
    await pairCase(
      "CREATE TABLE g (x INT, v INT AS (x + 1) STORED)",
      "CREATE TABLE g (x INT, v INT)",
      { seed },
    ),
    ["ALTER TABLE g MODIFY COLUMN v INT"],
  );
  assert.deepEqual(
    await pairCase(
      "CREATE TABLE g (x INT, v INT)",
      "CREATE TABLE g (x INT, v INT AS (x + 1) STORED)",
      { seed: "INSERT INTO g (x, v) VALUES (1, 2)" },
    ),
    ["ALTER TABLE g MODIFY COLUMN v INT GENERATED ALWAYS AS (x + 1) STORED"],
  );
});

native("drop guards: an empty table and an all-NULL column let the drops proceed", async () => {
  assert.deepEqual(
    await pairCase(
      "CREATE TABLE audit (a INT); CREATE TABLE account (id INT, note TEXT)",
      "CREATE TABLE account (id INT)",
      {
        resolutions: {
          "account.note": { action: "drop_if_empty" },
          audit: { action: "drop_if_empty" },
        },
        seed: "INSERT INTO account (id, note) VALUES (1, NULL)",
      },
    ),
    [
      "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
      "ALTER TABLE `account` ADD CONSTRAINT __uncutsql_guard_2 CHECK (note IS NULL)",
      "DROP TABLE audit",
      "ALTER TABLE `account` DROP COLUMN note",
    ],
  );
});

native(
  "row 22: CHECKs keep their names when an earlier one is removed or a new one added",
  async () => {
    // The server would name the added check CONSTRAINT_1; lowering names it explicitly.
    assert.deepEqual(
      await pairCase(
        "CREATE TABLE t (a INT CHECK (a > 0), CHECK (a < 9), CHECK (a <> 5))",
        "CREATE TABLE t (a INT CHECK (a > 0), CHECK (a <> 5))",
      ),
      [
        "ALTER TABLE t DROP CONSTRAINT CONSTRAINT_1, DROP CONSTRAINT CONSTRAINT_2, ADD CONSTRAINT CONSTRAINT_1 CHECK (a <> 5)",
      ],
    );
    // The added checks and foreign key take the lowest free derived names.
    assert.deepEqual(
      await pairCase(
        `CREATE TABLE p (id INT PRIMARY KEY);
        CREATE TABLE t (a INT, b INT, CHECK (a > 0), FOREIGN KEY (a) REFERENCES p (id))`,
        `CREATE TABLE p (id INT PRIMARY KEY);
        CREATE TABLE t (a INT CHECK (a < 9), b INT, CHECK (a > 0), CHECK (b > 0),
          FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id))`,
      ),
      [
        "ALTER TABLE t ADD INDEX b (b), ADD CONSTRAINT CONSTRAINT_2 CHECK (b > 0), ADD CONSTRAINT a CHECK (a < 9)",
        "ALTER TABLE t ADD CONSTRAINT `2` FOREIGN KEY (b) REFERENCES p (id)",
      ],
    );
  },
);

native("row 25: RENAME TABLE keeps every CHECK and foreign-key name", async () => {
  const table = (name: string) => `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE ${name} (a INT CHECK (a > 0), b INT, CHECK (a < b),
      CONSTRAINT ch_chk_abc CHECK (a < 9), CONSTRAINT ch_ibfk_x FOREIGN KEY (a) REFERENCES p (id),
      FOREIGN KEY (b) REFERENCES p (id))`;
  assert.deepEqual(
    await pairCase(table("ch"), table("cr"), {
      resolutions: { ch: { action: "rename", target: "cr" } },
    }),
    ["RENAME TABLE ch TO cr"],
  );
});

native("row 31: one DROP TABLE per table, children first", async () => {
  assert.deepEqual(
    await pairCase(
      `CREATE TABLE p (id INT PRIMARY KEY);
        CREATE TABLE c (p_id INT, FOREIGN KEY (p_id) REFERENCES p (id)); CREATE TABLE k (id INT)`,
      "CREATE TABLE k (id INT)",
    ),
    ["DROP TABLE c", "DROP TABLE p"],
  );
});

// ---------------------------------------------------------------------------
// Configuration: the environment switches and the errors of a missing server.

test("configuration: the embedded server is the default", () => {
  assert.deepEqual(resolveServerConfig({}), { kind: "embedded" });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB: "", UNCUTSQL_MARIADB_URL: " " }), {
    kind: "embedded",
  });
  // The MySQL variables do not select a MariaDB server.
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL: "off" }), { kind: "embedded" });
});

test("configuration: UNCUTSQL_MARIADB=off skips with a visible reason", () => {
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB: "off" }), {
    kind: "off",
    reason: "UNCUTSQL_MARIADB=off: native MariaDB tests are disabled (unset it to run them)",
  });
  assert.equal(
    resolveServerConfig({ UNCUTSQL_MARIADB: "off", UNCUTSQL_MARIADB_URL: "mariadb://u@h" }).kind,
    "off",
  );
  for (const bad of ["no", "on", "OFF"]) {
    assert.throws(
      () => resolveServerConfig({ UNCUTSQL_MARIADB: bad }),
      /UNCUTSQL_MARIADB must be "off" or unset/,
      bad,
    );
  }
  const off = nativeServer({ UNCUTSQL_MARIADB: "off" });
  assert.equal(off.skip, offReason);
  assert.equal(server.skip, process.env["UNCUTSQL_MARIADB"] === "off" ? offReason : false);
  return assert.rejects(off.cluster(), { message: offReason });
});

test("configuration: UNCUTSQL_MARIADB_URL selects an external server", () => {
  const url = "mariadb://user:se%40cret@db.example:3307";
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB_URL: url }), { kind: "external", url });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB_URL: "mariadb://root@localhost/" }), {
    kind: "external",
    url: "mariadb://root@localhost/",
  });
  for (const bad of [
    "mysql://user@h",
    "postgres://user@h",
    "mariadb://h:3306",
    "mariadb://user@h/db",
    "mariadb://user@h?ssl=true",
    "not a url",
  ]) {
    assert.throws(
      () => resolveServerConfig({ UNCUTSQL_MARIADB_URL: bad }),
      /UNCUTSQL_MARIADB_URL must be mariadb:\/\/user\[:password\]@host\[:port\]/,
      bad,
    );
  }
  const cluster = externalCluster(url);
  assert.deepEqual(cluster.connection("uncutsql_1"), {
    database: "uncutsql_1",
    flags: ["-IGNORE_SPACE"],
    host: "db.example",
    multipleStatements: true,
    password: "se@cret",
    port: 3307,
    user: "user",
  });
  assert.equal(cluster.target("uncutsql_1"), "mariadb://user:se%40cret@db.example:3307/uncutsql_1");
  assert.equal(externalCluster("mariadb://root@localhost").connection().port, 3306);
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
      assert.match(
        error.message,
        /embedded MariaDB 12\.3\.4 server could not start: network unreachable/,
      );
      assert.match(error.message, /network access/);
      assert.match(error.message, /Xcode command-line tools and CMake/);
      assert.match(error.message, /UNCUTSQL_MARIADB_URL/);
      assert.match(error.message, /UNCUTSQL_MARIADB=off/);
      return true;
    },
  );
  assert.match(serverUnavailable(undefined, ["[ERROR] mariadbd: boom"]).message, /mariadbd: boom/);
});

// ---------------------------------------------------------------------------
// Downloader and source build: pinned archives, checksum, build failures and cache, without network
// access.

test("download: linux-x64 and darwin-arm64 are pinned by the SHA-256 of an official archive", () => {
  const linux = mariadb.archives["linux-x64"];
  const darwin = mariadb.archives["darwin-arm64"];
  assert.ok(linux !== undefined && darwin !== undefined);
  assert.equal(linux.file, "mariadb-12.3.4-linux-systemd-x86_64.tar.gz");
  assert.equal(linux.sha256, "26868ab54e3fffa822ffe433537e9c6dde0bdaa45f45a83ef43bd72e29b58baa");
  assert.equal(linux.build, undefined);
  assert.equal(darwin.file, "mariadb-12.3.4.tar.gz");
  assert.equal(darwin.sha256, "75aae4d48df905734e24a85b955bbcdc43f4b122b450bc4ad2bc92f5d1ac578d");
  assert.equal(darwin.build, buildFromSource);
  for (const archive of [linux, darwin]) {
    assert.match(archive.baseUrl ?? "", /^https:\/\/archive\.mariadb\.org\/mariadb-12\.3\.4\//);
  }
});

test("download: an unpinned platform fails with the remedy", async () => {
  await assert.rejects(ensureServer({ platform: "plan9-mips" }), (error: Error) => {
    assert.match(error.message, /No MariaDB 12\.3\.4 archive is pinned for platform plan9-mips/);
    assert.match(error.message, /UNCUTSQL_MARIADB_URL/);
    assert.match(error.message, /UNCUTSQL_MARIADB=off/);
    return true;
  });
});

const fakeFetch =
  (body: Uint8Array<ArrayBuffer>, calls: string[]): typeof fetch =>
  async (input) => {
    calls.push(String(input));
    return new Response(body);
  };

const failingFetch: typeof fetch = async () => {
  throw new TypeError("fetch failed");
};

/** A gzipped tarball holding one top-level directory with `files`. */
const tarball = async (
  root: string,
  files: readonly string[],
): Promise<Uint8Array<ArrayBuffer>> => {
  const source = join(root, "tar-source");
  for (const file of files) {
    mkdirSync(join(source, "mariadb-test", file, ".."), { recursive: true });
    writeFileSync(join(source, "mariadb-test", file), "");
  }
  const archive = join(root, "archive.tar.gz");
  const tar = spawnSync("tar", ["-czf", archive, "-C", source, "mariadb-test"]);
  assert.equal(tar.status, 0, String(tar.stderr));
  const body = new Uint8Array(readFileSync(archive));
  await rm(source, { recursive: true });
  await rm(archive);
  return body;
};

const withRoot = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mariadb-test-"));
  try {
    await body(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
};

test("download: a failed download fails with the remedy", () =>
  withRoot(async (root) => {
    await assert.rejects(
      ensureServer({ fetch: failingFetch, platform: "darwin-arm64", root }),
      (error: Error) => {
        assert.match(
          error.message,
          /Could not download https:\/\/archive\.mariadb\.org\/mariadb-12\.3\.4\/source\/mariadb-12\.3\.4\.tar\.gz: TypeError: fetch failed/,
        );
        assert.match(error.message, /UNCUTSQL_MARIADB=off/);
        return true;
      },
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a checksum mismatch deletes the archive and fails", () =>
  withRoot(async (root) => {
    const calls: string[] = [];
    await assert.rejects(
      ensureServer({
        fetch: fakeFetch(new TextEncoder().encode("not a server"), calls),
        platform: "linux-x64",
        root,
      }),
      (error: Error) => {
        assert.match(error.message, /SHA-256 mismatch for mariadb-12\.3\.4-linux-systemd-x86_64/);
        assert.match(error.message, /UNCUTSQL_MARIADB_URL/);
        return true;
      },
    );
    assert.deepEqual(calls, [
      "https://archive.mariadb.org/mariadb-12.3.4/bintar-linux-systemd-x86_64/mariadb-12.3.4-linux-systemd-x86_64.tar.gz",
    ]);
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a failing source build fails with the build output and the remedy", () =>
  withRoot(async (root) => {
    // A verified source archive without CMakeLists.txt: CMake configuration fails.
    const body = await tarball(root, ["README"]);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const archives = { "test-x": { build: buildFromSource, file: "source.tar.gz", sha256 } };
    await assert.rejects(
      ensureServer({ archives, fetch: fakeFetch(body, []), platform: "test-x", root }),
      (error: Error) => {
        assert.match(error.message, /^Could not build MariaDB 12\.3\.4 from source\.tar\.gz: /);
        assert.match(error.message, /cmake/);
        assert.match(error.message, /Xcode command-line tools and CMake/);
        assert.match(error.message, /UNCUTSQL_MARIADB=off/);
        return true;
      },
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a build that produces no server fails with the remedy", () =>
  withRoot(async (root) => {
    const body = await tarball(root, ["README"]);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const archives = { "test-x": { build: async () => {}, file: "source.tar.gz", sha256 } };
    await assert.rejects(
      ensureServer({ archives, fetch: fakeFetch(body, []), platform: "test-x", root }),
      /The build of source\.tar\.gz did not produce bin\/mariadbd\.[\s\S]*UNCUTSQL_MARIADB=off/,
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a built server tree is cached and reused without a new build", () =>
  withRoot(async (root) => {
    const body = await tarball(root, ["CMakeLists.txt"]);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const builds: string[] = [];
    const build = async (paths: { source: string; target: string; work: string }) => {
      builds.push(paths.source);
      assert.ok(existsSync(join(paths.source, "CMakeLists.txt")));
      assert.deepEqual(await readdir(paths.work), []);
      mkdirSync(join(paths.target, "bin"), { recursive: true });
      writeFileSync(join(paths.target, "bin", "mariadbd"), "");
    };
    const calls: string[] = [];
    const options = {
      archives: { "test-x": { build, file: "source.tar.gz", sha256 } },
      fetch: fakeFetch(body, calls),
      platform: "test-x",
      root,
    };
    const first = await ensureServer(options);
    assert.equal(first, cacheDirectory("test-x", root));
    assert.equal(first, join(root, "12.3.4-test-x"));
    assert.ok(existsSync(join(first, "bin", "mariadbd")));
    assert.equal(await ensureServer(options), first);
    assert.equal(calls.length, 1);
    assert.equal(builds.length, 1);
    assert.deepEqual(await readdir(root), ["12.3.4-test-x"]);
  }));
