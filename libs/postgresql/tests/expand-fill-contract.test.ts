// The expand, fill and contract layout of removals and type changes answered `migrate` (ADR 0047
// Decisions 2 to 4).
// Native execution is in `native/expand-fill-contract.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  checkDataFlows,
  diffStructures,
  planDatabaseMigration,
  SchemaDiffError,
} from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import {
  enumCases,
  enumRemoval,
  expandCases,
  middleEnum,
  retype,
  split,
} from "./fixtures/expand-cases.ts";
import type { ExpandCase } from "./fixtures/expand-cases.ts";
import { modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const draftOf = ({ after, before, resolutions }: Omit<ExpandCase, "fill" | "name" | "seed">) =>
  Effect.runSync(
    script(
      upMigration(modelOf(before), modelOf(after), resolutions),
      modelOf(before),
      modelOf(after),
    ),
  );

const replay = (text: string) => Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema);

const filled = (draft: string, fill: string) =>
  draft.replace("-- Contract", `${fill}\n-- Contract`);

/** What finalize's checks on the net flow (ADR 0048 Decision 7) refuse in `up`. */
const losses = ({ before, resolutions }: ExpandCase, up: string) => {
  const parts = [before, up].map((text) => Effect.runSync(dialect.parse(text)));
  const flows = Effect.runSync(dialect.toDataFlow!(dialect.combineSchemas!(parts)));
  const schema = modelOf(before);
  return checkDataFlows({
    after: Effect.runSync(replay(`${before}\n${up}`)),
    answers: Object.entries(resolutions).map(([key, resolution]) => {
      const [namespace, name, part] = key.replace(/^type_change_\w+:/, "").split(".");
      const object = { name: name!, schema: namespace! };
      return schema.enums?.some((item) => item.identity.name === name)
        ? {
            enum: object,
            resolution: resolution!,
            ...(part === undefined ? {} : { value: part }),
          }
        : {
            ...(part === undefined ? {} : { column: part }),
            resolution: resolution!,
            table: object,
          };
    }),
    before: flows.filter((flow) => flow.document === 0),
    flows: flows.filter((flow) => flow.document === 1),
    schema,
    typeChange: dialect.typeChange,
  }).refusals;
};

const refusals = (item: Omit<ExpandCase, "fill" | "name" | "seed">) => {
  const before = modelOf(item.before);
  const after = modelOf(item.after);
  const result = Effect.runSync(
    Effect.result(script(upMigration(before, after, item.resolutions), before, after)),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure._tag === "MigrationPlanError", String(result.failure));
  return result.failure.diagnostics.map(({ code, message }) => [code, message]);
};

for (const item of [...expandCases, ...enumCases]) {
  test(`the filled draft replays to the desired schema: ${item.name}`, () => {
    const text = `${item.before}\n${filled(draftOf(item), item.fill)}`;
    const replayed = Effect.runSync(replay(text));
    // The comparison finalize makes.
    const diff = Effect.runSync(diffStructures(dialect, replayed, modelOf(item.after)));
    assert.deepEqual(planDatabaseMigration(diff).procedures, []);
  });

  test(`finalize accepts the filled draft and refuses the unfilled one: ${item.name}`, () => {
    assert.deepEqual(losses(item, filled(draftOf(item), item.fill)), []);
    assert.notDeepEqual(losses(item, draftOf(item)), []);
  });
}

test("a split is laid out as expand, fill and contract", () => {
  assert.equal(
    draftOf(split),
    [
      "-- WARNING: Dropping column public.users.full_name removes its data.",
      "-- WARNING: Setting NOT NULL on public.users.first_name fails if a row holds NULL.",
      "BEGIN;",
      "-- Expand",
      "ALTER TABLE public.users ADD COLUMN first_name TEXT;",
      "ALTER TABLE public.users ADD COLUMN last_name TEXT;",
      "-- Fill: write the data step here.",
      "-- public.users.full_name still holds the old values.",
      "-- Contract",
      "ALTER TABLE public.users DROP COLUMN full_name;",
      "ALTER TABLE public.users ALTER COLUMN first_name SET NOT NULL;",
      "COMMIT;",
    ].join("\n"),
  );
});

