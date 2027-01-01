// The identity of external tables under lower_case_table_names 0, 1 and 2 (ADR 0024 Decision 5,
// ADR 0065 Decision 10.4), against a real MySQL server: how the server stores each name, and what
// the check answers for each declared spelling. Expected results are literal data.
//
// The embedded server is started once per setting, which is fixed when its datadir is initialized.
// Setting 0 skips on a case-insensitive host (MY-010158). `UNCUTSQL_MYSQL=off` skips every
// setting; an external server (`UNCUTSQL_MYSQL_URL`) runs only its own setting.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";
import mysql from "mysql2/promise";
import type { Connection } from "mysql2/promise";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";
import { dialect, toDatabaseSchema } from "@uncutsql/mysql";
import {
  externalCluster,
  quoteName,
  resolveServerConfig,
  startEmbedded,
} from "@uncutsql/mysql/native-testing";
import type { Cluster } from "@uncutsql/mysql/native-testing";

import {
  connectionCatalogIdentityQuery,
  lowerCaseNamesMessage,
  openConnection,
  parseTarget,
  readConnectionIdentity,
  setUpSession,
} from "../src/connection.ts";
import type { MysqlSession } from "../src/connection.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { externalMismatches, mysqlExternalCatalogQueries } from "../src/externals.ts";
import { applyMigrations, mysqlProfile } from "../src/index.ts";
import { externalCheckOptions } from "../src/profile.ts";
import { interceptStatements } from "./fake-server.ts";
import { runDatabases } from "./run-databases.ts";

type Setting = 0 | 1 | 2;

/** A value for each lower_case_table_names setting, in the order 0, 1, 2. */
type PerSetting<A> = readonly [A, A, A];

type Outcome = "alias refused" | "match" | "missing" | "owned" | "ownership unproven";

/** A declared `database.table`, by the database name without the run's prefix. */
type Spelling = readonly [database: string, table: string];

/** The creation spellings that differ by setting. */
const APP: PerSetting<string> = ["idm_app", "IDM_APP", "IDM_App"];
const AUTH: PerSetting<string> = ["IDM_Auth", "IDM_AUTH", "IDM_Auth"];

/** How the server stores each created name; `p` is the table created as `P`. */
const STORED: PerSetting<
  Record<"app" | "auth" | "dotted" | "p" | "sigma" | "umlaut" | "omega", string>
> = [
  {
    app: "idm_app",
    auth: "IDM_Auth",
    dotted: "İ",
    omega: "ΩDB",
    p: "P",
    sigma: "ΟΣ",
    umlaut: "ÖDB",
  },
  {
    app: "idm_app",
    auth: "idm_auth",
    dotted: "i",
    omega: "ωdb",
    p: "p",
    sigma: "οσ",
    umlaut: "ödb",
  },
  {
    app: "IDM_App",
    auth: "IDM_Auth",
    dotted: "İ",
    omega: "ΩDB",
    p: "P",
    sigma: "ΟΣ",
    umlaut: "ÖDB",
  },
];

/** The check's answers on a connection to the application database. */
const DECLARATIONS: readonly (readonly [Spelling, PerSetting<Outcome>])[] = [
  [
    ["IDM_Auth", "P"],
    ["match", "match", "match"],
  ],
  [
    ["IDM_AUTH", "P"],
    ["missing", "match", "match"],
  ],
  [
    ["idm_auth", "p"],
    ["missing", "match", "match"],
  ],
  [
    ["IDM_Auth", "no_such_table"],
    ["missing", "missing", "missing"],
  ],
  [
    ["idm_app", "own"],
    ["owned", "owned", "owned"],
  ],
  [
    ["IDM_APP", "own"],
    ["missing", "owned", "owned"],
  ],
  // At setting 0 `IDM_APP` is another database, which holds `v`.
  [
    ["IDM_APP", "v"],
    ["match", "owned", "owned"],
  ],
  [
    ["idm_sigma", "ΟΣ"],
    ["match", "alias refused", "match"],
  ],
  [
    ["idm_sigma", "οσ"],
    ["missing", "match", "alias refused"],
  ],
  [
    ["idm_sigma", "ος"],
    ["missing", "alias refused", "alias refused"],
  ],
  [
    ["idm_dotted", "İ"],
    ["match", "alias refused", "match"],
  ],
  [
    ["idm_dotted", "i"],
    ["missing", "match", "alias refused"],
  ],
  // Two code points against one: proven distinct.
  [
    ["idm_dotted", "i̇"],
    ["missing", "missing", "missing"],
  ],
];

