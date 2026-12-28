// ADR 0075 Decision 5.1 (PGS-03-2): every SET, RESET and SHOW form parses to a typed node and is
// written back canonically. PGS-03-3: replay checks names, values and contexts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { combineDocuments } from "../src/documents.ts";
import { dialect, grammar, schema, settingEffects } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { sessionSettingsOf } from "../src/model/session-settings.ts";
import { trivia } from "../src/tokens.ts";
import { refusedSettingForms, settingForms } from "./session-setting-forms.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const encode = (sql: string) => Effect.runSync(documents.encode(parse(sql)));
const nodes = (sql: string) =>
  parse(sql).map((statement) => {
    const { source: _source, ...node } = statement as typeof statement & { source?: unknown };
    return node;
  });

test("every SET, RESET and SHOW form round-trips through canonical SQL", () => {
  for (const [sql, expected] of settingForms) {
    const written = encode(sql);
    assert.equal(written, `${expected};`, sql);
    assert.deepEqual(nodes(written), nodes(sql), sql);
  }
});

test("the nodes are typed; spellings of one parameter give one node", () => {
  assert.deepEqual(
    nodes(
      "SET SESSION a.B TO x, 'y', -1; SET LOCAL TIME ZONE INTERVAL '1' HOUR TO MINUTE; SET TIME ZONE LOCAL; SET SCHEMA 's'; SET NAMES; SET work_mem FROM CURRENT",
    ),
    [
      {
        _tag: "SetSetting",
        name: "a.b",
        value: [
          { kind: "identifier", value: "x" },
          { kind: "string", value: "y" },
          { kind: "number", value: "-1" },
        ],
      },
      {
        _tag: "SetSetting",
        local: true,
        name: "TimeZone",
        value: { fields: "HOUR TO MINUTE", kind: "interval", value: "1" },
      },
      { _tag: "SetSetting", name: "TimeZone", value: "DEFAULT" },
      { _tag: "SetSetting", name: "search_path", value: [{ kind: "string", value: "s" }] },
      { _tag: "SetSetting", name: "client_encoding", value: "DEFAULT" },
      { _tag: "SetSetting", name: "work_mem", value: "FROM CURRENT" },
    ],
  );
  assert.deepEqual(
    nodes("RESET TIME ZONE; RESET ALL; SHOW TRANSACTION ISOLATION LEVEL; SHOW ALL"),
    [
      { _tag: "ResetSetting", name: "TimeZone" },
      { _tag: "ResetAllSettings" },
      { _tag: "ShowSetting", name: "transaction_isolation" },
      { _tag: "ShowAllSettings" },
    ],
  );
});

test("the role parameters are the role switches", () => {
  assert.deepEqual(
    nodes(
      "SET role TO r; SET LOCAL \"Role\" = DEFAULT; SET SESSION role TO 'none'; SET session_authorization TO DEFAULT; SET LOCAL session_authorization = r; RESET role; RESET session_authorization",
    ),
    [
      { _tag: "SetRole", role: "r" },
      { _tag: "SetRole", scope: "LOCAL" },
      { _tag: "SetRole", scope: "SESSION" },
      { _tag: "SetSessionAuthorization" },
      { _tag: "SetSessionAuthorization", role: "r", scope: "LOCAL" },
      { _tag: "ResetRole" },
      { _tag: "ResetSessionAuthorization" },
    ],
  );
});

test("forms PostgreSQL refuses are refused", () => {
  for (const [sql, message] of refusedSettingForms) {
    const result = Effect.runSync(Effect.result(documents.decode(sql)));
    assert.ok(Result.isFailure(result), `${sql} should be rejected`);
    assert.match(result.failure.message, message, sql);
  }
});