test("a removed table keeps its name unless the new schema reuses it", () => {
  const draft = draftOf({
    after: "CREATE TABLE people (id integer);",
    before: "CREATE TABLE users (id integer);",
    resolutions: { "public.users": { action: "migrate" } },
  });
  assert.doesNotMatch(draft, /__uncutsql_old_/);
  assert.match(
    draft,
    /-- table public\.users still holds the old values\.\n-- Contract\nDROP TABLE public\.users;/,
  );
});

test("a key constraint of a renamed table moves out of the way of a new relation", () => {
  const draft = draftOf({
    after: "CREATE SEQUENCE users; CREATE TABLE users_pkey (id integer);",
    before: "CREATE TABLE users (id integer PRIMARY KEY);",
    resolutions: { "public.users": { action: "migrate" } },
  });
  assert.match(
    draft,
    /RENAME TO __uncutsql_old_users;\nALTER TABLE public\.__uncutsql_old_users RENAME CONSTRAINT users_pkey TO __uncutsql_old_users_pkey;/,
  );
});

test("an ADD VALUE followed by a backfill is refused with the type-rebuild message", () => {
  const before =
    "CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE t (note text, state mood DEFAULT 'ok');";
  const draft = draftOf({
    after: "CREATE TYPE mood AS ENUM ('ok', 'sad'); CREATE TABLE t (state mood DEFAULT 'ok');",
    before,
    resolutions: { "public.t.note": { action: "migrate" } },
  });
  const result = Effect.runSync(
    Effect.result(replay(`${before}\n${filled(draft, "UPDATE public.t SET state = 'sad';")}`)),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["NewEnumValueUsed"],
  );
  assert.match(result.failure.diagnostics[0]!.message, /Rebuild the type instead/);
});

test("a temporary name that exists or exceeds 63 bytes is refused", () => {
  const migrate = { action: "migrate" } as const;
  assert.deepEqual(
    refusals({
      after: "CREATE SEQUENCE users;",
      before: "CREATE TABLE users (id integer); CREATE TABLE __uncutsql_old_users (id integer);",
      resolutions: {
        "public.__uncutsql_old_users": { action: "drop" },
        "public.users": migrate,
      },
    }),
    [
      [
        "TemporaryNameCollision",
        'Cannot rename table public.users out of the way to "__uncutsql_old_users": that name already exists; rename or drop its object first',
      ],
    ],
  );
  // 49 bytes fit PostgreSQL's limit, but not behind the prefix.
  const long = "é".repeat(24) + "x";
  assert.deepEqual(
    refusals({
      after: `CREATE SEQUENCE ${long};`,
      before: `CREATE TABLE ${long} (id integer);`,
      resolutions: { [`public.${long}`]: migrate },
    }).map(([code]) => code),
    ["TemporaryNameTooLong"],
  );
});

test("an order the generator cannot satisfy names both changes", () => {
  const migrate = { action: "migrate" } as const;
  assert.deepEqual(
    refusals({
      after: "CREATE TABLE t (b text); CREATE TABLE gone (id integer);",
      before: "CREATE TABLE t (a text, b text); CREATE SEQUENCE gone;",
      resolutions: { "public.t.a": migrate },
    }),
    [
      [
        "UnsatisfiableOrder",
        "creating table public.gone runs before the fill, but dropping sequence public.gone runs after it and holds the name until then; make the two changes in separate migrations",
      ],
    ],
  );
  assert.match(
    refusals({
      after: "CREATE TABLE t (b bigint, g bigint GENERATED ALWAYS AS (b) STORED);",
      before: "CREATE TABLE t (a text, b integer);",
      resolutions: { "public.t.a": migrate },
    })[0]![1]!,
    /^Adding generated column g to public\.t runs before the fill, but changing the type of b,/,
  );
  assert.match(
    refusals({
      after: `
        CREATE FUNCTION f() RETURNS bigint LANGUAGE sql AS 'SELECT 1';
        CREATE TABLE t (n bigint DEFAULT f());`,
      before: `
        CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';
        CREATE TABLE t (a text);`,
      resolutions: { "public.t.a": migrate },
    })[0]![1]!,
    /^Adding column n to public\.t runs before the fill, but dropping and creating function /,
  );
});

