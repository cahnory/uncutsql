// Native checks of the session settings (ADR 0075 Decision 5): what the parser accepts and refuses
// is what PostgreSQL's grammar does, and what replay refuses of a name, a context or a value is what
// the engine refuses, with its message.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";
import type pg from "pg";

import { taggedNodes } from "@uncutsql/core/utils";

import { buildOptionalValues } from "../../scripts/builtin-catalog-query.ts";
import { toDatabaseSchema } from "../../src/database.ts";
import { runningRole } from "../../src/documents.ts";
import { dialect } from "../../src/index.ts";
import { builtinSettingParameters } from "../../src/model/builtin-catalog.ts";
import { applyRoleSwitches } from "../../src/model/current-role.ts";
import {
  informationSchemaDomains,
  informationSchemaRelations,
} from "../../src/model/search-path.ts";
import { sessionSettingsOf } from "../../src/model/session-settings.ts";
import {
  hiddenEnumValues,
  hiddenParameters,
  parameterValue,
  settingStartValues,
} from "../../src/model/setting-values.ts";
import { statements as pathStatements, setup } from "../search-path-statements.ts";
import { refusedSettingForms, settingForms } from "../session-setting-forms.ts";
import { dependentForms, independentForms } from "../value-setting-forms.ts";
import type { ValueSettingForm } from "../value-setting-forms.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";
import type { NativeServer } from "./server.ts";
import { throughModel } from "./table-properties.ts";

/** The diagnostics of replaying `sql`. */
export const replayed = async (
  sql: string,
): Promise<readonly { code: string; message: string }[]> => {
  const result = await Effect.runPromise(
    Effect.result(
      Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
    ),
  );
  return Result.isSuccess(result)
    ? []
    : (result.failure as unknown as { diagnostics: { code: string; message: string }[] })
        .diagnostics;
};

/** The engine's first error running `script`, statement by statement. */
export const firstError = async (
  client: pg.Client,
  script: readonly string[],
): Promise<pg.DatabaseError | undefined> => {
  for (const statement of script) {
    const error = await client.query(statement).then(
      () => undefined,
      (failure: unknown) => failure as pg.DatabaseError,
    );
    if (error !== undefined) {
      return error;
    }
  }
  return undefined;
};

/** Replay's diagnostics of `script`, without the rule of the migration runner. */
export const replayedScript = async (script: readonly string[]) =>
  (await replayed(`${script.join(";\n")};`)).filter((item) => item.code !== "StatementAfterCommit");

/**
 * The scripts whose first engine error is not replay's first diagnostic, by the code of its
 * SQLSTATE and its message, each run in a database of its own.
 */
export const refusalDisagreements = async (
  server: NativeServer,
  scripts: readonly (readonly string[])[],
  codes: Readonly<Record<string, string>>,
): Promise<readonly string[]> => {
  const disagreements: string[] = [];
  for (const script of scripts) {
    await server.withDatabase(async (client) => {
      const error = await firstError(client, script);
      const found = await replayedScript(script);
      const agrees =
        error === undefined
          ? found.length === 0
          : found[0] !== undefined &&
            found[0].code === codes[error.code!] &&
            found[0].message.endsWith(error.message);
      if (!agrees) {
        disagreements.push(
          `${script.join("; ")}: ${error?.code} ${error?.message}, replay says ${JSON.stringify(found)}`,
        );
      }
    });
  }
  return disagreements;
};

/** Accepted by the engine: replay may still not model it, or refuse it by design. */
const deferred: ReadonlySet<string> = new Set(["NotModelledYet", "OpaqueStatement"]);

/** The diagnostic code of each SQLSTATE a setting statement gets. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "22023": "IncompatibleChange",
  "42602": "IncompatibleChange",
  "42704": "UndeclaredParameter",
  "55P02": "IncompatibleChange",
};

/** Runs `sql` on the engine and in replay; a message describes a disagreement. */
const disagreement = async (client: pg.Client, sql: string): Promise<string | undefined> => {
  const error = await client.query(sql).then(
    () => undefined,
    (failure: unknown) => failure as pg.DatabaseError,
  );
  await client.query("RESET ALL");
  const diagnostics = await replayed(sql);
  if (error === undefined) {
    return diagnostics.every((item) => deferred.has(item.code))
      ? undefined
      : `${sql}: the engine runs it, replay says ${diagnostics[0]!.message}`;
  }
  const [found] = diagnostics;
  return found !== undefined &&
    found.code === codes[error.code!] &&
    found.message.startsWith(error.message)
    ? undefined
    : `${sql}: ${error.code} ${error.message}, replay says ${JSON.stringify(diagnostics)}`;
};

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** A value each checked string parameter refuses. */
const invalidStrings: Readonly<Record<string, string>> = {
  backtrace_functions: "a;b",
  client_encoding: "nope",
  createrole_self_grant: "nonsense",
  DateStyle: "nonsense",
  restrict_nonsystem_relation_kind: "nonsense",
  wal_consistency_checking: "a b",
};