test("a hand-built node with another node's parameter does not encode", () => {
  for (const [codec, value] of [
    [grammar.setSetting, { _tag: "SetSetting", name: "role", value: "DEFAULT" }],
    [grammar.setSetting, { _tag: "SetSetting", name: "timezone", value: "DEFAULT" }],
    [
      grammar.setSetting,
      { _tag: "SetSetting", name: "a", value: { kind: "interval", value: "1" } },
    ],
    [grammar.resetSetting, { _tag: "ResetSetting", name: "role" }],
    [grammar.showSetting, { _tag: "ShowSetting", name: "TIMEZONE" }],
  ] as const) {
    const result = Effect.runSync(Effect.result(codec.encode(value as never)));
    assert.ok(Result.isFailure(result), JSON.stringify(value));
  }
});

test("the statements have their command tags", () => {
  assert.deepEqual(parse("SET a TO 1; RESET a; RESET ALL; SHOW a; SHOW ALL").map(commandTag), [
    "SET",
    "RESET",
    "RESET",
    "SHOW",
    "SHOW",
  ]);
});

const diagnostics = (sql: string) => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql), "after")));
  return Result.isSuccess(result)
    ? []
    : (
        result.failure as unknown as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => [code, message]);
};

test("an unknown parameter is undeclared in SET, RESET and SHOW", () => {
  const found = [["UndeclaredParameter", 'unrecognized configuration parameter "nonsense"']];
  for (const sql of ["SET nonsense TO 1", "RESET nonsense", "SHOW nonsense"]) {
    assert.deepEqual(diagnostics(sql), found, sql);
  }
});

test("a context that forbids SET is refused for SET and RESET, not for SHOW", () => {
  for (const [name, reason] of [
    ["server_version", "cannot be changed"],
    ["is_superuser", "cannot be changed"],
    ["max_connections", "cannot be changed without restarting the server"],
    ["autovacuum", "cannot be changed now"],
    ["log_connections", "cannot be set after connection start"],
  ]) {
    const found = [["IncompatibleChange", `parameter "${name}" ${reason}`]];
    assert.deepEqual(diagnostics(`SET ${name} TO DEFAULT`), found);
    assert.deepEqual(diagnostics(`RESET ${name}`), found);
    assert.deepEqual(diagnostics(`SHOW ${name}`), []);
  }
});

test("a value is checked for its type, range, unit and count", () => {
  for (const [sql, message] of [
    ["SET enable_seqscan TO maybe", 'parameter "enable_seqscan" requires a Boolean value'],
    ["SET work_mem TO 'x'", 'invalid value for parameter "work_mem": "x"'],
    ["SET work_mem TO '1 parsec'", 'invalid value for parameter "work_mem": "1 parsec"'],
    ["SET work_mem TO 1, 2", "SET work_mem takes only one argument"],
    [
      "SET work_mem TO 1",
      '1 kB is outside the valid range for parameter "work_mem" (64 kB .. 2147483647 kB)',
    ],
    ["SET IntervalStyle TO x", 'invalid value for parameter "IntervalStyle": "x"'],
    ["SET client_encoding TO 'nope'", 'invalid value for parameter "client_encoding": "nope"'],
    ["SET NAMES 'nope'", 'invalid value for parameter "client_encoding": "nope"'],
    ["SET DateStyle TO 'ISO,'", 'invalid value for parameter "DateStyle": "ISO,"'],
    ["SET seed TO 2", '2 is outside the valid range for parameter "seed" (-1 .. 1)'],
    ["RESET seed", 'parameter "seed" cannot be reset'],
    ["SET transaction_isolation TO DEFAULT", 'parameter "transaction_isolation" cannot be reset'],
  ]) {
    assert.deepEqual(diagnostics(sql!), [["IncompatibleChange", message]], sql);
  }
});

test("a placeholder takes any value; a malformed one is refused", () => {
  assert.deepEqual(diagnostics("SET a.b TO 'x'; RESET a.b; SHOW a.b; SHOW c.d"), []);
  assert.equal(diagnostics('SET "a..b" TO 1')[0]![0], "IncompatibleChange");
  assert.deepEqual(diagnostics("SET a.b TO 1, 2"), [
    ["IncompatibleChange", "SET a.b takes only one argument"],
  ]);
});

