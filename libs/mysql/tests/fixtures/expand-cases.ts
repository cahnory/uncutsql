// Drafts with removals and type changes answered `migrate`, shared by the static and native
// expand, fill and contract tests (ADR 0047, ADR 0065 Decision 8). Fills use only the statements
// that replay models: single-table `UPDATE` and `INSERT … VALUES`.
import type { Resolutions } from "../native/migrations.ts";

export type TableRows = {
  readonly [table: string]: readonly (readonly (number | string | null)[])[];
};

export interface ExpandCase {
  readonly after: string;
  readonly before: string;
  /** The data statements of the down's fill slot; absent when core refuses to reverse the up. */
  readonly downFill?: string;
  /** The data statements the author writes in the up's fill slot. */
  readonly fill: string;
  readonly name: string;
  readonly resolutions: Resolutions;
  /** The rows of each table once the filled drafts ran, ordered by the first column. */
  readonly rows: { readonly down?: TableRows; readonly up: TableRows };
  /** Rows of the before schema. */
  readonly seed: string;
}

const migrate = { action: "migrate" } as const;

export const split: ExpandCase = {
  after:
    "CREATE TABLE users (id INT PRIMARY KEY, first_name VARCHAR(20) NOT NULL, last_name VARCHAR(20))",
  before: "CREATE TABLE users (id INT PRIMARY KEY, full_name VARCHAR(40))",
  downFill: "UPDATE users SET full_name = CONCAT(first_name, ' ', last_name);",
  fill: "UPDATE users SET first_name = SUBSTRING_INDEX(full_name, ' ', 1), last_name = SUBSTRING_INDEX(full_name, ' ', -1);",
  name: "a split into a NOT NULL column",
  resolutions: { "users.full_name": migrate },
  rows: {
    down: {
      users: [
        [1, "Ada Lovelace"],
        [2, "Alan Turing"],
      ],
    },
    up: {
      users: [
        [1, "Ada", "Lovelace"],
        [2, "Alan", "Turing"],
      ],
    },
  },
  seed: "INSERT INTO users VALUES (1, 'Ada Lovelace'), (2, 'Alan Turing')",
};

export const middleRetype: ExpandCase = {
  after:
    "CREATE TABLE orders (id INT AUTO_INCREMENT PRIMARY KEY, total INT NOT NULL, note VARCHAR(5))",
  before:
    "CREATE TABLE orders (id INT AUTO_INCREMENT PRIMARY KEY, total DECIMAL(10, 2) NOT NULL, note VARCHAR(5))",
  downFill: "UPDATE orders SET total = __uncutsql_old_total;",
  fill: "UPDATE orders SET total = FLOOR(__uncutsql_old_total);",
  name: "a retype in the middle of a table",
  resolutions: { "orders.total": migrate },
  rows: {
    down: {
      orders: [
        [1, "10.00", "a"],
        [2, "20.00", null],
      ],
    },
    up: {
      orders: [
        [1, 10, "a"],
        [2, 20, null],
      ],
    },
  },
  seed: "INSERT INTO orders VALUES (1, 10, 'a'), (2, 20, NULL)",
};

const referenced = (type: string, check: string) => `
  CREATE TABLE parents (id INT, code ${type} NOT NULL, PRIMARY KEY (code),
    CONSTRAINT code_given CHECK (code ${check}), KEY parents_code (code, id));
  CREATE TABLE children (code ${type}, CONSTRAINT child_code FOREIGN KEY (code)
    REFERENCES parents (code));
  CREATE VIEW codes AS SELECT code FROM parents`;

export const retypedKey: ExpandCase = {
  after: referenced("INT", "> 0"),
  before: referenced("VARCHAR(10)", "<> ''"),
  downFill: `UPDATE parents SET code = __uncutsql_old_code;
UPDATE children SET code = __uncutsql_old_code;`,
  fill: `UPDATE parents SET code = CAST(__uncutsql_old_code AS SIGNED);
UPDATE children SET code = CAST(__uncutsql_old_code AS SIGNED);`,
  name: "a retyped key with its foreign key, index, check and view",
  resolutions: { "children.code": migrate, "parents.code": migrate },
  rows: {
    down: { children: [["7"]], parents: [[1, "7"]] },
    up: { children: [[7]], parents: [[1, 7]] },
  },
  seed: "INSERT INTO parents VALUES (1, '7'); INSERT INTO children VALUES ('7')",
};

