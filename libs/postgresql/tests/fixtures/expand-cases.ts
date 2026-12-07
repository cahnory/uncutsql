// Drafts with removals answered `migrate`, shared by the static and native expand, fill and
// contract tests (ADR 0047).
import type { Resolutions } from "../workflow.ts";

export interface ExpandCase {
  readonly after: string;
  readonly before: string;
  /** The data statements the author writes in the fill slot. */
  readonly fill: string;
  readonly name: string;
  readonly resolutions: Resolutions;
  /** Rows of the before schema. */
  readonly seed: string;
}

const migrate = { action: "migrate" } as const;

export const split: ExpandCase = {
  after: "CREATE TABLE users (id integer PRIMARY KEY, first_name text NOT NULL, last_name text);",
  before: "CREATE TABLE users (id integer PRIMARY KEY, full_name text);",
  fill: "UPDATE public.users SET first_name = split_part(full_name, ' ', 1), last_name = split_part(full_name, ' ', 2);",
  name: "a split into a NOT NULL column",
  resolutions: { "public.users.full_name": migrate },
  seed: "INSERT INTO users VALUES (1, 'Ada Lovelace'), (2, 'Alan Turing');",
};

export const expandCases: readonly ExpandCase[] = [
  split,
  {
    after: "CREATE TABLE notes (title text NOT NULL);",
    before: "CREATE TABLE notes (body text);",
    fill: "UPDATE public.notes SET title = left(body, 3);",
    name: "a table without a primary key",
    resolutions: { "public.notes.body": migrate },
    seed: "INSERT INTO notes VALUES ('first'), ('second');",
  },
  {
    after: `
      CREATE TABLE people (id integer PRIMARY KEY, name text NOT NULL);
      CREATE VIEW users AS SELECT id, name FROM people;`,
    before: "CREATE TABLE users (id integer PRIMARY KEY, name text);",
    fill: "INSERT INTO public.people (id, name) SELECT id, name FROM public.__uncutsql_old_users;",
    name: "a removed table whose name a view reuses",
    resolutions: { "public.users": migrate },
    seed: "INSERT INTO users VALUES (1, 'Ada');",
  },
  {
    after: `
      CREATE TYPE entry AS ENUM ('a');
      CREATE TABLE archive (kind entry);
      CREATE SEQUENCE log;`,
    before: "CREATE TABLE log (kind text);",
    fill: "INSERT INTO public.archive SELECT kind::public.entry FROM public.__uncutsql_old_log;",
    name: "a removed table whose name a sequence reuses",
    resolutions: { "public.log": migrate },
    seed: "INSERT INTO log VALUES ('a');",
  },
  {
    after: `
      CREATE TABLE orders (
        id integer PRIMARY KEY,
        total integer,
        code text NOT NULL UNIQUE CHECK (code <> ''),
        flags integer DEFAULT 0 NOT NULL,
        doubled integer GENERATED ALWAYS AS (total * 2) STORED NOT NULL
      );
      CREATE INDEX orders_total ON orders (total);
      CREATE TABLE codes (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        code text NOT NULL REFERENCES orders (code),
        note text CONSTRAINT note_given NOT NULL DEFAULT 'x'
      );
      CREATE VIEW order_codes AS SELECT code FROM codes;
      CREATE VIEW totals AS SELECT total FROM orders;`,
    before: "CREATE TABLE orders (id integer PRIMARY KEY, total integer, legacy text);",
    fill: `UPDATE public.orders SET code = legacy;
INSERT INTO public.codes (code) SELECT code FROM public.orders;`,
    name: "new constraints, indexes, tables and views",
    resolutions: { "public.orders.legacy": migrate },
    seed: "INSERT INTO orders VALUES (1, 10, 'A'), (2, 20, 'B');",
  },
  {
    after: "CREATE TABLE t (b integer, g integer GENERATED ALWAYS AS (b + 1) STORED);",
    before: "CREATE TABLE t (a integer, b integer, g integer GENERATED ALWAYS AS (a + 1) STORED);",
    fill: "UPDATE public.t SET b = a;",
    name: "a generation that read the removed column",
    resolutions: { "public.t.a": migrate },
    seed: "INSERT INTO t (a, b) VALUES (1, NULL);",
  },
  {
    after: `
      CREATE TABLE members (id integer PRIMARY KEY, note text);
      CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER touched BEFORE UPDATE ON members FOR EACH ROW EXECUTE FUNCTION touch();`,
    before: `
      CREATE TABLE accounts (id integer PRIMARY KEY, memo text, CHECK (id > 0));
      CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER touched BEFORE UPDATE OF memo ON accounts
        FOR EACH ROW EXECUTE FUNCTION touch();`,
    fill: "UPDATE public.members SET note = memo;",
    name: "a renamed table with a removed column, trigger and constraint",
    resolutions: {
      "public.accounts": { action: "rename", target: "members" },
      "public.accounts.memo": migrate,
    },
    seed: "INSERT INTO accounts VALUES (1, 'hello');",
  },
];