test("the settings that change how later text is read are refused by design", () => {
  assert.deepEqual(diagnostics("SET standard_conforming_strings TO off"), [
    [
      "OpaqueStatement",
      "standard_conforming_strings = off changes how later string constants are read: write E'…' strings instead",
    ],
  ]);
  assert.deepEqual(diagnostics("SET transform_null_equals TO true"), [
    [
      "OpaqueStatement",
      "transform_null_equals = on changes how later comparisons with NULL are read: write IS NULL instead",
    ],
  ]);
});

test("SHOW, RESET ALL, start values and settings without effect are accepted", () => {
  const sql = `SHOW ALL; SHOW TIME ZONE; SHOW SESSION AUTHORIZATION; RESET ALL; RESET search_path;
    SET work_mem TO '64MB'; SET LOCAL statement_timeout = '5s'; SET application_name TO 'x';
    SET client_encoding TO 'latin1'; SET work_mem FROM CURRENT; SET seed = 0.5;
    SET search_path TO public; SET search_path = "public"; SET SCHEMA 'public';
    SET standard_conforming_strings = true; SET transform_null_equals = 'f';
    SET session_replication_role = 'ORIGIN'; SET row_security TO 1; SET DateStyle TO iso;
    SET default_transaction_isolation TO 'READ COMMITTED'; SET transaction_read_only TO off;
    SET default_tablespace = ''; SET default_table_access_method = heap; SET TIME ZONE DEFAULT;
    SET extra_float_digits = '1'; SET xmloption TO DEFAULT`;
  assert.deepEqual(diagnostics(sql), []);
  const found = Effect.runSync(dialect.toDataFlow!(parse(sql)));
  assert.equal(found.length, parse(sql).length);
  assert.ok(found.every((flow) => flow._tag === "StructureFlow" && flow.steps.length === 0));
});

test("a setting that changes how values print or read is accepted at any value", () => {
  for (const sql of [
    "SET DateStyle = German",
    "SET IntervalStyle = sql_standard",
    "SET TIME ZONE 'UTC'",
    "SET TIME ZONE INTERVAL '+01' HOUR",
    "SET extra_float_digits = 3",
    "SET bytea_output = escape",
    "SET xmloption = document",
    "SET lc_monetary = 'C'",
    "SET array_nulls = off",
  ]) {
    assert.deepEqual(diagnostics(sql), [], sql);
  }
});

/** The settings that differ from their start value after the statements of `sql`. */
const values = (...documents: string[]) => {
  const statements = combineDocuments(documents.map((sql) => parse(`${sql}; SHOW ALL`)));
  return Object.fromEntries(sessionSettingsOf(statements).at(statements.length - 1));
};
const path = (...names: string[]) => ({ search_path: JSON.stringify(names) });

test("SET lasts to the end of the document, SET LOCAL to the end of its transaction", () => {
  for (const [sql, expected] of [
    ["SET search_path = a", path("a")],
    ["SET LOCAL search_path = a", {}],
    ["BEGIN; SET LOCAL search_path = a", path("a")],
    ["BEGIN; SET LOCAL search_path = a; COMMIT", {}],
    ["BEGIN; SET search_path = a; SET LOCAL search_path = b; COMMIT AND CHAIN", path("a")],
    ["BEGIN; SET LOCAL search_path = a; PREPARE TRANSACTION 'g'", {}],
    ["BEGIN; SET search_path = a; PREPARE TRANSACTION 'g'", path("a")],
    ["BEGIN; SET search_path = a; ROLLBACK", {}],
    ["SET search_path = a; BEGIN; SET search_path = b; ROLLBACK AND CHAIN", path("a")],
    ["BEGIN; SAVEPOINT s; SET search_path = a; ROLLBACK TO s", {}],
    ["BEGIN; SAVEPOINT s; SET search_path = a; RELEASE s", path("a")],
    ["SET search_path = a; RESET search_path", {}],
    ["SET search_path = a; SET search_path TO DEFAULT", {}],
    ["SET search_path = a; SET row_security = off; RESET ALL", {}],
    ["SET search_path = a; SET search_path FROM CURRENT", path("a")],
    ["SET DateStyle = German; SET DateStyle = SQL", { DateStyle: "SQL, DMY" }],
    ["SELECT set_config('search_path', 'a, b', false)", path("a", "b")],
    ["SELECT set_config('search_path', 'a', true)", {}],
    ["BEGIN; SELECT set_config('search_path', 'a', true)", path("a")],
    ["BEGIN; SELECT set_config('search_path', 'a', NULL); ROLLBACK", {}],
    ["SET search_path = a; SELECT set_config('search_path', NULL, false)", {}],
    [
      "SELECT set_config(setting_name => 'search_path', new_value => 'a', is_local => false)",
      path("a"),
    ],
    ["SELECT set_config('DateStyle', current_setting('a.b'), false)", { DateStyle: null }],
  ] as const) {
    assert.deepEqual(values(sql), expected, sql);
  }
  assert.deepEqual(values("SET search_path = a", "SHOW ALL"), {});
});