test("drop answers alone keep the usual order", () => {
  const draft = draftOf({
    ...split,
    resolutions: { "public.users.full_name": { action: "drop" } },
  });
  assert.doesNotMatch(draft, /-- (Expand|Fill|Contract)/);
  assert.match(draft, /DROP COLUMN full_name;[\s\S]*ADD COLUMN first_name TEXT CONSTRAINT/);
});

const column = (name: string) => ({
  [`type_change_failure:public.t.${name}`]: { action: "migrate" } as const,
});

test("a retype answered migrate renames the old column and adds the new one last", () => {
  assert.equal(
    draftOf(retype),
    [
      "-- WARNING: Dropping column public.orders.__uncutsql_old_total removes its data.",
      "-- WARNING: Setting NOT NULL on public.orders.total fails if a row holds NULL.",
      "BEGIN;",
      "-- Expand",
      "ALTER TABLE public.orders RENAME COLUMN total TO __uncutsql_old_total;",
      "ALTER TABLE public.orders ADD COLUMN total INTEGER;",
      "-- Fill: write the data step here.",
      "-- public.orders.__uncutsql_old_total still holds the old values.",
      "-- Contract",
      "ALTER TABLE public.orders DROP COLUMN __uncutsql_old_total;",
      "ALTER TABLE public.orders ALTER COLUMN total SET NOT NULL;",
      "COMMIT;",
    ].join("\n"),
  );
});

test("a column that is renamed and retyped keeps its old name unless it is reused", () => {
  const draft = draftOf({
    after: "CREATE TABLE t (b text, c integer);",
    before: "CREATE TABLE t (a bigint, b text);",
    resolutions: {
      "public.t.a": { action: "rename", target: "c" },
      "type_change_failure:public.t.a": { action: "migrate" },
    },
  });
  assert.doesNotMatch(draft, /RENAME|__uncutsql_old_/);
  assert.match(draft, /ADD COLUMN c INTEGER;[^]*-- public\.t\.a still[^]*DROP COLUMN a;/);
});

test("a retype without migrate is the plain conversion", () => {
  const draft = draftOf({
    after: "CREATE TABLE t (c integer, d text);",
    before: "CREATE TABLE t (c bigint, d text);",
    resolutions: { "type_change_failure:public.t.c": { action: "accept_failure" } },
  });
  assert.doesNotMatch(draft, /-- (Expand|Fill|Contract)|__uncutsql_old_/);
  assert.match(draft, /ALTER COLUMN c TYPE INTEGER/);
});