export const retypeBesideRemoval: ExpandCase = {
  after: "CREATE TABLE items (label VARCHAR(20), price INT)",
  before: "CREATE TABLE items (name VARCHAR(20), price BIGINT)",
  downFill: "UPDATE items SET name = label, price = __uncutsql_old_price;",
  fill: "UPDATE items SET price = __uncutsql_old_price, label = name;",
  name: "a retype beside a removal",
  resolutions: { "items.name": migrate, "items.price": migrate },
  rows: { down: { items: [["a", 1]] }, up: { items: [["a", 1]] } },
  seed: "INSERT INTO items VALUES ('a', 1)",
};

export const keyless: ExpandCase = {
  after: "CREATE TABLE notes (title VARCHAR(10) NOT NULL)",
  before: "CREATE TABLE notes (body VARCHAR(20))",
  downFill: "UPDATE notes SET body = title;",
  fill: "UPDATE notes SET title = LEFT(body, 3);",
  name: "a table without a primary key",
  resolutions: { "notes.body": migrate },
  rows: { down: { notes: [["fir"], ["sec"]] }, up: { notes: [["fir"], ["sec"]] } },
  seed: "INSERT INTO notes VALUES ('first'), ('second')",
};

const generatedFrom = (column: string, columns: string) =>
  `CREATE TABLE t (${columns}, g INT GENERATED ALWAYS AS (${column} + 1) STORED,
    v INT GENERATED ALWAYS AS (${column} * 2) VIRTUAL)`;

export const generatedRead: ExpandCase = {
  after: generatedFrom("b", "b INT"),
  before: generatedFrom("a", "a INT, b INT"),
  downFill: "UPDATE t SET a = b;",
  fill: "UPDATE t SET b = a;",
  name: "a generated column that read the removed column",
  resolutions: { "t.a": migrate },
  rows: { down: { t: [[1, 1, 2, 2]] }, up: { t: [[1, 2, 2]] } },
  seed: "INSERT INTO t (a, b) VALUES (1, NULL)",
};

export const renamedTable: ExpandCase = {
  after: "CREATE TABLE members (id INT PRIMARY KEY, note VARCHAR(20), CHECK (id > 0))",
  before: "CREATE TABLE accounts (id INT PRIMARY KEY, memo VARCHAR(20), CHECK (id > 0))",
  downFill: "UPDATE accounts SET memo = note;",
  fill: "UPDATE members SET note = memo;",
  name: "a renamed table with a removed column",
  resolutions: {
    accounts: { action: "rename", target: "members" },
    "accounts.memo": migrate,
  },
  rows: { down: { accounts: [[1, "hello"]] }, up: { members: [[1, "hello"]] } },
  seed: "INSERT INTO accounts VALUES (1, 'hello')",
};

export const restrictions: ExpandCase = {
  after: `
    CREATE TABLE orders (
      id INT PRIMARY KEY,
      total INT,
      code VARCHAR(10) NOT NULL UNIQUE CHECK (code <> ''),
      flags INT NOT NULL DEFAULT 0,
      doubled INT GENERATED ALWAYS AS (total * 2) STORED NOT NULL,
      KEY orders_total (total)
    );
    CREATE TABLE codes (
      id INT PRIMARY KEY,
      code VARCHAR(10) NOT NULL,
      note VARCHAR(5) NOT NULL DEFAULT 'x',
      FOREIGN KEY (code) REFERENCES orders (code)
    );
    CREATE VIEW order_codes AS SELECT code FROM codes`,
  before: "CREATE TABLE orders (id INT PRIMARY KEY, total INT, legacy VARCHAR(10))",
  downFill: "UPDATE orders SET legacy = code;",
  fill: `UPDATE orders SET code = legacy;
INSERT INTO codes (id, code) VALUES (1, 'A'), (2, 'B');`,
  name: "new constraints, indexes, tables and views",
  resolutions: { "orders.legacy": migrate },
  rows: {
    down: {
      orders: [
        [1, 10, "A"],
        [2, 20, "B"],
      ],
    },
    up: {
      codes: [
        [1, "A", "x"],
        [2, "B", "x"],
      ],
      orders: [
        [1, 10, "A", 0, 20],
        [2, 20, "B", 0, 40],
      ],
    },
  },
  seed: "INSERT INTO orders VALUES (1, 10, 'A'), (2, 20, 'B')",
};