/** The check's answers on a connection to the database created as `ÖDB`. */
const NON_ASCII_CONNECTION: readonly (readonly [Spelling, PerSetting<Outcome>])[] = [
  [
    ["ÖDB", "t"],
    ["owned", "ownership unproven", "owned"],
  ],
  [
    ["ödb", "t"],
    ["missing", "owned", "owned"],
  ],
  [
    ["ΩDB", "t"],
    ["match", "ownership unproven", "ownership unproven"],
  ],
];

const run = runDatabases();
const config = resolveServerConfig(process.env);

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (statements) => toDatabaseSchema(statements)));

/**
 * A declaration of `database.table` with column `a` as its primary key. The identity is swapped
 * into a parsed declaration, so it may be a name the grammar does not read.
 */
const declaration = ([database, name]: Spelling, type = "INT"): DatabaseTable => {
  const [parsed] =
    modelOf(`DECLARE EXTERNAL TABLE d.t (a ${type} NOT NULL, PRIMARY KEY (a))`).externals?.tables ??
    [];
  assert.ok(parsed !== undefined);
  return { ...parsed, identity: { name, schema: run.named(database) }, name };
};

const outcomeOf = (messages: readonly string[]): string => {
  const [message, ...others] = messages;
  if (message === undefined) {
    return "match";
  }
  const outcomes = [
    [/ is in the connection database /, "owned"],
    [/ has unproven connection-database ownership /, "ownership unproven"],
    [/unproven non-ASCII alias/, "alias refused"],
    [/ is missing$/, "missing"],
  ] as const;
  const found = outcomes.find(([pattern]) => pattern.test(message));
  return found === undefined || others.length > 0 ? messages.join("; ") : found[1];
};

/** Checks declarations on a real driver connection to `target`, recording the statements sent. */
const withCheck = async (
  target: string,
  setting: Setting,
  body: (
    check: (
      tables: readonly DatabaseTable[],
    ) => Promise<{ messages: string[]; statements: string[] }>,
  ) => Promise<void>,
): Promise<void> => {
  const connection = await Effect.runPromise(
    Effect.flatMap(parseTarget(target, {}), openConnection),
  );
  const statements: string[] = [];
  const session: MysqlSession = {
    query: (sql) => {
      statements.push(sql);
      return connection.query(sql);
    },
  };
  try {
    await Effect.runPromise(setUpSession(session));
    const identity = await Effect.runPromise(readConnectionIdentity(session));
    assert.equal(identity.lowerCaseTableNames, setting);
    const options = externalCheckOptions(mysqlProfile, identity);
    assert.ok(options !== undefined);
    await body(async (tables) => {
      const before = statements.length;
      const mismatches = await Effect.runPromise(
        externalMismatches(session, { tables: [...tables] }, options),
      );
      return {
        messages: mismatches.map(({ message }) => message),
        statements: statements.slice(before),
      };
    });
  } finally {
    await connection.close();
  }
};

const assertOutcomes = (
  target: string,
  setting: Setting,
  declarations: readonly (readonly [Spelling, PerSetting<Outcome>])[],
) =>
  withCheck(target, setting, async (check) => {
    const actual: string[] = [];
    for (const [spelling] of declarations) {
      const { messages } = await check([declaration(spelling)]);
      actual.push(`${spelling.join(".")}: ${outcomeOf(messages)}`);
    }
    assert.deepEqual(
      actual,
      declarations.map(([spelling, expected]) => `${spelling.join(".")}: ${expected[setting]}`),
    );
  });

const rowsOf = async (client: Connection, sql: string): Promise<Record<string, unknown>[]> =>
  (await client.query(sql))[0] as Record<string, unknown>[];

const table = (database: string, name: string, type = "INT"): string =>
  `CREATE TABLE ${quoteName(run.named(database))}.${quoteName(name)} (a ${type} NOT NULL PRIMARY KEY) ENGINE=InnoDB`;

const createDatabase = (database: string): string =>
  `CREATE DATABASE ${quoteName(run.named(database))}`;

const createFixtures = async (client: Connection, setting: Setting): Promise<void> => {
  for (const database of [
    APP[setting],
    AUTH[setting],
    "idm_mix",
    "idm_sigma",
    "idm_dotted",
    "ÖDB",
    "ΩDB",
    "idm_run",
  ]) {
    await client.query(createDatabase(database));
  }
  await client.query(table(APP[setting], "own"));
  await client.query(table(AUTH[setting], "P"));
  await client.query(table("idm_mix", "P", "BIGINT"));
  await client.query(table("idm_sigma", "ΟΣ"));
  await client.query(table("idm_dotted", "İ"));
  await client.query(table("ÖDB", "t"));
  await client.query(table("ΩDB", "t"));
  if (setting === 0) {
    await client.query(table("idm_mix", "p"));
    await client.query(createDatabase("IDM_APP"));
    await client.query(table("IDM_APP", "v"));
  } else {
    // The server refuses ASCII case variants of a table and of a database.
    await assert.rejects(client.query(table("idm_mix", "p")), { errno: 1050 });
    await assert.rejects(client.query(createDatabase(APP[setting].toLowerCase())), {
      errno: 1007,
    });
  }
};

