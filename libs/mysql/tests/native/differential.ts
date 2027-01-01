// The differential check of the data flows (ADR 0048 Decision 9): each script runs on the pinned
// server under the driver's session settings, and the rows it leaves are compared with what the
// composed flow of the same script says of the rows it started from. Where the flow is `Opaque`,
// nothing is compared. Registered by `tests/native.test.ts`, which keeps one server process.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { Effect } from "effect";
import mysql2 from "mysql2/promise";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { document } from "@uncutsql/codec";
import { composeFlows } from "@uncutsql/core";
import type { Condition, NetTable, ValueExpression } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { quoteName } from "./server.ts";
import type { NativeServer } from "./server.ts";

type Stored = string | null;
type Row = Readonly<Record<string, Stored>>;

interface Case {
  readonly name: string;
  /** The rows they start with, inserted on the server only. */
  readonly rows: string;
  readonly script: string;
  /** The tables a referential action writes. */
  readonly sideWrites?: readonly string[];
  /** The tables the script starts from. */
  readonly tables: string;
  /** The columns (`table.column`) and row sets (`table.*`) the flow says nothing of. */
  readonly unclaimed?: readonly string[];
}

const table = "CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, s VARCHAR(20));";
const rows = "INSERT INTO t VALUES (1, 1, 10, 'x'), (2, NULL, 20, 'Y'), (3, 3, NULL, NULL);";
const serial = "CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT, b INT);";
const serialRows = "INSERT INTO t VALUES (5, 1, 2), (8, 3, 4);";
const defaults = `CREATE TABLE t (id INT PRIMARY KEY, a INT DEFAULT 7, b VARCHAR(5) DEFAULT 'dd',
  c INT, e ENUM('one', 'two') NOT NULL, d DATETIME DEFAULT CURRENT_TIMESTAMP);`;
const defaultRows = "INSERT INTO t (id, a) VALUES (1, 1);";
const stamped = `CREATE TABLE t (id INT PRIMARY KEY, a INT,
  u DATETIME NULL ON UPDATE CURRENT_TIMESTAMP, v TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP);`;
const stampedRows =
  "INSERT INTO t VALUES (1, 1, '2000-01-01', '2000-01-01'), (2, 2, '2000-01-02', NULL);";
const family = (action: string) => `CREATE TABLE p (id INT PRIMARY KEY, a INT);
  CREATE TABLE c (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES p (id) ON DELETE ${action});`;
const familyRows = `INSERT INTO p VALUES (1, 1), (2, 2);
  INSERT INTO c VALUES (10, 1), (20, 2);`;