const guarded = (first: string, second: string) =>
  `CREATE TABLE t (id INT PRIMARY KEY, a ${first}, ${second})`;

export const guardedRetype: ExpandCase = {
  after: guarded("INT", "b INT"),
  before: guarded("VARCHAR(10)", "b BIGINT"),
  fill: "UPDATE t SET a = CAST(__uncutsql_old_a AS SIGNED);",
  name: "a guarded retype beside a migrated one",
  resolutions: { "t.a": migrate, "t.b:failure": { action: "accept_failure" } },
  rows: { up: { t: [[1, 5, 6]] } },
  seed: "INSERT INTO t VALUES (1, '5', 6)",
};

export const guardedRename: ExpandCase = {
  after: guarded("INT", "c INT"),
  before: guarded("VARCHAR(10)", "b BIGINT"),
  fill: "UPDATE t SET a = CAST(__uncutsql_old_a AS SIGNED);",
  name: "a guarded retype of a column that expand renames",
  resolutions: {
    "t.a": migrate,
    "t.b": { action: "rename", target: "c" },
    "t.b:failure": { action: "accept_failure" },
  },
  rows: { up: { t: [[1, 5, 6]] } },
  seed: "INSERT INTO t VALUES (1, '5', 6)",
};

export const fallbackRename: ExpandCase = {
  after: guarded("INT", "c INT"),
  before: guarded("VARCHAR(10)", "b BIGINT"),
  fill: "UPDATE t SET a = CAST(__uncutsql_old_a AS SIGNED);",
  name: "a fallback of a column that expand renames",
  resolutions: {
    "t.a": migrate,
    "t.b": { action: "rename", target: "c" },
    "t.b:failure": { fallback: { literal: 0 } },
  },
  rows: {
    up: {
      t: [
        [1, 5, 6],
        [2, 8, 0],
      ],
    },
  },
  seed: "INSERT INTO t VALUES (1, '5', 6), (2, '8', 3000000000)",
};

const readers = (type: string, name: string, expression: string, check: string, extra: string) => `
  CREATE TABLE t (id INT PRIMARY KEY, ${name} ${type}, ${extra},
    d VARCHAR(40) DEFAULT (CONCAT(${name}, 'x')),
    g VARCHAR(40) GENERATED ALWAYS AS (CONCAT(${name}, 'g')) STORED,
    CONSTRAINT given CHECK (${name} ${check}),
    KEY f ((${expression})))`;

export const renamedReaders: ExpandCase = {
  after: readers("VARCHAR(10)", "z", "LOWER(z)", "<> ''", "note VARCHAR(10)"),
  before: readers("VARCHAR(10)", "a", "LOWER(a)", "<> ''", "gone VARCHAR(10)"),
  downFill: "UPDATE t SET gone = note;",
  fill: "UPDATE t SET note = gone;",
  name: "a kept column renamed under a check, a default, a generation and a functional index",
  resolutions: { "t.a": { action: "rename", target: "z" }, "t.gone": migrate },
  rows: { down: { t: [[1, "A", "kept", "Ax", "Ag"]] }, up: { t: [[1, "A", "kept", "Ax", "Ag"]] } },
  seed: "INSERT INTO t (id, a, gone) VALUES (1, 'A', 'kept')",
};

export const retypedReaders: ExpandCase = {
  after: readers("INT", "a", "a + 1", "> 0", "note INT"),
  before: readers("VARCHAR(10)", "a", "LOWER(a)", "<> ''", "note INT"),
  downFill: "UPDATE t SET a = __uncutsql_old_a;",
  fill: "UPDATE t SET a = CAST(__uncutsql_old_a AS SIGNED);",
  name: "a retyped column under a check, a default, a generation and a functional index",
  resolutions: { "t.a": migrate },
  rows: { down: { t: [[1, "4", null, "4x", "4g"]] }, up: { t: [[1, 4, null, "4x", "4g"]] } },
  seed: "INSERT INTO t (id, a) VALUES (1, '4')",
};

export const expandCases: readonly ExpandCase[] = [
  split,
  middleRetype,
  retypedKey,
  retypeBesideRemoval,
  keyless,
  generatedRead,
  renamedTable,
  restrictions,
  guardedRetype,
  guardedRename,
  fallbackRename,
  renamedReaders,
  retypedReaders,
];
