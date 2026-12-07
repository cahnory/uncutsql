// Drafts with removals and type changes answered `migrate`, shared by the static and native
// expand, fill and contract tests (ADR 0047).
import type { Resolutions } from "../workflow.ts";
import type { TailCase } from "./tail-cases.ts";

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

/** A type change whose conversion the author writes; the retyped column is declared last. */
export const retype: ExpandCase = {
  after: "CREATE TABLE orders (id integer PRIMARY KEY, note text, total integer NOT NULL);",
  before: "CREATE TABLE orders (id integer PRIMARY KEY, total numeric NOT NULL, note text);",
  fill: "UPDATE public.orders SET total = floor(__uncutsql_old_total)::integer;",
  name: "a type change with an authored conversion",
  resolutions: { "type_change_loss:public.orders.total": migrate },
  seed: "INSERT INTO orders VALUES (1, 10.5, 'a'), (2, 20, NULL);",
};

const referenced = (type: string, first: string, last: string) => `
  CREATE TABLE parents (
    ${first}code ${type} CONSTRAINT code_given NOT NULL PRIMARY KEY CHECK (code <> '')${last}
  );
  CREATE TABLE children (code ${type} REFERENCES parents);
  CREATE INDEX parents_code ON parents (code);
  CREATE VIEW codes AS SELECT code FROM parents;
  CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
  CREATE TRIGGER touched BEFORE UPDATE OF code ON parents FOR EACH ROW EXECUTE FUNCTION touch();
  COMMENT ON COLUMN parents.code IS 'a code';
  COMMENT ON INDEX parents_code IS 'by code';`;

const logged = (total: string) => `
  CREATE FUNCTION record() RETURNS trigger LANGUAGE plpgsql
    AS 'BEGIN INSERT INTO log VALUES (TG_NAME); RETURN NEW; END';
  CREATE TABLE log (event text);
  CREATE TABLE orders (
    id integer PRIMARY KEY,
    total ${total} NOT NULL,
    note text NOT NULL DEFAULT 'none',
    number integer GENERATED ALWAYS AS IDENTITY (START 10 INCREMENT 5)
  );
  CREATE TRIGGER updated BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION record();`;

/** A retype before kept columns, which up copies; the third row's number is used up. */
export const middleRetype: TailCase = {
  after: logged("integer"),
  before: logged("numeric"),
  downFill: "UPDATE public.orders SET total = __uncutsql_old_total;",
  fill: "UPDATE public.orders SET total = floor(__uncutsql_old_total)::integer;",
  name: "a retype in the middle, before an identity",
  resolutions: { "type_change_loss:public.orders.total": migrate },
  seed: `INSERT INTO orders (id, total, note) VALUES (1, 10, 'a'), (2, 20, 'b'), (3, 30, 'c');
    DELETE FROM orders WHERE id = 3;`,
};

const feelings = (labels: string) =>
  `CREATE TYPE mood AS ENUM (${labels});
  CREATE TABLE people (id integer PRIMARY KEY, mood mood NOT NULL, name text);`;

export const middleEnum: TailCase = {
  after: feelings("'ok', 'meh'"),
  before: feelings("'ok', 'sad'"),
  downFill:
    "UPDATE public.people SET mood = (CASE __uncutsql_old_mood::text WHEN 'meh' THEN 'sad' ELSE __uncutsql_old_mood::text END)::public.mood;",
  fill: "UPDATE public.people SET mood = (CASE __uncutsql_old_mood::text WHEN 'sad' THEN 'meh' ELSE __uncutsql_old_mood::text END)::public.mood;",
  name: "an enum rebuild of a column in the middle",
  resolutions: { "public.mood.sad": migrate },
  seed: "INSERT INTO people VALUES (1, 'ok', 'a'), (2, 'sad', NULL);",
};

/** A kept column of a tail whose collation changes: the copy takes the new one. */
export const collatedTail: ExpandCase = {
  after: 'CREATE TABLE t (a integer, name text COLLATE "POSIX");',
  before: "CREATE TABLE t (a numeric, name text);",
  fill: "UPDATE public.t SET a = floor(__uncutsql_old_a)::integer;",
  name: "a tail column whose collation changes",
  resolutions: { "type_change_loss:public.t.a": migrate },
  seed: "INSERT INTO t VALUES (1.5, 'b');",
};