const cases: readonly Case[] = [
  {
    name: "INSERT with a column list",
    rows,
    script: "INSERT INTO t (id, a, s) VALUES (4, 40, 'n');",
    tables: table,
  },
  {
    name: "INSERT with a reordered column list",
    rows,
    script: "INSERT INTO t (s, b, id) VALUES ('m', 5, 9);",
    tables: table,
  },
  {
    name: "INSERT without a column list",
    rows,
    script: "INSERT INTO t VALUES (4, 40, NULL, 'n');",
    tables: table,
  },
  {
    name: "INSERT without a column list, converting",
    rows,
    script: "INSERT INTO t VALUES (4, '40', TRUE, 12);",
    tables: table,
  },
  {
    name: "INSERT of several rows",
    rows,
    script: "INSERT INTO t VALUES (4, 1, 2, 'p'), (5, NULL, 3, 'q');",
    tables: table,
  },
  {
    name: "two INSERTs of several rows",
    rows,
    script: `INSERT INTO t (id, a) VALUES (4, 1), (5, 1);
      INSERT INTO t (id, s) VALUES (6, 'r'), (7, 's'), (8, NULL);`,
    tables: table,
  },
  {
    name: "INSERT omitting defaults",
    rows: defaultRows,
    script: "INSERT INTO t (id) VALUES (2);",
    tables: defaults,
  },
  {
    name: "INSERT omitting some defaults",
    rows: defaultRows,
    script: "INSERT INTO t (id, a, e) VALUES (2, NULL, 'two'), (3, 0, 'two');",
    tables: defaults,
  },
  {
    name: "INSERT omitting an expression default",
    rows: "INSERT INTO t (id, a) VALUES (1, 1);",
    script: "INSERT INTO t (id, a) VALUES (2, 5);",
    tables: "CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT DEFAULT (a + 1));",
    unclaimed: ["t.b"],
  },
  {
    name: "INSERT omitting AUTO_INCREMENT",
    rows: serialRows,
    script: "INSERT INTO t (a) VALUES (9), (10);",
    tables: serial,
  },
  {
    name: "INSERT of NULL, 0 and a number in AUTO_INCREMENT",
    rows: serialRows,
    script: `INSERT INTO t VALUES (NULL, 1, 1);
      INSERT INTO t VALUES (0, 2, 2);
      INSERT INTO t VALUES (100, 3, 3);`,
    tables: serial,
  },
  { name: "UPDATE total", rows, script: "UPDATE t SET a = 5, s = 'all';", tables: table },
  {
    name: "UPDATE total with functions",
    rows,
    script: "UPDATE t SET s = concat(s, '!'), b = coalesce(a, b);",
    tables: table,
  },
  { name: "UPDATE filtered", rows, script: "UPDATE t SET b = 0 WHERE a > 1;", tables: table },
  {
    name: "UPDATE filtered on NULL",
    rows,
    script: "UPDATE t SET a = id, s = upper(s) WHERE a IS NULL OR NOT (b >= 20);",
    tables: table,
  },
  {
    name: "UPDATE filtered by an unmodeled condition",
    rows,
    script: "UPDATE t SET b = 1 WHERE id IN (1, 3);",
    tables: table,
  },
  {
    name: "UPDATE of an unmodeled value",
    rows,
    script: "UPDATE t SET b = b + 1;",
    tables: table,
    unclaimed: ["t.b"],
  },
  { name: "UPDATE with an alias", rows, script: "UPDATE t AS r SET r.a = r.b;", tables: table },
  {
    name: "UPDATE with an alias, filtered",
    rows,
    script: "UPDATE t AS r SET r.s = 'z' WHERE r.id = 2;",
    tables: table,
  },
  { name: "UPDATE reads left to right", rows, script: "UPDATE t SET a = b, b = a;", tables: table },
  {
    name: "UPDATE reads its own assignments, filtered",
    rows,
    script:
      "UPDATE t SET s = concat(s, 'x'), s = concat(s, 'y'), a = b, b = a WHERE b IS NOT NULL;",
    tables: table,
  },
  {
    name: "UPDATE sets ON UPDATE CURRENT_TIMESTAMP",
    rows: stampedRows,
    script: "UPDATE t SET a = 100;",
    tables: stamped,
  },
  {
    name: "UPDATE assigns an ON UPDATE CURRENT_TIMESTAMP column",
    rows: stampedRows,
    script: "UPDATE t SET a = 100, u = u, v = u;",
    tables: stamped,
  },
  { name: "DELETE total", rows, script: "DELETE FROM t;", tables: table },
  {
    name: "DELETE total, then INSERT",
    rows,
    script: "DELETE FROM t; INSERT INTO t (id) VALUES (1);",
    tables: table,
  },
  { name: "DELETE filtered", rows, script: "DELETE FROM t WHERE a > 1;", tables: table },
  {
    name: "DELETE filtered twice",
    rows,
    script: "DELETE FROM t WHERE b = 20; DELETE FROM t WHERE a IS NULL;",
    tables: table,
  },
  {
    name: "DELETE by an unmodeled condition",
    rows,
    script: "DELETE FROM t WHERE id IN (1);",
    tables: table,
    unclaimed: ["t.*"],
  },
  { name: "TRUNCATE", rows, script: "TRUNCATE t;", tables: table },
  {
    name: "TRUNCATE TABLE, then INSERT",
    rows: serialRows,
    script: "TRUNCATE TABLE t; INSERT INTO t (a) VALUES (1);",
    tables: serial,
  },
  {
    name: "UPDATE after a column rename",
    rows,
    script: "ALTER TABLE t RENAME COLUMN a TO z; UPDATE t SET z = b WHERE z IS NOT NULL;",
    tables: table,
  },
  {
    name: "INSERT after a column rename",
    rows,
    script: `ALTER TABLE t RENAME COLUMN a TO b, RENAME COLUMN b TO a;
      INSERT INTO t (id, a, b) VALUES (4, 1, 2);`,
    tables: table,
  },
  {
    name: "UPDATE after a table rename",
    rows,
    script: "RENAME TABLE t TO u; UPDATE u SET a = 2 WHERE id = 1;",
    tables: table,
  },
  {
    name: "DELETE after a table rename",
    rows,
    script: "RENAME TABLE t TO v, v TO u; DELETE FROM u WHERE b = 10;",
    tables: table,
  },
  {
    name: "UPDATE after an added column with a default",
    rows,
    script: "ALTER TABLE t ADD COLUMN n INT DEFAULT 4; UPDATE t SET a = n WHERE b = 10;",
    tables: table,
  },
  {
    name: "INSERT after an added column with a default",
    rows,
    script: `ALTER TABLE t ADD COLUMN n VARCHAR(5) NOT NULL DEFAULT 'new';
      INSERT INTO t (id) VALUES (4);`,
    tables: table,
  },
  {
    name: "UPDATE after an added NOT NULL number column",
    rows,
    script: "ALTER TABLE t ADD COLUMN n INT NOT NULL; UPDATE t SET b = n;",
    tables: table,
  },
  {
    name: "UPDATE after an added NOT NULL ENUM column",
    rows,
    script: "ALTER TABLE t ADD COLUMN n ENUM('one', 'two') NOT NULL; UPDATE t SET s = n;",
    tables: table,
  },
  {
    name: "UPDATE after an added NOT NULL text column",
    rows,
    script: "ALTER TABLE t ADD COLUMN n VARCHAR(5) NOT NULL; UPDATE t SET s = n;",
    tables: table,
  },
  {
    name: "UPDATE after a dropped column",
    rows,
    script: "ALTER TABLE t DROP COLUMN a; UPDATE t SET b = id;",
    tables: table,
  },
  {
    name: "INSERT after a dropped column",
    rows,
    script: "ALTER TABLE t DROP COLUMN b; INSERT INTO t VALUES (4, 4, 'd');",
    tables: table,
  },
  {
    name: "DELETE cascades",
    rows: familyRows,
    script: "DELETE FROM p WHERE id = 1;",
    sideWrites: ["c"],
    tables: family("CASCADE"),
    unclaimed: ["c.*", "c.id", "c.p"],
  },
  {
    name: "DELETE cascades to every row",
    rows: familyRows,
    script: "DELETE FROM p;",
    sideWrites: ["c"],
    tables: family("CASCADE"),
    unclaimed: ["c.*", "c.id", "c.p"],
  },
  {
    name: "DELETE sets NULL",
    rows: familyRows,
    script: "DELETE FROM p WHERE id = 2;",
    sideWrites: ["c"],
    tables: family("SET NULL"),
    unclaimed: ["c.*", "c.id", "c.p"],
  },
  {
    name: "DELETE sets NULL in every row",
    rows: familyRows,
    script: "DELETE FROM p;",
    sideWrites: ["c"],
    tables: family("SET NULL"),
    unclaimed: ["c.*", "c.id", "c.p"],
  },
];