/**
 * The string parameters replay does not refuse any value of (planner decision S5): the value is
 * free text, depends on data of the server, or is checked by the task that models the setting.
 */
const uncheckedStrings: readonly string[] = [
  "TimeZone",
  "application_name",
  "default_table_access_method",
  "default_tablespace",
  "default_text_search_config",
  "dynamic_library_path",
  "extension_control_path",
  "lc_messages",
  "lc_monetary",
  "lc_numeric",
  "lc_time",
  "local_preload_libraries",
  "output_plugin_libraries",
  "search_path",
  "session_preload_libraries",
  "temp_tablespaces",
  "timezone_abbreviations",
];

/** Scripts whose settings replay tracks, one statement per item. */
const lifetimes: readonly (readonly string[])[] = [
  ["SET search_path = a", "SET row_security = off", "SET LOCAL search_path = b"],
  [
    "BEGIN",
    "SET LOCAL search_path = a",
    "SET row_security = off",
    "SET LOCAL DateStyle = German",
    "COMMIT",
  ],
  ["BEGIN", "SET search_path = a", "SET LOCAL search_path = b", "ROLLBACK"],
  [
    "BEGIN",
    "SET search_path = a",
    "SAVEPOINT s",
    "SET LOCAL search_path = b",
    "SAVEPOINT t",
    "SET search_path = c",
    "ROLLBACK TO t",
    "SET search_path = d",
    "RELEASE t",
    "SET LOCAL row_security = off",
    "ROLLBACK TO s",
    "RELEASE s",
    "COMMIT",
  ],
  [
    "BEGIN",
    "SET search_path = a",
    "SET LOCAL search_path = b",
    "COMMIT AND CHAIN",
    "SET search_path = c",
    "ROLLBACK AND CHAIN",
    "SET LOCAL search_path = d",
    "COMMIT",
  ],
  [
    "SET search_path = a",
    "RESET search_path",
    "SET DateStyle = German",
    "SET DateStyle = SQL",
    "SET IntervalStyle = sql_standard",
    "SET search_path FROM CURRENT",
    "SET IntervalStyle TO DEFAULT",
    "SET default_transaction_read_only = on",
    "SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE",
    "RESET ALL",
  ],
  [
    "SELECT set_config('search_path', 'a, b', false)",
    "SELECT set_config('search_path', 'c', true)",
    "BEGIN",
    "SELECT set_config('search_path', 'c', true)",
    "SELECT set_config('row_security', 'off', NULL)",
    "SELECT set_config('search_path', NULL, false), set_config('xmloption', 'document', 't')",
    "ROLLBACK",
    "SELECT set_config('search_path', NULL, false)",
  ],
];

/** The same around `PREPARE TRANSACTION`, for a server that allows it. */
const prepared: readonly string[] = [
  "BEGIN",
  "SET search_path = a",
  "SET LOCAL row_security = off",
  "PREPARE TRANSACTION 'uncutsql_settings'",
  "ROLLBACK PREPARED 'uncutsql_settings'",
];

/**
 * The positions of `script` at which the engine's settings are not the ones replay tracks. The
 * connection must have the settings it started with.
 */
const trackedDifferences = async (
  client: pg.Client,
  script: readonly string[],
): Promise<readonly string[]> => {
  const current = async (name: string): Promise<string> => {
    const { rows } = await client.query<{ value: string }>("SELECT current_setting($1) AS value", [
      name,
    ]);
    const checked = parameterValue(name, builtinSettingParameters().get(name)!, rows[0]!.value);
    return "value" in checked ? checked.value : rows[0]!.value;
  };
  const names = [...settingStartValues.keys()];
  const initial = new Map<string, string>();
  for (const name of names) {
    initial.set(name, await current(name));
  }
  const statements = await Effect.runPromise(dialect.parse([...script, "SHOW ALL"].join(";\n")));
  const tracked = sessionSettingsOf(statements);
  const failures: string[] = [];
  for (let position = 0; position < statements.length; position += 1) {
    const values = tracked.at(position);
    for (const name of names) {
      const expected = values.has(name) ? values.get(name) : initial.get(name);
      const found = await current(name);
      if (found !== expected) {
        failures.push(
          `${script.slice(0, position).join("; ")}: ${name} is ${found}, replay says ${expected}`,
        );
      }
    }
    await client.query(position < script.length ? script[position]! : "ROLLBACK");
  }
  await client.query("RESET ALL");
  return failures;
};

const conflicting = `CREATE SCHEMA app;
CREATE TYPE app.mood AS ENUM ('a');
CREATE TYPE mood AS ENUM ('b');
CREATE TABLE app.t (id integer PRIMARY KEY, m app.mood);
CREATE TABLE t (id integer PRIMARY KEY);`;