export const expandCases: readonly ExpandCase[] = [
  split,
  retype,
  middleRetype,
  middleEnum,
  collatedTail,
  {
    after: referenced("character varying(5)", "id integer, ", ""),
    before: referenced("text", "", ", id integer"),
    fill: `UPDATE public.parents SET code = __uncutsql_old_code;
UPDATE public.children SET code = __uncutsql_old_code;`,
    name: "a retyped key with its foreign key, index, check, view, trigger and comments",
    resolutions: {
      "type_change_loss:public.children.code": migrate,
      "type_change_loss:public.parents.code": migrate,
    },
    seed: "INSERT INTO parents VALUES ('a', 1); INSERT INTO children VALUES ('a');",
  },
  {
    after: "CREATE TABLE p (id integer PRIMARY KEY, copy integer GENERATED ALWAYS AS (id) STORED);",
    before: "CREATE TABLE p (id bigint PRIMARY KEY); CREATE TABLE r (p bigint REFERENCES p);",
    fill: "UPDATE public.p SET id = __uncutsql_old_id;",
    name: "a new generation over a retyped key that a dropped table references",
    resolutions: { "public.r": { action: "drop" }, "type_change_failure:public.p.id": migrate },
    seed: "INSERT INTO p VALUES (1);",
  },
  {
    after: "CREATE TABLE items (label text, price integer);",
    before: "CREATE TABLE items (name text, price bigint);",
    fill: "UPDATE public.items SET price = __uncutsql_old_price, label = name;",
    name: "a retype beside a removal",
    resolutions: {
      "public.items.name": migrate,
      "type_change_failure:public.items.price": migrate,
    },
    seed: "INSERT INTO items VALUES ('a', 1);",
  },
  {
    after: "CREATE TABLE t (id integer);",
    before: `
      CREATE SEQUENCE s;
      CREATE TABLE t (id bigint DEFAULT nextval('s'));
      ALTER SEQUENCE s OWNED BY t.id;`,
    fill: "UPDATE public.t SET id = __uncutsql_old_id;",
    name: "a retyped column whose owned sequence is removed",
    resolutions: { "public.s": { action: "drop" }, "type_change_failure:public.t.id": migrate },
    seed: "INSERT INTO t VALUES (1);",
  },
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

export const moods = (labels: string) => `CREATE TYPE mood AS ENUM (${labels});`;

export const remap = (table: string, from = "sad", to = "meh") =>
  `UPDATE public.${table} SET mood = (CASE __uncutsql_old_mood::text WHEN '${from}' THEN '${to}' ELSE __uncutsql_old_mood::text END)::public.mood;`;

const sadRemoved = { "public.mood.sad": migrate } as const;

/** A removed enum label whose rows the author remaps; the type is rebuilt. */
export const enumRemoval: ExpandCase = {
  after: `${moods("'ok', 'meh'")} CREATE TABLE people (id integer PRIMARY KEY, mood mood NOT NULL);`,
  before: `${moods("'ok', 'sad'")} CREATE TABLE people (id integer PRIMARY KEY, mood mood NOT NULL);`,
  fill: remap("people"),
  name: "an enum value removal with a remapping fill",
  resolutions: sadRemoved,
  seed: "INSERT INTO people VALUES (1, 'ok'), (2, 'sad');",
};

export const enumCases: readonly ExpandCase[] = [
  enumRemoval,
  {
    after: `${moods("'meh', 'ok'")}
      CREATE TABLE a (id integer, mood mood DEFAULT 'ok');
      CREATE TABLE b (history mood[] NOT NULL);
      CREATE TABLE c (added mood);
      CREATE INDEX a_mood ON a (mood) WHERE mood <> 'ok';
      CREATE VIEW moods AS SELECT mood FROM a WHERE mood = 'ok';`,
    before: `${moods("'ok', 'sad', 'meh'")}
      CREATE TABLE a (id integer, mood mood DEFAULT 'ok');
      CREATE TABLE b (history mood[] NOT NULL);
      CREATE TABLE gone (mood mood);
      CREATE INDEX a_mood ON a (mood) WHERE mood <> 'ok';
      CREATE VIEW moods AS SELECT mood FROM a WHERE mood = 'ok';`,
    fill: `${remap("a")}
UPDATE public.b SET history = array_replace(__uncutsql_old_history::text[], 'sad', 'meh')::public.mood[];`,
    name: "an enum rebuild over two tables, an array column, a view and a dropped table",
    resolutions: { ...sadRemoved, "public.gone": { action: "drop" } },
    seed: "INSERT INTO a VALUES (1, 'sad'); INSERT INTO b VALUES ('{ok,sad}');",
  },
  {
    after: "CREATE TYPE feeling AS ENUM ('ok', 'meh'); CREATE TABLE people (mood feeling);",
    before: `${moods("'ok', 'sad'")} CREATE TABLE people (mood mood);`,
    fill: remap("people").replace("public.mood", "public.feeling"),
    name: "a renamed and rebuilt enum on a table without a primary key",
    resolutions: { "public.mood": { action: "rename", target: "feeling" }, ...sadRemoved },
    seed: "INSERT INTO people VALUES ('sad');",
  },
];