/** What the server clock and the starting rows say, for the values the engine chooses. */
interface Engine {
  readonly from: string;
  readonly to: string;
  readonly used: (column: string) => readonly Stored[];
}

/** Whether a column may hold `stored`; `undefined` when the flow claims nothing. */
type Claim = ((stored: Stored) => boolean) | undefined;

const text = (value: unknown): Stored =>
  value === null ? null : typeof value === "boolean" ? String(Number(value)) : String(value);

/** The value of an expression over one starting row, for the forms whose value the flow states. */
const valueOf = (value: ValueExpression, row: Row): Stored | undefined => {
  switch (value._tag) {
    case "Column":
      assert.equal(value.version, undefined, "a composed value reads the starting row");
      return row[value.column];
    case "Literal":
      return text(value.value);
    case "Null":
      return null;
    case "Convert":
      // No case converts a value into another one.
      return valueOf(value.value, row);
    case "Call": {
      const args = value.args.map((arg) => valueOf(arg, row));
      if (args.includes(undefined)) {
        return undefined;
      }
      switch (value.function) {
        case "coalesce":
          return args.find((arg) => arg !== null) ?? null;
        case "concat":
          return args.includes(null) ? null : args.join("");
        case "upper":
          return args[0]?.toUpperCase() ?? null;
        default:
          return assert.fail(`not evaluated: ${value.function}`);
      }
    }
    default:
      return undefined;
  }
};