test("a retyped column in the middle re-creates the tail", () => {
  assert.equal(
    draftOf({
      after: "CREATE TABLE t (a text, c integer NOT NULL, b text NOT NULL DEFAULT 'x');",
      before: "CREATE TABLE t (a text, c bigint NOT NULL, b text NOT NULL DEFAULT 'x');",
      resolutions: column("c"),
    }),
    [
      "-- WARNING: Dropping column public.t.__uncutsql_old_c removes its data.",
      "-- WARNING: Setting NOT NULL on public.t.c fails if a row holds NULL.",
      "BEGIN;",
      "-- Expand",
      "ALTER TABLE public.t RENAME COLUMN c TO __uncutsql_old_c;",
      "ALTER TABLE public.t RENAME COLUMN b TO __uncutsql_old_b;",
      "ALTER TABLE public.t ADD COLUMN c INTEGER;",
      "ALTER TABLE public.t ADD COLUMN b TEXT GENERATED ALWAYS AS (__uncutsql_old_b) STORED;",
      "ALTER TABLE public.t ALTER COLUMN b DROP EXPRESSION;",
      "-- Fill: write the data step here.",
      "-- public.t.__uncutsql_old_c still holds the old values.",
      "-- Contract",
      "ALTER TABLE public.t ALTER COLUMN __uncutsql_old_c DROP NOT NULL;",
      "ALTER TABLE public.t ALTER COLUMN __uncutsql_old_b DROP NOT NULL;",
      "ALTER TABLE public.t ALTER COLUMN b SET DEFAULT 'x';",
      "ALTER TABLE public.t ALTER COLUMN c SET NOT NULL;",
      "ALTER TABLE public.t ALTER COLUMN b SET NOT NULL;",
      "ALTER TABLE public.t DROP COLUMN __uncutsql_old_c;",
      "ALTER TABLE public.t DROP COLUMN __uncutsql_old_b;",
      "COMMIT;",
    ].join("\n"),
  );
});

test("beside a tail, other moves and additions in the middle are still refused", () => {
  const before = "CREATE TABLE t (a text, c bigint, b text);";
  const codes = (after: string) =>
    refusals({ after, before, resolutions: column("c") }).map(([code]) => code);
  assert.match(
    draftOf({
      after: "CREATE TABLE t (a text, b text, d text, c integer);",
      before,
      resolutions: column("c"),
    }),
    /ADD COLUMN d TEXT;\nALTER TABLE public\.t ADD COLUMN c INTEGER;/,
  );
  assert.deepEqual(codes("CREATE TABLE t (b text, a text, c integer);"), [
    "UnsupportedColumnOrder",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (b text, c integer, a text);"), [
    "UnsupportedColumnOrder",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a text, c integer, d text, b text);"), [
    "UnsupportedColumnPosition",
  ]);
});

test("a tail column that must change after the fill is refused", () => {
  const refused = (before: string, after: string, extra: Resolutions = {}) =>
    refusals({
      after: `CREATE TABLE t (c integer, ${after});`,
      before: `CREATE TABLE t (c bigint, ${before});`,
      resolutions: { ...column("c"), ...extra },
    }).map(([code, message]) => [code, message!.split(",")[0]]);
  assert.deepEqual(
    refused("d bigint", "d integer", {
      "type_change_failure:public.t.d": { action: "accept_failure" },
    }),
    [["UnsatisfiableOrder", "Column d of public.t changes type after the fill"]],
  );
  assert.deepEqual(refused("d integer", "d bigint"), [
    ["UnsatisfiableOrder", "Column d of public.t changes type after the fill"],
  ]);
  assert.deepEqual(refused("d integer GENERATED ALWAYS AS (1) STORED", "d integer"), [
    ["UnsatisfiableOrder", "Column d of public.t stops being generated after the fill"],
  ]);
});

test("a temporary column name that exists or exceeds 63 bytes is refused", () => {
  assert.deepEqual(
    refusals({
      after: "CREATE TABLE t (__uncutsql_old_c text, c integer);",
      before: "CREATE TABLE t (__uncutsql_old_c text, c bigint);",
      resolutions: column("c"),
    }),
    [
      [
        "TemporaryNameCollision",
        'Cannot rename column public.t.c out of the way to "__uncutsql_old_c": that name already exists; rename or drop its object first',
      ],
    ],
  );
  const long = "x".repeat(49);
  assert.deepEqual(
    refusals({
      after: `CREATE TABLE t (${long} integer);`,
      before: `CREATE TABLE t (${long} bigint);`,
      resolutions: column(long),
    }).map(([code, message]) => [code, message!.includes(long)]),
    [["TemporaryNameTooLong", true]],
  );
});

