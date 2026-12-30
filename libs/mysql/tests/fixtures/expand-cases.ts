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
  /**
   * The tables of the `AUTO_INCREMENT` counter warnings of each draft; none when absent.
   */
  readonly counters?: { readonly down?: readonly string[]; readonly up?: readonly string[] };
  /** The data statements of the down's fill slot; absent when core refuses to reverse the up. */
  readonly downFill?: string;
  /** The data statements the author writes in the up's fill slot. */
  readonly fill: string;
  readonly name: string;
  /**
   * The statements that fill from a removed table natively. The grammar cannot write them, so
   * replay does not see them and `finalize` refuses the draft.
   */
  readonly nativeDownFill?: string;
  readonly nativeFill?: string;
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

const people = [
  [1, "Ada"],
  [2, "Alan"],
];

export const reusedByView: ExpandCase = {
  after: `CREATE TABLE persons (id INT PRIMARY KEY, name VARCHAR(20));
    CREATE VIEW people AS SELECT id, name FROM persons`,
  before: `CREATE TABLE people (id INT PRIMARY KEY, name VARCHAR(20), CHECK (id > 0));
    CREATE TABLE persons (id INT PRIMARY KEY, nick VARCHAR(20))`,
  downFill: "",
  fill: "",
  name: "a removed table whose name a view reuses",
  nativeDownFill: "INSERT INTO people SELECT id, name FROM persons;",
  nativeFill: "INSERT INTO persons (id, name) SELECT id, name FROM __uncutsql_old_people;",
  resolutions: { people: migrate, "persons.nick": migrate },
  rows: {
    down: {
      people,
      persons: [
        [1, null],
        [2, null],
      ],
    },
    up: { people, persons: people },
  },
  seed: "INSERT INTO people VALUES (1, 'Ada'), (2, 'Alan')",
};

const freeViews = `CREATE TABLE fixed (x INT);
  CREATE VIEW fixed_x AS SELECT x FROM fixed`;

export const removedFree: ExpandCase = {
  after: `CREATE TABLE t (id INT PRIMARY KEY, msg VARCHAR(20) NOT NULL);
    CREATE VIEW messages AS SELECT msg FROM t; ${freeViews};
    CREATE TABLE u (b INT); CREATE VIEW v AS SELECT b AS x FROM u`,
  before: `CREATE TABLE logs (id INT AUTO_INCREMENT PRIMARY KEY, msg VARCHAR(20));
    CREATE TABLE t (id INT PRIMARY KEY); CREATE TABLE fixed (x INT);
    CREATE TABLE u (a INT); CREATE VIEW v AS SELECT a AS x FROM u`,
  counters: { down: ["logs"] },
  downFill: "",
  fill: "",
  name: "a removed table whose name stays free, with a view in expand and one in contract",
  nativeDownFill: "INSERT INTO logs SELECT id, msg FROM t;",
  nativeFill: "UPDATE t JOIN logs USING (id) SET t.msg = logs.msg;",
  resolutions: { logs: migrate, "u.a": { action: "rename", target: "b" } },
  rows: {
    down: { logs: [[1, "hello"]] },
    up: { fixed_x: [], messages: [["hello"]], t: [[1, "hello"]], v: [] },
  },
  seed: "INSERT INTO logs VALUES (1, 'hello'); INSERT INTO t VALUES (1)",
};

export const cycle: ExpandCase = {
  after: "CREATE TABLE kept (a INT, b INT)",
  before: `CREATE TABLE a (id INT AUTO_INCREMENT PRIMARY KEY, other INT, KEY a_other (other));
    CREATE TABLE b (id INT PRIMARY KEY, other INT,
      CONSTRAINT b_a FOREIGN KEY (other) REFERENCES a (id));
    ALTER TABLE a ADD CONSTRAINT a_b FOREIGN KEY (other) REFERENCES b (id);
    CREATE TABLE kept (a INT)`,
  counters: { down: ["a"] },
  downFill: "",
  fill: "",
  name: "removed tables that reference each other",
  nativeDownFill: "INSERT INTO a VALUES (1, 2); INSERT INTO b VALUES (2, 1);",
  nativeFill: "UPDATE kept SET b = (SELECT COUNT(*) FROM a JOIN b ON a.other = b.id);",
  resolutions: { a: migrate, b: migrate },
  rows: { down: { a: [[1, 2]], b: [[2, 1]] }, up: { kept: [[5, 0]] } },
  seed: "INSERT INTO kept VALUES (5)",
};

const numbered = (type: string) => `CREATE TABLE users (id ${type} PRIMARY KEY, name VARCHAR(10))`;
const users = (first: number | string, second: number | string) => ({
  users: [
    [first, "a"],
    [second, "b"],
  ],
});

