// The names of `RETURNING` over one structure, checked by the replay and on PostgreSQL (`native/`).

export const returningSetup = `CREATE TABLE t (id integer PRIMARY KEY, a integer[], b text, c integer DEFAULT 7);
CREATE TABLE s (id integer, v text);
`;

export const returned: readonly string[] = [
  "INSERT INTO t (id) VALUES (1) RETURNING *, t.*, public.t.*, old.a, new.*, id, old, new",
  "INSERT INTO t AS x (id) VALUES (1) RETURNING x.id, x.*",
  "UPDATE t SET c = 1 FROM s RETURNING *, s.*, public.s.v, v, old.id, new.id",
  "DELETE FROM t USING s WHERE s.id = t.id RETURNING (SELECT s.v), old.c",
  "UPDATE t SET c = 1 RETURNING WITH (OLD AS o, NEW AS n) o.id, n.*, (SELECT o.c)",
  // An alias takes the other default name, and a FROM item hides a default name.
  "UPDATE t SET c = 1 RETURNING WITH (OLD AS new) new.id",
  "UPDATE t SET c = 1 FROM s AS old RETURNING old.v",
  "DELETE FROM t AS x RETURNING WITH (OLD AS t) t.id",
];

/** A statement, the code of the replay's refusal and PostgreSQL's SQLSTATE. */
export const refusedReturned: readonly (readonly [string, string, string])[] = [
  ["INSERT INTO t (id) VALUES (1) RETURNING nope", "UndeclaredColumn", "42703"],
  ["INSERT INTO t (id) VALUES (1) RETURNING new.nope", "UndeclaredColumn", "42703"],
  ["INSERT INTO t (id) VALUES (1) RETURNING s.*", "UndeclaredTable", "42P01"],
  ["INSERT INTO t (id) SELECT id FROM s RETURNING v", "UndeclaredColumn", "42703"],
  [
    "INSERT INTO t (id) VALUES (1) ON CONFLICT DO NOTHING RETURNING excluded.*",
    "UndeclaredTable",
    "42P01",
  ],
  ["INSERT INTO t AS x (id) VALUES (1) RETURNING t.*", "UndeclaredTable", "42P01"],
  ["UPDATE t SET c = 1 RETURNING WITH (OLD AS o) old.*", "UndeclaredTable", "42P01"],
  ["UPDATE t SET c = 1 WHERE old.c = 1", "UndeclaredColumn", "42P01"],
  ["UPDATE t SET c = 1 FROM s RETURNING id", "IncompatibleChange", "42702"],
  ["DELETE FROM t RETURNING WITH (OLD AS t) 1", "DuplicateRelation", "42712"],
  ["DELETE FROM t USING s RETURNING WITH (NEW AS s) 1", "DuplicateRelation", "42712"],
  ["DELETE FROM t RETURNING WITH (OLD AS o, NEW AS o) 1", "DuplicateRelation", "42712"],
];