test("a retype that the split cannot lower is refused, not converted in place", () => {
  const refused = (before: string, after: string) =>
    refusals({
      after: `CREATE TABLE t (${after});`,
      before: `CREATE TABLE t (${before});`,
      resolutions: column("c"),
    }).map(([code, message]) => {
      assert.equal(code, "UnsatisfiableOrder");
      return message!;
    });
  const identity = "GENERATED BY DEFAULT AS IDENTITY";
  assert.match(refused(`c bigint ${identity}`, `c integer ${identity}`)[0]!, /old column is NOT/);
  assert.match(refused("c bigint NOT NULL", `c integer ${identity}`)[0]!, /old column is NOT/);
  assert.match(refused("c bigint", "c integer GENERATED ALWAYS AS IDENTITY")[0]!, /cannot write/);
  assert.match(
    refused("c bigint", "g integer GENERATED ALWAYS AS (c) STORED, c integer")[0]!,
    /declare g after c$/,
  );
  const owned = (type: string) =>
    `CREATE SEQUENCE s; CREATE TABLE t (c ${type} DEFAULT nextval('s')); ALTER SEQUENCE s OWNED BY t.c;`;
  assert.match(
    refusals({
      after: owned("integer"),
      before: owned("bigint"),
      resolutions: column("c"),
    })[0]![1]!,
    /^Column c of public\.t owns a sequence that the migration keeps, so migrate cannot/,
  );
});

const sad = { "public.mood.sad": { action: "migrate" } } as const;
const mood = (labels: string, rest: string) => `CREATE TYPE mood AS ENUM (${labels}); ${rest}`;
const rebuild = (before: string, after: string, extra: Resolutions = {}) => ({
  after: mood("'ok'", after),
  before: mood("'ok', 'sad'", before),
  resolutions: { ...sad, ...extra },
});

test("a removed enum label answered migrate rebuilds the type", () => {
  assert.equal(
    draftOf(enumRemoval),
    [
      "-- WARNING: Dropping column public.people.__uncutsql_old_mood removes its data.",
      "-- WARNING: Setting NOT NULL on public.people.mood fails if a row holds NULL.",
      "BEGIN;",
      "-- Expand",
      "ALTER TYPE public.mood RENAME TO __uncutsql_old_mood;",
      "CREATE TYPE public.mood AS ENUM ('ok', 'meh');",
      "ALTER TABLE public.people RENAME COLUMN mood TO __uncutsql_old_mood;",
      "ALTER TABLE public.people ADD COLUMN mood public.mood;",
      "-- Fill: write the data step here.",
      "-- public.people.__uncutsql_old_mood still holds the old values.",
      "-- Contract",
      "ALTER TABLE public.people DROP COLUMN __uncutsql_old_mood;",
      "ALTER TABLE public.people ALTER COLUMN mood SET NOT NULL;",
      "DROP TYPE public.__uncutsql_old_mood;",
      "COMMIT;",
    ].join("\n"),
  );
});

test("a rebuild covers every table, arrays and renamed types, without ADD VALUE", () => {
  const [, several, renamed] = enumCases.map(draftOf);
  assert.doesNotMatch(several! + renamed!, /ADD VALUE|RENAME VALUE/);
  assert.match(
    several!,
    /-- public\.a\.__uncutsql_old_mood still[^]*-- public\.b\.__uncutsql_old_h/,
  );
  assert.match(several!, /ADD COLUMN history public\.mood\[\];/);
  assert.match(
    several!,
    /DROP TABLE public\.gone;[^]*DROP TYPE public\.__uncutsql_old_mood;[^]*CREATE VIEW/,
  );
  assert.match(
    renamed!,
    /ALTER TYPE public\.mood RENAME TO __uncutsql_old_mood;\nCREATE TYPE public\.feeling/,
  );
});