export const autoIncrementKey: ExpandCase = {
  after: numbered("INT AUTO_INCREMENT"),
  before: numbered("VARCHAR(10)"),
  counters: { up: ["users"] },
  downFill: "UPDATE users SET id = __uncutsql_old_id;",
  fill: "UPDATE users SET id = CAST(__uncutsql_old_id AS SIGNED);",
  name: "a VARCHAR key retyped to an AUTO_INCREMENT integer",
  resolutions: { "users.id": migrate },
  rows: { down: users("3", "7"), up: users(3, 7) },
  seed: "INSERT INTO users VALUES ('3', 'a'), ('7', 'b')",
};

export const autoIncrementAdded: ExpandCase = {
  after: `CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, a INT);
    CREATE TABLE extra (id INT AUTO_INCREMENT PRIMARY KEY)`,
  before: "CREATE TABLE t (a VARCHAR(5))",
  downFill: "UPDATE t SET a = __uncutsql_old_a;",
  fill: "UPDATE t SET a = CAST(__uncutsql_old_a AS SIGNED);",
  name: "a new AUTO_INCREMENT column beside a migrated one",
  resolutions: { "t.a": migrate },
  rows: { down: { t: [["4"]] }, up: { extra: [], t: [[1, 4]] } },
  seed: "INSERT INTO t VALUES ('4')",
};

export const autoIncrementRemoved: ExpandCase = {
  after: "CREATE TABLE t (id INT PRIMARY KEY, label INT)",
  before: "CREATE TABLE t (id INT PRIMARY KEY, seq INT AUTO_INCREMENT, KEY seq (seq))",
  counters: { down: ["t"] },
  downFill: "UPDATE t SET seq = label;",
  fill: "UPDATE t SET label = seq;",
  name: "a removed AUTO_INCREMENT column",
  resolutions: { "t.seq": migrate },
  rows: {
    down: { t: [[1, 8]] },
    up: { t: [[1, 8]] },
  },
  seed: "INSERT INTO t VALUES (1, 8)",
};

const listed = (first: number | string, second: number | string) => ({
  users: [
    [first, "b"],
    [second, "a"],
  ],
});

export const autoIncrementKeyless: ExpandCase = {
  after: "CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(10))",
  before: "CREATE TABLE users (id VARCHAR(10), name VARCHAR(10))",
  counters: { up: ["users"] },
  downFill: "UPDATE users SET id = __uncutsql_old_id;",
  fill: "UPDATE users SET id = CAST(__uncutsql_old_id AS SIGNED);",
  name: "a keyless VARCHAR column retyped to an AUTO_INCREMENT key",
  resolutions: { "users.id": migrate },
  rows: { down: listed("1", "2"), up: listed(1, 2) },
  seed: "INSERT INTO users VALUES ('2', 'a'), ('1', 'b')",
};

const sequenced = {
  t: [
    [1, 2],
    [2, 1],
  ],
};

export const autoIncrementUniqueRemoved: ExpandCase = {
  after: "CREATE TABLE t (id INT PRIMARY KEY, label INT)",
  before: "CREATE TABLE t (id INT PRIMARY KEY, seq INT AUTO_INCREMENT UNIQUE)",
  counters: { down: ["t"] },
  downFill: "UPDATE t SET seq = label;",
  fill: "UPDATE t SET label = seq;",
  name: "a removed unique AUTO_INCREMENT column",
  resolutions: { "t.seq": migrate },
  rows: { down: sequenced, up: sequenced },
  seed: "INSERT INTO t VALUES (1, 2), (2, 1)",
};

const moodTable = (values: string) =>
  `CREATE TABLE people (id INT PRIMARY KEY, mood ENUM(${values}) NOT NULL)`;
const moodRows = (second: string) => ({
  people: [
    [1, "ok"],
    [2, second],
  ],
});
const remapped = (from: string, to: string) =>
  `UPDATE people SET mood = CASE WHEN __uncutsql_old_mood = '${from}' THEN '${to}' ELSE __uncutsql_old_mood END;`;

export const enumRemoval: ExpandCase = {
  after: moodTable("'ok', 'meh'"),
  before: moodTable("'ok', 'sad'"),
  downFill: remapped("meh", "sad"),
  fill: remapped("sad", "meh"),
  name: "a removed ENUM label with an authored remap",
  resolutions: { "people.mood": migrate },
  rows: { down: moodRows("sad"), up: moodRows("meh") },
  seed: "INSERT INTO people VALUES (1, 'ok'), (2, 'sad')",
};

export const expandCases: readonly ExpandCase[] = [
  autoIncrementKeyless,
  autoIncrementUniqueRemoved,
  enumRemoval,
  reusedByView,
  removedFree,
  cycle,
  autoIncrementKey,
  autoIncrementAdded,
  autoIncrementRemoved,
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