test("set_config with constant arguments is SET or SET LOCAL", () => {
  for (const sql of [
    "SELECT set_config('work_mem', '64MB', false)",
    "SELECT pg_catalog.set_config('search_path', 'public', false) AS p",
    "SELECT set_config('search_path', '', false)",
    "SELECT set_config('row_security', NULL, true)::text COLLATE \"C\"",
    "SELECT set_config('application_name', current_setting('a.b'), false)",
    "CREATE TABLE c AS SELECT set_config('search_path', 'public', false) AS p",
    "SELECT set_config('DateStyle', 'German', false)",
  ]) {
    assert.deepEqual(diagnostics(sql), [], sql);
  }
  for (const [sql, code] of [
    ["SELECT set_config('nonsense', 'x', false)", "UndeclaredParameter"],
    ["SELECT set_config('work_mem', 'x', false)", "IncompatibleChange"],
    ["SELECT set_config(NULL, 'x', false)", "IncompatibleChange"],
    ["SELECT set_config('standard_conforming_strings', 'off', false)", "OpaqueStatement"],
  ] as const) {
    assert.equal(diagnostics(sql)[0]?.[0], code, sql);
  }
});

test("a set_config that replay cannot read or that may not run once is refused", () => {
  const table = "CREATE TABLE t (a text);\n";
  for (const sql of [
    "SELECT set_config(current_setting('a.b'), 'x', false)",
    "SELECT set_config('search_path', current_setting('a.b'), false)",
    "SELECT set_config('search_path', 'public', current_setting('a.b')::boolean)",
    "SELECT set_config('row_security', 'on', false) FROM t",
    "SELECT set_config('row_security', 'on', false) WHERE false",
    "SELECT set_config('row_security', 'on', false) LIMIT 0",
    "SELECT CASE WHEN true THEN set_config('row_security', 'on', false) END",
    "SELECT COALESCE(set_config('row_security', 'on', false), '')",
    "SELECT (SELECT set_config('row_security', 'on', false))",
    "SELECT set_config('role', current_setting('a.b'), false)",
    "UPDATE t SET a = set_config('row_security', 'on', false)",
    "DELETE FROM t WHERE set_config('row_security', 'on', false) = ''",
    "MERGE INTO t USING t AS s ON true WHEN MATCHED THEN UPDATE SET a = set_config('row_security', 'on', false)",
    "CREATE TABLE c AS SELECT set_config('row_security', 'on', false) AS p WITH NO DATA",
    "CREATE TABLE c AS SELECT set_config('row_security', 'on', false) AS p FROM t",
  ]) {
    assert.equal(diagnostics(`${table}${sql}`)[0]?.[0], "OpaqueStatement", sql);
  }
  assert.deepEqual(diagnostics(`${table}SELECT set_config('work_mem', a, false) FROM t`), []);
});