/** SQL's three values, and `undefined` for a condition that is not modeled. */
const holds = (condition: Condition, row: Row): boolean | null | undefined => {
  switch (condition._tag) {
    case "IsNull": {
      const value = valueOf(condition.value, row);
      return value === undefined ? undefined : (value === null) !== condition.negated;
    }
    case "Compare": {
      const left = valueOf(condition.left, row);
      const right = valueOf(condition.right, row);
      if (left === undefined || right === undefined) {
        return undefined;
      }
      if (left === null || right === null) {
        return null;
      }
      const order = Number(left) - Number(right);
      assert.ok(!Number.isNaN(order), "conditions compare numbers");
      return {
        "!=": order !== 0,
        "<": order < 0,
        "<=": order <= 0,
        "=": order === 0,
        ">": order > 0,
        ">=": order >= 0,
      }[condition.op];
    }
    case "Not": {
      const found = holds(condition.condition, row);
      return typeof found === "boolean" ? !found : found;
    }
    case "And":
    case "Or": {
      const found = condition.conditions.map((item) => holds(item, row));
      const decisive = condition._tag === "Or";
      if (found.includes(decisive)) {
        return decisive;
      }
      return found.includes(undefined) ? undefined : found.includes(null) ? null : !decisive;
    }
    case "OpaqueCondition":
      return undefined;
  }
};

const claim = (value: ValueExpression, row: Row, engine: Engine, column: string): Claim => {
  if (value._tag === "Call" && value.function === "identity") {
    return (stored) => stored !== null && !engine.used(column).includes(stored);
  }
  if (value._tag === "Call" && value.function === "now") {
    return (stored) => stored !== null && stored >= engine.from && stored <= engine.to;
  }
  if (value._tag === "Case") {
    const taken: ValueExpression[] = [];
    let decided = false;
    for (const branch of value.branches) {
      const found = holds(branch.when, row);
      if (found === true || found === undefined) {
        taken.push(branch.then);
      }
      if (found === true) {
        decided = true;
        break;
      }
    }
    if (!decided) {
      taken.push(value.else);
    }
    const claims = taken.map((item) => claim(item, row, engine, column));
    return claims.every((item) => item !== undefined)
      ? (stored) => claims.some((item) => item(stored))
      : undefined;
  }
  const expected = valueOf(value, row);
  return expected === undefined ? undefined : (stored) => stored === expected;
};

type Claims = Readonly<Record<string, Claim>>;

const admits = (claims: Claims, row: Row) =>
  Object.entries(claims).every(([column, found]) => found === undefined || found(row[column]!));

/** Whether each carried row can take its own stored row, the others all being added rows. */
const assignRows = (
  carried: readonly Claims[],
  added: readonly Claims[],
  stored: readonly Row[],
): boolean => {
  const [first, ...rest] = carried;
  if (!first) {
    return (
      stored.every((row) => added.some((claims) => admits(claims, row))) &&
      added.every((claims) => stored.some((row) => admits(claims, row)))
    );
  }
  return stored.some(
    (row, index) => admits(first, row) && assignRows(rest, added, stored.toSpliced(index, 1)),
  );
};

/** Compares the stored rows of one table with its net flow; returns what the flow leaves open. */
const compare = (
  net: NetTable,
  origin: readonly Row[],
  stored: readonly Row[],
  engine: Engine,
): readonly string[] => {
  const name = net.table.name;
  const open = new Set<string>();
  const claims = (values: readonly (readonly [string, ValueExpression])[], row: Row): Claims =>
    Object.fromEntries(
      values.map(([column, value]) => {
        const found = claim(value, row, engine, column);
        if (!found) {
          open.add(`${name}.${column}`);
        }
        return [column, found];
      }),
    );
  const contents = net.columns.map(({ column, content }) => [column, content] as const);
  const carried: Claims[] = [];
  let known = net.rows._tag === "Total" || net.rows._tag === "Filtered";
  for (const row of origin) {
    let kept: boolean | null | undefined = true;
    if (net.rows._tag === "Filtered") {
      // The flow states the rows a `DELETE` keeps as `Not` its condition: those it does not hold of.
      const { condition } = net.rows;
      const parts = condition._tag === "And" ? condition.conditions : [condition];
      const found = parts.map((part) => {
        assert.equal(part._tag, "Not");
        const deleted = holds((part as Condition & { _tag: "Not" }).condition, row);
        return deleted === undefined ? undefined : deleted !== true;
      });
      kept = found.includes(false) ? false : found.includes(undefined) ? undefined : true;
    }
    known &&= kept !== undefined;
    const found = claims(contents, row);
    if (kept) {
      carried.push(found);
    }
  }
  const added = net.added.map(({ assignments, rows: inserted }) => {
    assert.equal(inserted.shape._tag, "Total", name);
    return claims(
      assignments.map(({ column, value }) => [column, value] as const),
      {},
    );
  });
  if (!known) {
    contents.forEach(([column, content]) => {
      if (content._tag === "Opaque") {
        open.add(`${name}.${column}`);
      }
    });
    return [`${name}.*`, ...open];
  }
  assert.ok(
    assignRows(carried, added, stored),
    `${name} holds ${JSON.stringify(stored)}; the flow says ${JSON.stringify(net)}`,
  );
  return [...open];
};