const pathChanges = `CREATE TABLE u (id serial PRIMARY KEY, t integer REFERENCES t, m mood);
CREATE VIEW v AS SELECT u.id, t.m FROM u JOIN t USING (id);
ALTER TABLE t ADD COLUMN n integer DEFAULT 1;
CREATE INDEX t_n ON t (n);
CREATE TYPE pair AS (a mood);
COMMENT ON TABLE t IS 'x';`;

/** Scripts that change the path, whose catalog is the one of replay's model. */
const pathScripts: readonly (readonly [name: string, script: string])[] = [
  ["SET", `${conflicting}\nSET search_path TO app, public;\n${pathChanges}`],
  [
    "a missing schema first",
    `${conflicting}\nSET search_path TO nope, public;\nCREATE TABLE u (m mood);`,
  ],
  [
    "SET LOCAL, then ROLLBACK",
    `${conflicting}\nBEGIN;\nSET LOCAL search_path TO app;\n${pathChanges}\nROLLBACK;\nALTER TABLE t ADD COLUMN after integer;\nCREATE TABLE w (m mood);`,
  ],
  [
    "SET LOCAL, then ROLLBACK TO",
    `${conflicting}\nBEGIN;\nSAVEPOINT s;\nSET LOCAL search_path TO app;\n${pathChanges}\nROLLBACK TO s;\nCREATE TABLE w (m mood);\nSET LOCAL search_path TO app;\nCREATE TABLE x (m mood);\nCOMMIT;`,
  ],
  [
    "the elements of CREATE SCHEMA",
    `${conflicting}\nSET search_path TO app;\nCREATE SCHEMA s CREATE TABLE own (id integer PRIMARY KEY, m mood) CREATE TABLE r (a integer REFERENCES t, b integer REFERENCES own);`,
  ],
  [
    "a schema created, renamed and dropped after the SET",
    `SET search_path TO one, two, public;
CREATE TABLE a (x integer);
CREATE SCHEMA two;
CREATE TABLE b (x integer);
ALTER SCHEMA two RENAME TO one;
CREATE TABLE c (x integer);
CREATE SCHEMA two;
DROP SCHEMA one CASCADE;
CREATE TABLE d (x integer);`,
  ],
];

/** Creations whose first schema is not an ordinary one, with the SQLSTATE of the engine. */
const pathCreations: readonly (readonly [path: string, sql: string, code?: string])[] = [
  ["''", "CREATE TABLE x (a integer)", "3F000"],
  ["nope", "CREATE TYPE x AS ENUM ('a')", "3F000"],
  ["nope", "CREATE FUNCTION x() RETURNS integer LANGUAGE sql AS 'SELECT 1'", "3F000"],
  ["nope", "CREATE PUBLICATION x FOR TABLES IN SCHEMA CURRENT_SCHEMA", "3F000"],
  ["pg_catalog", "CREATE TABLE x (a integer)", "42501"],
  ["pg_catalog", "CREATE VIEW x AS SELECT 1 AS a", "42501"],
  ["pg_catalog", "CREATE TYPE x AS (a integer)", "42501"],
  ["pg_catalog", "CREATE TYPE x AS ENUM ('a')"],
  ["pg_temp", "CREATE UNLOGGED TABLE x (a integer)", "42P16"],
  ["pg_temp", "CREATE TABLE x (a integer)"],
  ["pg_temp", "CREATE TABLE x AS SELECT 1 AS a"],
  ["pg_temp", "CREATE SEQUENCE x"],
  ["pg_temp", "CREATE VIEW x AS SELECT 1 AS a"],
  ["pg_temp", "CREATE MATERIALIZED VIEW x AS SELECT 1 AS a"],
];