test("a column of a rebuilt enum in the middle keeps its position", () => {
  const draft = draftOf(middleEnum);
  assert.match(
    draft,
    /ADD COLUMN mood public\.mood;\nALTER TABLE public\.people ADD COLUMN name TEXT GENERATED/,
  );
  assert.match(draft, /DROP COLUMN __uncutsql_old_name;\nDROP TYPE public\.__uncutsql_old_mood;/);
});

test("the temporary type and column names of a rebuild must be free", () => {
  assert.deepEqual(
    refusals(
      rebuild("CREATE TABLE __uncutsql_old_mood (id integer);", "", {
        "public.__uncutsql_old_mood": { action: "drop" },
      }),
    ),
    [
      [
        "TemporaryNameCollision",
        'Cannot rename type public.mood out of the way to "__uncutsql_old_mood": that name already exists; rename or drop its object first',
      ],
    ],
  );
  const table = "CREATE TABLE t (__uncutsql_old_c text, c mood);";
  assert.deepEqual(
    refusals(rebuild(table, table)).map(([code]) => code),
    ["TemporaryNameCollision"],
  );
  const long = "x".repeat(49);
  const values = (labels: string) => `CREATE TYPE ${long} AS ENUM (${labels});`;
  assert.deepEqual(
    refusals({
      after: values("'a'"),
      before: values("'a', 'b'"),
      resolutions: { [`public.${long}.b`]: { action: "migrate" } },
    }).map(([code]) => code),
    ["TemporaryNameTooLong"],
  );
});

test("a dependent that a rebuild cannot carry is refused by name", () => {
  const refused = (before: string, after = before) =>
    refusals(rebuild(before, after)).map(([code, message]) => {
      assert.equal(code, "UnsatisfiableOrder");
      return message!;
    });
  const named = (dependent: string) => [
    `Cannot rebuild public.mood: ${dependent} uses it; change it in a separate migration`,
  ];
  const fn = (args: string, body: string) =>
    `CREATE FUNCTION f(${args}) RETURNS integer LANGUAGE plpgsql AS 'BEGIN ${body} END';`;
  assert.deepEqual(refused(fn("m mood", "RETURN 1;")), named("function public.f(mood)"));
  assert.deepEqual(
    refused(fn("", "RETURN length(''x''::mood::text);")),
    named("function public.f()"),
  );
  assert.deepEqual(
    refused("CREATE TABLE t (n text DEFAULT ('ok'::mood)::text);"),
    named("the default of column public.t.n"),
  );
  assert.deepEqual(
    refused("CREATE TABLE t (n text CONSTRAINT known CHECK (n::mood IS NOT NULL));"),
    named("CHECK constraint known of public.t"),
  );
  assert.deepEqual(refused("CREATE VIEW v AS SELECT 'ok'::mood AS m;"), named("view public.v"));
  assert.match(
    refused(
      "CREATE TABLE t (c mood, g text GENERATED ALWAYS AS (c IS NULL) STORED);",
      "CREATE TABLE t (g text GENERATED ALWAYS AS (c IS NULL) STORED, c mood);",
    ).join("\n"),
    /generat/,
  );
  assert.deepEqual(
    refused("CREATE TABLE t (c mood DEFAULT 'sad');", "CREATE TABLE t (c mood DEFAULT 'ok');"),
    [
      "Cannot rebuild public.mood: the default of column c of table public.t uses the removed value 'sad'; change it in a separate migration",
    ],
  );
  assert.match(
    refused("CREATE TABLE t (c mood CHECK (c <> 'sad'));", "CREATE TABLE t (c mood);")[0]!,
    /CHECK constraint of .*removed value 'sad'/,
  );
});

test("without migrate a removed label is still refused", () => {
  assert.deepEqual(
    refusals({ ...enumRemoval, resolutions: { "public.mood.sad": { action: "drop" } } }).map(
      ([code, message]) => [code, message!.split(".")[0]],
    ),
    [["UnsupportedEnumValueRemoval", "PostgreSQL cannot remove or reorder the values of public"]],
  );
});