const tableNames = async (client: Connection) => {
  const [found] = await client.query<RowDataPacket[]>("SHOW TABLES");
  return found.map((row) => String(Object.values(row)[0])).toSorted();
};

/** Every row of `name`, its values as text, with its columns. */
const read = async (client: Connection, name: string) => {
  const [described] = await client.query<RowDataPacket[]>(`SHOW COLUMNS FROM ${quoteName(name)}`);
  const columns = described.map((column) => String(column["Field"]));
  const [found] = await client.query<RowDataPacket[]>(
    `SELECT ${columns.map((column) => `CAST(${quoteName(column)} AS CHAR) AS ${quoteName(column)}`).join(", ")} FROM ${quoteName(name)}`,
  );
  return { columns, rows: found.map((row) => ({ ...row }) as Row) };
};

const clock = async (client: Connection) => {
  const [found] = await client.query<RowDataPacket[]>("SELECT CAST(NOW() AS CHAR) AS now");
  return String(found[0]!["now"]);
};

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (source: string) => run(document(schema, trivia).decode(source));

export const registerDataFlowDifferential = (server: NativeServer, driverSqlMode: string): void => {
  const prefix = `uncutsql_flow_${randomBytes(6).toString("hex")}_`;
  let databases = 0;
  const withClient = async <A>(body: (client: Connection) => Promise<A>): Promise<A> => {
    const client = await mysql2.createConnection({
      ...(await server.cluster()).connection(),
      flags: ["-IGNORE_SPACE"],
      multipleStatements: true,
    });
    try {
      return await body(client);
    } finally {
      await client.end();
    }
  };

  /** Runs `body` connected to a database of the run, then drops every database of the run. */
  const withRunDatabase = (body: (client: Connection) => Promise<void>) =>
    withClient(async (client) => {
      databases += 1;
      const database = quoteName(`${prefix}${databases}`);
      await client.query(`CREATE DATABASE ${database}`);
      try {
        await client.query(`USE ${database}`);
        await body(client);
      } finally {
        const [found] = await client.query<RowDataPacket[]>("SHOW DATABASES");
        for (const row of found) {
          const name = String(Object.values(row)[0]);
          if (name.startsWith(prefix)) {
            await client.query(`DROP DATABASE ${quoteName(name)}`);
          }
        }
      }
    });

  for (const item of cases) {
    test(`data flow differential: ${item.name}`, { skip: server.skip }, async () => {
      const statements = parse(item.tables).length;
      const model = run(toDatabaseSchema(parse(item.tables)));
      const flows = run(dialect.toDataFlow!(parse(`${item.tables}\n${item.script}`))).slice(
        statements,
      );
      const net = composeFlows({ flows, schema: model });
      const sideWrites = flows.flatMap((flow) => {
        if (flow._tag !== "DataFlow") {
          return [];
        }
        assert.ok(flow.sideWrites !== "every table", item.name);
        return flow.sideWrites.map((side) => side.name);
      });
      assert.deepEqual(sideWrites, item.sideWrites ?? []);

      await withRunDatabase(async (client) => {
        await client.query(`SET SESSION sql_mode = '${driverSqlMode}'`);
        await client.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci");
        await client.query("SET SESSION foreign_key_checks = 1");
        await client.query(item.tables);
        await client.query(item.rows);
        const before = new Map<string, readonly Row[]>();
        for (const name of await tableNames(client)) {
          before.set(name, (await read(client, name)).rows);
        }
        const from = await clock(client);
        await client.query(item.script);
        const to = await clock(client);

        assert.deepEqual(net.map((found) => found.table.name).toSorted(), await tableNames(client));
        const open: string[] = [];
        for (const found of net) {
          const { columns, rows: stored } = await read(client, found.table.name);
          assert.deepEqual(
            found.columns.map(({ column }) => column).toSorted(),
            columns.toSorted(),
          );
          const origin = found.origin && before.get(found.origin.name)!;
          const engine: Engine = {
            from,
            to,
            used: (column) => (origin ?? []).map((row) => row[column]!),
          };
          open.push(...compare(found, origin ?? [], stored, engine));
        }
        assert.deepEqual(open.toSorted(), [...(item.unclaimed ?? [])].toSorted());
      });
    });
  }
};