export const sessionSettingTests = (
  native: (name: string, body: (t: TestContext) => Promise<void>) => void,
  server: NativeServer,
): void => {
  native("settings: the values that follow a setting, and those that do not", async (t) => {
    await server.withDatabase(async (client) => {
      for (const [forms, follows] of [
        [dependentForms, true],
        [independentForms, false],
      ] as const) {
        for (const form of forms) {
          const plain = await storedUnder(client, form, form.start);
          const changed = await storedUnder(client, form, form.set);
          if (changed === undefined) {
            t.diagnostic(`${form.name}: the server does not accept ${form.set}`);
          } else if (follows) {
            assert.notEqual(changed, plain, form.name);
          } else {
            assert.equal(changed, plain, form.name);
          }
        }
      }
    });
  });

  native("settings: a literal default is read when it is stored, a text one later", async () => {
    await server.withDatabase(async (client) => {
      await client.query("SET DateStyle TO SQL, DMY");
      await client.query(
        "CREATE TABLE t (i int, folded date DEFAULT '01/02/2020'::date, kept date DEFAULT '01/02/2020'::text::date)",
      );
      await client.query("SET DateStyle TO ISO, MDY");
      await client.query("INSERT INTO t (i) VALUES (1)");
      const { rows } = await client.query("SELECT folded::text, kept::text FROM t");
      assert.deepEqual(rows, [{ folded: "2020-02-01", kept: "2020-01-02" }]);
    });
  });

  /** The catalog after `script`, read under the path the connection starts with. */
  const catalogAfter = async (...script: readonly string[]): Promise<CatalogSnapshot> => {
    let snapshot: CatalogSnapshot | undefined;
    await server.withDatabase(async (client) => {
      for (const sql of script) {
        await client.query(sql);
      }
      await client.query("RESET ALL");
      snapshot = await catalogSnapshot(client);
    });
    return snapshot!;
  };

  native("search_path: replay's model gives the engine's catalog", async () => {
    for (const [name, script] of pathScripts) {
      const written = await throughModel(script);
      // Sent together, the statements before `BEGIN` would be of its transaction.
      const direct = await catalogAfter(...script.split(";\n"));
      assert.deepEqual(await catalogAfter(written), direct, name);
    }
  });

  native("search_path: the engine reads each statement as the one with schemas", async () => {
    const failures: string[] = [];
    for (const [written, qualified] of pathStatements) {
      try {
        assert.deepEqual(
          await catalogAfter(`${setup} SET search_path TO app, public; ${written}`),
          await catalogAfter(`${setup} ${qualified}`),
        );
      } catch (error) {
        failures.push(`${written}: ${(error as Error).message}`);
      }
    }
    assert.deepEqual(failures, []);
  });

  native("search_path: a call over two schemas reaches the overload the engine runs", () =>
    server.withDatabase(async (client) => {
      const overloads = `CREATE SCHEMA a; CREATE SCHEMA b;
CREATE FUNCTION a.f(integer) RETURNS text LANGUAGE sql AS 'SELECT ''a(integer)''';
CREATE FUNCTION b.f(integer) RETURNS text LANGUAGE sql AS 'SELECT ''b(integer)''';
CREATE FUNCTION b.f(integer, integer) RETURNS text LANGUAGE sql AS 'SELECT ''b(integer,integer)''';`;
      await client.query(overloads);
      for (const [path, call] of [
        ["a, b", "f(1)"],
        ["b, a", "f(1)"],
        ["a, b", "f(1, 2)"],
      ] as const) {
        await client.query(`SET search_path TO ${path}`);
        const { rows } = await client.query<{ readonly f: string }>(`SELECT ${call} AS f`);
        const view = `SET search_path TO ${path}; CREATE VIEW public.v AS SELECT ${call}`;
        const model = await Effect.runPromise(
          toDatabaseSchema(await Effect.runPromise(dialect.parse(`${overloads} ${view}`))),
        );
        const found = taggedNodes(model.views, "FunctionCall").map((node) => node["schema"]);
        assert.deepEqual(found, [rows[0]!.f.split("(")[0]], `${path}: ${call}`);
      }
    }),
  );

  native("information_schema: replay knows its relations and domains", () =>
    server.withDatabase(async (client) => {
      const names = async (sql: string) =>
        (await client.query<{ readonly name: string }>(sql)).rows
          .map(({ name }) => name)
          .toSorted();
      assert.deepEqual(
        await names(
          "SELECT relname AS name FROM pg_class WHERE relnamespace = 'information_schema'::regnamespace AND relkind IN ('r', 'v')",
        ),
        [...informationSchemaRelations].toSorted(),
      );
      assert.deepEqual(
        await names(
          "SELECT typname AS name FROM pg_type WHERE typnamespace = 'information_schema'::regnamespace AND typtype = 'd'",
        ),
        [...informationSchemaDomains].toSorted(),
      );
    }),
  );

  native("search_path: a creation in no schema or in a system one is what the engine does", () =>
    server.withDatabase(async (client) => {
      for (const [path, sql, code] of pathCreations) {
        await client.query("BEGIN");
        await client.query(`SET LOCAL search_path TO ${path}`);
        const error = await client.query(sql).then(
          () => undefined,
          (failure: unknown) => failure as pg.DatabaseError,
        );
        await client.query("ROLLBACK");
        assert.equal(error?.code, code, `${path}: ${sql}`);
        const diagnostics = await replayed(`SET search_path TO ${path}; ${sql}`);
        assert.deepEqual(
          diagnostics.filter((item) => !deferred.has(item.code)).map((item) => item.message),
          error === undefined ? [] : [error.message],
          `${path}: ${sql}`,
        );
      }
    }),
  );

  native("session_replication_role: the side writes of the flows are the engine's", () =>
    server.withDatabase(async (client) => {
      const setup = `CREATE TABLE p (a integer PRIMARY KEY);
CREATE TABLE c (a integer REFERENCES p ON DELETE CASCADE);
CREATE TABLE t (a integer); CREATE TABLE s (a integer); CREATE TABLE u (a integer);
CREATE TABLE log (a integer);
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO log VALUES (1); RETURN NEW; END $$;
CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();
CREATE TRIGGER h AFTER INSERT ON s FOR EACH ROW EXECUTE FUNCTION f();
ALTER TABLE s ENABLE REPLICA TRIGGER h;
CREATE RULE r AS ON INSERT TO u DO ALSO INSERT INTO log VALUES (NEW.a);
INSERT INTO p VALUES (1); INSERT INTO c VALUES (1);`;
      await client.query(setup);
      const rows = async (table: string) => (await client.query(`SELECT a FROM ${table}`)).rowCount;
      for (const role of ["origin", "local", "replica"]) {
        const set = `SET session_replication_role = ${role}`;
        for (const [statement, side] of [
          ["DELETE FROM p", "c"],
          ["INSERT INTO t VALUES (1)", "log"],
          ["INSERT INTO s VALUES (1)", "log"],
          ["INSERT INTO u VALUES (1)", "log"],
        ] as const) {
          const before = await rows(side);
          await client.query(`BEGIN; ${set}; ${statement}`);
          const wrote = (await rows(side)) !== before;
          await client.query("ROLLBACK");
          const flows = (
            await Effect.runPromise(
              Effect.flatMap(dialect.parse(`${setup} ${set}; ${statement}`), (ast) =>
                dialect.toDataFlow!(ast),
              ),
            )
          ).filter((flow) => flow._tag === "DataFlow");
          // The flows of the last statement: a rule adds one of its own.
          const own = flows.filter((flow) => flow.statement === flows.at(-1)!.statement);
          const modelled = own.some(
            (flow) =>
              flow.target?.name === side ||
              flow.sideWrites === "every table" ||
              flow.sideWrites.some((table) => table.name === side),
          );
          assert.equal(modelled, wrote, `${role}: ${statement}`);
        }
        // The foreign key is enforced by triggers, which do not fire under `replica`.
        await client.query(`BEGIN; ${set}`);
        const code = await client.query("INSERT INTO c VALUES (99)").then(
          () => undefined,
          (error: pg.DatabaseError) => error.code,
        );
        await client.query("ROLLBACK");
        assert.equal(code, role === "replica" ? undefined : "23503", role);
      }
    }),
  );

  native("SET, RESET and SHOW: the engine's grammar takes and refuses the same forms", () =>
    server.withDatabase(async (client) => {
      /** The SQLSTATE PostgreSQL gives `sql`, or `undefined` when it runs. */
      const state = (sql: string) =>
        client.query(sql).then(
          () => undefined,
          (error: { readonly code?: string }) => error.code,
        );
      const failures: string[] = [];
      for (const forms of settingForms) {
        for (const sql of forms) {
          // A form may fail when it runs, never as a syntax error.
          const code = await state(sql);
          if (code === "42601") {
            failures.push(`refused: ${sql}`);
          }
          await client.query("RESET SESSION AUTHORIZATION");
          await client.query("RESET ALL");
        }
      }
      for (const [sql] of refusedSettingForms) {
        if ((await state(sql)) === undefined) {
          failures.push(`accepted: ${sql}`);
        }
      }
      assert.deepEqual(failures, []);
    }),
  );

  native("settings: every parameter's name and context are checked as the engine does", () =>
    server.withDatabase(async (client) => {
      const failures: (string | undefined)[] = [];
      for (const [name, parameter] of [...builtinSettingParameters(), ...hiddenParameters]) {
        if (name === "role" || name === "session_authorization") {
          continue;
        }
        failures.push(await disagreement(client, `SHOW ${name}`));
        if (parameter.context !== "user" && parameter.context !== "superuser") {
          failures.push(await disagreement(client, `SET ${name} TO DEFAULT`));
          failures.push(await disagreement(client, `RESET ${name}`));
        }
      }
      for (const sql of [
        "SHOW nonsense",
        "SET nonsense TO 1",
        "RESET nonsense",
        "SET nonsense TO 1, 2",
        "SET work_mem TO 1, 2",
        "SET a.b TO 'anything'",
        "SET a.b TO 1, 2",
        "RESET a.b",
        'SET "a..b" TO 1',
        "SET sort_mem TO '1MB'",
        "SET seed TO DEFAULT",
        "RESET seed",
        "RESET transaction_isolation",
        "SET transaction_read_only TO DEFAULT",
        "SET transaction_deferrable TO DEFAULT",
        "RESET ALL",
        "SHOW ALL",
      ]) {
        failures.push(await disagreement(client, sql));
      }
      assert.deepEqual(
        failures.filter((failure) => failure !== undefined),
        [],
      );
    }),
  );

  native("settings: a valid and an invalid value of each settable parameter agree", () =>
    server.withDatabase(async (client) => {
      const { rows } = await client.query<{ name: string; setting: string }>(
        "SELECT name, setting FROM pg_settings",
      );
      const current = new Map(rows.map((row) => [row.name, row.setting]));
      const failures: (string | undefined)[] = [];
      const unchecked: string[] = [];
      for (const [name, parameter] of [...builtinSettingParameters(), ...hiddenParameters]) {
        const { context, max, type } = parameter;
        if (
          (context !== "user" && context !== "superuser") ||
          name === "role" ||
          name === "session_authorization"
        ) {
          continue;
        }
        const valid = name === "seed" ? "0.5" : (current.get(name) ?? String(max));
        failures.push(await disagreement(client, `SET ${name} TO ${literal(valid)}`));
        const invalid =
          type === "bool"
            ? ["maybe", "o"]
            : type === "enum"
              ? ["nonsense"]
              : type === "string"
                ? invalidStrings[name] === undefined
                  ? []
                  : [invalidStrings[name]]
                : ["nonsense", "1 nonsense", ...(max! < 2 ** 40 ? [String(max! * 2 + 1)] : [])];
        if (invalid.length === 0) {
          unchecked.push(name);
        }
        for (const value of invalid) {
          failures.push(await disagreement(client, `SET ${name} TO ${literal(value)}`));
        }
      }
      assert.deepEqual(
        failures.filter((failure) => failure !== undefined),
        [],
      );
      assert.deepEqual(unchecked.toSorted(), [...uncheckedStrings]);
    }),
  );

  native("settings: the enum spellings the engine takes are the recorded ones", () =>
    server.withDatabase(async (client) => {
      const failures: string[] = [];
      const candidates = [
        "true",
        "false",
        "yes",
        "no",
        "on",
        "off",
        "1",
        "0",
        "t",
        "f",
        "y",
        "n",
        "debug",
        "debug1",
        "info",
        "log",
        "notice",
        "warning",
        "error",
        "fatal",
        "panic",
        "all",
        "none",
        "auto",
        "default",
        "always",
        "never",
      ];
      for (const [name, parameter] of builtinSettingParameters()) {
        const { context, enumValues, type } = parameter;
        if (type !== "enum" || (context !== "user" && context !== "superuser")) {
          continue;
        }
        const values = [...enumValues!, ...(hiddenEnumValues.get(name) ?? [])];
        // A value of a build option this server was built without: the engine refuses it.
        const { rows } = await client.query<{ values: string[] }>(
          "SELECT enumvals AS values FROM pg_settings WHERE name = $1",
          [name],
        );
        const built = new Set(rows[0]!.values.map((value) => value.toLowerCase()));
        const missing = (value: string) =>
          (buildOptionalValues.get(name) ?? []).includes(value.toLowerCase()) &&
          !built.has(value.toLowerCase());
        for (const value of new Set([...values, ...candidates, ...values.map(upper)])) {
          if (missing(value)) {
            continue;
          }
          const accepted = await client.query(`SET ${name} TO ${literal(value)}`).then(
            () => true,
            () => false,
          );
          await client.query("RESET ALL");
          if (accepted !== "value" in parameterValue(name, parameter, value)) {
            failures.push(`${name} = ${value}: the engine ${accepted ? "takes" : "refuses"} it`);
          }
        }
      }
      assert.deepEqual(failures, []);
    }),
  );

  native("settings: units, ranges and number spellings are read as the engine reads them", () =>
    server.withDatabase(async (client) => {
      const failures: string[] = [];
      const cases: Readonly<Record<string, readonly string[]>> = {
        cpu_tuple_cost: ["1.5", "-1", "inf", "NaN", "0x10", ".5", " .5", "1e400"],
        effective_cache_size: ["1000kB", "1.5GB", "3 B", "1MB ", " 2MB", "2 M B"],
        extra_float_digits: ["3", "-16", "4", "1.5", "2.5", "010", "08", "1e0", "+1"],
        statement_timeout: ["1.5s", "500us", "2.5min", "1d", "1h", "0x10ms", "-1", "25d", "1S"],
        temp_buffers: ["1.5MB", "100", "1TB", "1GB"],
        vacuum_cost_delay: ["500us", "0.2s", "1min", "-1", "1kB"],
        work_mem: ["64kB", "64KB", "0x100", "1.5GB", "1e3kB", "100 kB", "1MB kB", "63", "4TB"],
      };
      for (const [name, values] of Object.entries(cases)) {
        const parameter = builtinSettingParameters().get(name)!;
        for (const value of values) {
          const sql = `SET ${name} TO ${literal(value)}`;
          const error = await client.query(sql).then(
            () => undefined,
            (failure: pg.DatabaseError) => failure.message,
          );
          const checked = parameterValue(name, parameter, value);
          if (error !== undefined) {
            if (!("message" in checked) || checked.message !== error) {
              failures.push(`${sql}: ${error}, replay gives ${JSON.stringify(checked)}`);
            }
          } else {
            const { rows } = await client.query<{ setting: string }>(
              "SELECT setting FROM pg_settings WHERE name = $1",
              [name],
            );
            if (!("value" in checked) || Number(checked.value) !== Number(rows[0]!.setting)) {
              failures.push(`${sql}: ${rows[0]!.setting}, replay gives ${JSON.stringify(checked)}`);
            }
          }
          await client.query("RESET ALL");
        }
      }
      // Numbers written as SQL constants reach the setting in decimal.
      for (const sql of [
        "SET work_mem TO 0o200",
        "SET work_mem TO 010",
        "SET work_mem TO 1_000",
        "SET work_mem TO 0b1",
        "SET DateStyle TO ISO, DMY",
        "SET DateStyle TO German, SQL",
        "SET DateStyle TO 'ISO,'",
        "SET client_encoding TO 'UniCode'",
        "SET search_path TO 'a b', \"C\"",
        "SET createrole_self_grant TO 'set, inherit'",
        "SET standard_conforming_strings TO off",
        "SET transform_null_equals TO on",
      ]) {
        const found = await disagreement(client, sql);
        if (found !== undefined) {
          failures.push(found);
        }
      }
      assert.deepEqual(failures, []);
    }),
  );

  native("settings: the tracked values are the engine's before every statement", () =>
    server.withDatabase(async (client) => {
      const failures: string[] = [];
      for (const script of lifetimes) {
        failures.push(...(await trackedDifferences(client, script)));
      }
      const { rows } = await client.query<{ max_prepared_transactions: string }>(
        "SHOW max_prepared_transactions",
      );
      if (rows[0]!.max_prepared_transactions !== "0") {
        failures.push(...(await trackedDifferences(client, prepared)));
      }
      assert.deepEqual(failures, []);
    }),
  );

  native("settings: set_config switches the role as the engine does", () =>
    server.withDatabase(async (client) => {
      const script = [
        "SELECT set_config('role', 'uncutsql_settings_role', false)",
        "SELECT set_config('role', 'none', false)",
        "BEGIN",
        "SELECT set_config('session_authorization', 'uncutsql_settings_role', true)",
        "COMMIT",
        "SELECT set_config('role', 'uncutsql_settings_role', true)",
        "SET ROLE uncutsql_settings_role",
        "SELECT set_config('role', NULL, false)",
        "SHOW ALL",
      ];
      const statements = applyRoleSwitches(
        await Effect.runPromise(dialect.parse(script.join(";\n"))),
      );
      const user = async () =>
        (await client.query<{ name: string }>("SELECT current_user AS name")).rows[0]!.name;
      const migration = await user();
      await client.query("CREATE ROLE uncutsql_settings_role");
      try {
        for (const [position, sql] of script.entries()) {
          assert.equal(
            await user(),
            runningRole(statements, position)?.current ?? migration,
            script.slice(0, position).join("; "),
          );
          await client.query(sql);
        }
      } finally {
        await client.query("RESET SESSION AUTHORIZATION");
        await client.query("DROP ROLE uncutsql_settings_role");
      }
    }),
  );

  native("settings: the creation defaults give the engine's tablespaces and methods", () =>
    server.withDatabase(async (client) => {
      const space = "uncutsql_defaults_ts";
      await client.query("SET allow_in_place_tablespaces = on");
      await client.query(`CREATE TABLESPACE ${space} LOCATION ''`);
      const script = [
        "CREATE ACCESS METHOD am TYPE TABLE HANDLER heap_tableam_handler",
        "CREATE TABLE src (a integer PRIMARY KEY, b integer)",
        "CREATE INDEX src_b ON src (b)",
        "CREATE TABLE q (a integer) PARTITION BY RANGE (a)",
        "CREATE INDEX q_a ON q (a)",
        `SET default_tablespace = ${space}`,
        "SET default_table_access_method = am",
        "CREATE TABLE t (a integer PRIMARY KEY)",
        "CREATE TABLE p (a integer PRIMARY KEY) PARTITION BY RANGE (a)",
        "CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (1)",
        "CREATE TABLE q1 PARTITION OF q FOR VALUES FROM (0) TO (1)",
        "CREATE MATERIALIZED VIEW m AS SELECT a FROM t",
        "CREATE TABLE l (LIKE src INCLUDING INDEXES)",
        "ALTER TABLE src SET ACCESS METHOD DEFAULT",
        "ALTER TABLE src ALTER COLUMN b TYPE bigint",
      ];
      const placed = async (statements: readonly string[]) => {
        let found: unknown;
        await server.withDatabase(async (own) => {
          for (const sql of statements) {
            await own.query(sql);
          }
          ({ rows: found } = await own.query(
            `SELECT c.relname, t.spcname, a.amname FROM pg_class c
             LEFT JOIN pg_tablespace t ON t.oid = c.reltablespace
             LEFT JOIN pg_am a ON a.oid = c.relam
             WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1`,
          ));
        });
        return found;
      };
      try {
        const written = await throughModel(
          [`DECLARE EXTERNAL TABLESPACE ${space}`, ...script].join(";\n"),
        );
        assert.deepEqual(await placed([written]), await placed(script));
      } finally {
        await client.query(`DROP TABLESPACE ${space}`);
      }
    }),
  );

  native("settings: the names a setting takes are refused as the engine does", () =>
    server.withDatabase(async (client) => {
      const failures: string[] = [];
      for (const sql of [
        "SET default_tablespace = nope",
        "SET temp_tablespaces = 'a, nope'",
        "SET temp_tablespaces = nope, pg_default",
        "SET default_table_access_method = nope",
        "SET default_table_access_method = ''",
        "SET default_table_access_method = btree",
        "SET default_text_search_config = nope",
        "SET default_text_search_config = 'x.simple'",
        "SET default_tablespace = pg_default; CREATE TABLE t (a integer) PARTITION BY RANGE (a)",
        "SET default_tablespace = pg_global; CREATE VIEW v AS SELECT 1 AS a",
        "SET default_tablespace = pg_global",
        "SET temp_tablespaces = pg_global",
        "SET default_text_search_config = english",
      ]) {
        let message = "";
        for (const statement of sql.split("; ")) {
          message ||= await client.query(statement).then(
            () => "",
            (error: pg.DatabaseError) => error.message,
          );
        }
        await client.query("RESET ALL");
        await client.query("DROP TABLE IF EXISTS t");
        const found = (await replayed(sql)).map((item) => item.message);
        // Replay words the statement before PostgreSQL's message.
        if (found.length !== (message === "" ? 0 : 1) || !(found[0] ?? "").endsWith(message)) {
          failures.push(`${sql}: ${message}, replay says ${found.join()}`);
        }
      }
      assert.deepEqual(failures, []);
    }),
  );

  native("settings: the transaction modes are refused and applied as the engine does", () =>
    server.withDatabase(async (client) => {
      const failures: string[] = [];
      const create = "CREATE TABLE u (a int)";
      for (const script of [
        ["SET default_transaction_read_only = on", create],
        ["SELECT set_config('default_transaction_read_only', 'on', false)", create],
        ["SET default_transaction_read_only = on", "RESET ALL", create],
        ["BEGIN", "SET default_transaction_read_only = on", "ROLLBACK", create],
        ["BEGIN", "SET transaction_read_only = on", create],
        ["SET transaction_read_only = on", create],
        ["BEGIN READ ONLY", "SELECT 1", "SET transaction_read_only = off"],
        ["BEGIN", "SELECT set_config('transaction_isolation', 'serializable', true)"],
        ["BEGIN", "SAVEPOINT s", "SET LOCAL transaction_deferrable = on"],
        ["BEGIN", "SELECT 1", "SET LOCAL transaction_timeout = '5min'", create],
        ["BEGIN", "SAVEPOINT s", "SET transaction_timeout = '5min'", "ROLLBACK"],
        ["BEGIN", "SAVEPOINT s", "RESET transaction_timeout", "ROLLBACK"],
        ["BEGIN", "SELECT 1", "SELECT set_config('transaction_timeout', '5min', true)", create],
        ["BEGIN", "SAVEPOINT s", "SELECT set_config('transaction_timeout', '5min', true)", create],
      ]) {
        let message: string | undefined;
        for (const sql of script) {
          message ??= await client.query(sql).then(
            () => undefined,
            (error: pg.DatabaseError) => error.message,
          );
        }
        await client.query("ROLLBACK");
        await client.query("RESET ALL");
        await client.query("DROP TABLE IF EXISTS u");
        const found = (await replayed(script.join("; "))).map((item) => item.message);
        if (found.join() !== (message ?? "")) {
          failures.push(`${script.join("; ")}: ${message}, replay says ${found.join()}`);
        }
      }
      assert.deepEqual(failures, []);
    }),
  );
};