test("the default transaction modes follow SET, RESET, set_config and rollbacks", () => {
  const write = "CREATE TABLE u (a int)";
  const refused = (sql: string) => diagnostics(`${sql}; ${write}`).map(([code]) => code as string);
  for (const sql of [
    "SET default_transaction_read_only = on",
    "SELECT set_config('default_transaction_read_only', 'true', false)",
    "SET default_transaction_read_only = on; BEGIN",
    "BEGIN; SET transaction_read_only = on",
    "BEGIN; SET LOCAL transaction_read_only = on",
  ]) {
    assert.deepEqual(refused(sql), ["ReadOnlyTransaction"], sql);
  }
  for (const sql of [
    "SET default_transaction_read_only = on; RESET default_transaction_read_only",
    "SET default_transaction_read_only = on; RESET ALL",
    "SET default_transaction_read_only = on; SET default_transaction_read_only TO DEFAULT",
    "BEGIN; SET default_transaction_read_only = on; ROLLBACK",
    "BEGIN; SET LOCAL default_transaction_read_only = on; COMMIT AND CHAIN",
    "SET transaction_read_only = on",
    "SET default_transaction_isolation = serializable; SET default_transaction_deferrable = on",
  ]) {
    assert.deepEqual(refused(sql), [], sql);
  }
  for (const [sql, message] of [
    [
      "BEGIN READ ONLY; SHOW ALL; SELECT 1; SET transaction_read_only = off",
      "transaction read-write mode must be set before any query",
    ],
    [
      "BEGIN; SELECT set_config('transaction_isolation', 'serializable', true)",
      "SET TRANSACTION ISOLATION LEVEL must be called before any query",
    ],
    [
      "BEGIN; SAVEPOINT s; SET transaction_deferrable = on",
      "SET TRANSACTION [NOT] DEFERRABLE cannot be called within a subtransaction",
    ],
  ] as const) {
    assert.deepEqual(diagnostics(sql), [["InTransactionBlock", message]], sql);
  }
});

test("transaction_timeout is an ordinary setting, not a transaction mode", () => {
  for (const setting of [
    "SET LOCAL transaction_timeout = '5s'",
    "SET transaction_timeout = 1",
    "RESET transaction_timeout",
    "SELECT set_config('transaction_timeout', '5s', true)",
    "SELECT set_config('transaction_timeout', current_setting('a.b'), false)",
  ]) {
    assert.deepEqual(
      diagnostics(`CREATE TABLE t (a int); ${setting}; CREATE TABLE u (a int)`),
      [],
      setting,
    );
    assert.deepEqual(diagnostics(`BEGIN; CREATE TABLE t (a int); ${setting}`), [], setting);
    assert.deepEqual(diagnostics(`BEGIN; SAVEPOINT s; ${setting}`), [], setting);
  }
  assert.deepEqual(
    diagnostics("SELECT set_config('transaction_read_only', current_setting('a.b'), true)").map(
      ([code]) => code,
    ),
    ["OpaqueStatement"],
  );
});

test("set_config of role and session_authorization switches the role", () => {
  const owners = (switching: string) => {
    const statements = parse(`CREATE ROLE r; ${switching}; CREATE TABLE t (a int)`);
    const result = Effect.runSync(dialect.toDatabaseSchema(statements, "after"));
    return JSON.stringify(result);
  };
  for (const [call, statement] of [
    ["SELECT set_config('role', 'r', false)", "SET ROLE r"],
    ["SELECT set_config('session_authorization', 'r', false)", "SET SESSION AUTHORIZATION r"],
    ["SELECT set_config('role', 'none', false)", "SET ROLE NONE"],
    ["SET ROLE r; SELECT set_config('role', NULL, false)", "RESET ROLE"],
  ]) {
    assert.equal(owners(call!), owners(statement!), call);
  }
  assert.notEqual(owners("SET ROLE r"), owners("SET ROLE NONE"));
  assert.equal(diagnostics("SELECT set_config('role', 'q', false)")[0]?.[0], "UndeclaredRole");
});

test("a set_config that may not run once stays local only for a constant true is_local", () => {
  for (const [isLocal, local] of [
    ["true", true],
    ["false", false],
    ["v", false],
  ] as const) {
    const [statement] = parse(`SELECT set_config('app.x', v, ${isLocal}) FROM t`);
    assert.deepEqual(settingEffects(statement!).changes, [{ local, name: "app.x", value: null }]);
  }
});