const assertStored = async (client: Connection, setting: Setting): Promise<void> => {
  const rows = await rowsOf(
    client,
    "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES",
  );
  const prefix = run.named("");
  const tables = rows
    .map((row) => ({ db: String(row["db"]), name: String(row["name"]) }))
    .filter(({ db }) => db.startsWith(prefix))
    .map(({ db, name }) => `${db.slice(prefix.length)}.${name}`);
  const stored = STORED[setting];
  const expected = [
    `${stored.app}.own`,
    `${stored.auth}.${stored.p}`,
    `idm_mix.${stored.p}`,
    `idm_sigma.${stored.sigma}`,
    `idm_dotted.${stored.dotted}`,
    `${stored.umlaut}.t`,
    `${stored.omega}.t`,
    ...(setting === 0 ? ["idm_mix.p", "IDM_APP.v"] : []),
  ];
  assert.deepEqual(tables.toSorted(), expected.toSorted());
};

/** Two declarations whose names differ only by ASCII case. */
const assertCaseVariantPair = (target: string, setting: Setting) =>
  withCheck(target, setting, async (check) => {
    if (setting === 0) {
      // Each resolves to its own table, with its own type.
      const { messages } = await check([
        declaration(["idm_mix", "P"], "BIGINT"),
        declaration(["idm_mix", "p"]),
      ]);
      assert.deepEqual(messages, []);
      return;
    }
    const { messages, statements } = await check([
      declaration(["IDM_Auth", "P"]),
      declaration(["idm_auth", "p"]),
    ]);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /duplicates the folded identity/);
    assert.deepEqual(statements, []);
  });

/** Applies one migration to `idm_run` with `external` declared, recording the statements sent. */
const applyDeclaring = async (cluster: Cluster, external: Spelling) => {
  const app = run.named("idm_app2");
  const [database, name] = external;
  const statements: string[] = [];
  const result = await interceptStatements(
    (sql, send) => {
      statements.push(sql);
      return send();
    },
    () =>
      Effect.runPromise(
        Effect.result(
          applyMigrations(
            cluster.target(run.named("idm_run")),
            [
              migrationSource({
                down: `DROP TABLE ${app}.t`,
                id: 1,
                up: `CREATE DATABASE ${app};\nCREATE TABLE ${app}.t (a INT NOT NULL)`,
              }),
            ],
            modelOf(`
              CREATE DATABASE ${app};
              DECLARE EXTERNAL TABLE ${run.named(database)}.${name} (a INT NOT NULL, PRIMARY KEY (a));
              CREATE TABLE ${app}.t (a INT NOT NULL);
            `),
            () => Effect.void,
          ),
        ),
      ),
  );
  return { result, statements };
};

/** A refused run sends no statement that writes. */
const assertRefused = async (cluster: Cluster, external: Spelling, message: string) => {
  const { result, statements } = await applyDeclaring(cluster, external);
  assert.ok(result._tag === "Failure", "the run is refused");
  assert.ok(result.failure instanceof MysqlExecutionError, String(result.failure));
  assert.ok(result.failure.message.includes(message), result.failure.message);
  assert.deepEqual(result.failure.appliedIds, []);
  assert.deepEqual(
    statements.filter((sql) =>
      /^\s*(ALTER|CREATE|DELETE|DROP|INSERT|RENAME|TRUNCATE|UPDATE)\b/i.test(sql),
    ),
    [],
  );
  return statements;
};