/** The start values replay assumes (planner decision S10), whatever the cluster's are. */
const startSettings = [
  "SET DateStyle TO ISO, MDY",
  "SET IntervalStyle TO postgres",
  "SET extra_float_digits TO 1",
  "SET bytea_output TO hex",
  "SET xmloption TO content",
  "SET array_nulls TO on",
  "SET TimeZone TO 'UTC'",
  "SET lc_monetary TO 'C'",
  "SET lc_numeric TO 'C'",
  "SET lc_time TO 'C'",
].join("; ");

/**
 * What `o` holds after the write of `form` under `set`, or the error, read under the start
 * values; `undefined` when the server lacks what `set` names, such as a locale.
 */
const storedUnder = async (
  client: pg.Client,
  { setup, write }: ValueSettingForm,
  set: string | undefined,
): Promise<string | undefined> => {
  await client.query("RESET ALL");
  await client.query("BEGIN");
  try {
    await client.query(startSettings);
    await client.query(setup);
    if (set !== undefined) {
      const known = await client.query(set).then(
        () => true,
        () => false,
      );
      if (!known) {
        return undefined;
      }
    }
    const failed = await client.query(write).then(
      () => undefined,
      (error: unknown) => (error as pg.DatabaseError).code,
    );
    if (failed !== undefined) {
      return `error ${failed}`;
    }
    await client.query(startSettings);
    const { rows } = await client.query<{ v: string }>("SELECT v::text AS v FROM o");
    return rows.map((row) => row.v).join();
  } finally {
    await client.query("ROLLBACK");
  }
};

const upper = (value: string): string => value.toUpperCase();