const assertExecutor = async (
  cluster: Cluster,
  client: Connection,
  setting: Setting,
): Promise<void> => {
  if (setting === 0) {
    await assertRefused(cluster, ["idm_auth", "p"], "is missing");
  } else if (setting === 1) {
    const statements = await assertRefused(cluster, ["IDM_AUTH", "P"], lowerCaseNamesMessage);
    assert.ok(!statements.some((sql) => sql.includes("GET_LOCK")), "refused before the lock");
    assert.ok(!statements.includes(mysqlExternalCatalogQueries.tables()), "no catalog read");
  } else {
    // A case variant of the stored table applies, reading it by its stored spelling.
    const { result, statements } = await applyDeclaring(cluster, ["idm_auth", "p"]);
    assert.ok(result._tag === "Success", "the run applies");
    assert.deepEqual(result.success.appliedIds, [1]);
    const stored = [run.named("IDM_Auth"), "P"] as const;
    assert.ok(statements.includes(mysqlExternalCatalogQueries.columns(...stored)));
    assert.ok(statements.includes(mysqlExternalCatalogQueries.statistics(...stored)));
    // With nothing left to apply, the final recheck refuses an alias.
    await assertRefused(cluster, ["idm_sigma", "ος"], "unproven non-ASCII alias");
    const history = await rowsOf(
      client,
      `SELECT id FROM ${quoteName(run.named("idm_run"))}.__uncutsql_migrations`,
    );
    assert.deepEqual(
      history.map((row) => row["id"]),
      [1],
    );
    return;
  }
  const written = await rowsOf(
    client,
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = '${run.named("idm_run")}'`,
  );
  assert.deepEqual(written, []);
};

const checkSetting = async (cluster: Cluster, setting: Setting): Promise<void> => {
  const client = await mysql.createConnection(cluster.connection());
  try {
    await createFixtures(client, setting);
    await assertStored(client, setting);
    const application = cluster.target(run.named(APP[setting]));
    await assertOutcomes(application, setting, DECLARATIONS);
    await assertCaseVariantPair(application, setting);
    await assertOutcomes(cluster.target(run.named("ÖDB")), setting, NON_ASCII_CONNECTION);
    if (setting === 2) {
      // DATABASE() answers `ödb`: only the catalog spelling shows `ÖDB` to be that database.
      await withCheck(cluster.target(run.named("ÖDB")), setting, async (check) => {
        const { messages, statements } = await check([declaration(["ÖDB", "t"])]);
        assert.equal(outcomeOf(messages), "owned");
        assert.deepEqual(statements, [connectionCatalogIdentityQuery]);
      });
    }
    await assertExecutor(cluster, client, setting);
  } finally {
    await client.end();
  }
};

/** Runs the checks on `cluster`, then drops the run's databases. */
const checkAndDrop = async (cluster: Cluster, setting: Setting): Promise<void> => {
  try {
    await checkSetting(cluster, setting);
  } finally {
    await run.drop(cluster);
  }
};

const serverOf = async (
  cluster: Cluster,
): Promise<{ caseInsensitiveFiles: boolean; setting: number }> => {
  const client = await mysql.createConnection(cluster.connection());
  try {
    const [row] = await rowsOf(
      client,
      "SELECT @@GLOBAL.lower_case_table_names AS n, @@GLOBAL.lower_case_file_system AS f",
    );
    return { caseInsensitiveFiles: Number(row!["f"]) === 1, setting: Number(row!["n"]) };
  } finally {
    await client.end();
  }
};

// MySQL supports lower_case_table_names=2 only on a case-insensitive data directory.
const caseSensitiveFilesSkip =
  "lower_case_table_names=2 needs a case-insensitive data directory (lower_case_file_system=OFF)";

const checkOrSkip = async (t: TestContext, cluster: Cluster, setting: Setting): Promise<void> => {
  if (setting === 2 && !(await serverOf(cluster)).caseInsensitiveFiles) {
    t.skip(caseSensitiveFilesSkip);
    return;
  }
  await checkAndDrop(cluster, setting);
};

const identity = async (t: TestContext, setting: Setting): Promise<void> => {
  if (config.kind === "external") {
    const cluster = externalCluster(config.url);
    const actual = (await serverOf(cluster)).setting;
    if (actual !== setting) {
      t.skip(`the external server runs lower_case_table_names=${actual}`);
      return;
    }
    await checkOrSkip(t, cluster, setting);
    return;
  }
  const args = [`--lower-case-table-names=${setting}`];
  let cluster: Cluster;
  try {
    cluster = await startEmbedded({ args, initializeArgs: args });
  } catch (error) {
    const detail = `${String(error)} ${String((error as { cause?: unknown }).cause ?? "")}`;
    if (setting === 0 && detail.includes("MY-010158")) {
      t.skip("lower_case_table_names=0 needs a case-sensitive data directory (MY-010158)");
      return;
    }
    throw error;
  }
  try {
    await checkOrSkip(t, cluster, setting);
  } finally {
    await cluster.stop();
  }
};

for (const setting of [0, 1, 2] as const) {
  test(
    `external table identity under lower_case_table_names=${setting}`,
    { skip: config.kind === "off" ? config.reason : false },
    (t) => identity(t, setting),
  );
}
