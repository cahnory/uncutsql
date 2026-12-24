// Object-level differences (ADR 0032 Decision 4), over hand-written fingerprint rows.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { CatalogFingerprint, CatalogValue } from "../src/catalog.ts";
import { describeDifferences } from "../src/differences.ts";
import { emptyFingerprint } from "../src/history.ts";

type Row = Record<string, CatalogValue>;
type Entry = keyof CatalogFingerprint;

const state = (entries: Partial<Record<Entry, readonly Row[]>>): CatalogFingerprint => ({
  ...emptyFingerprint,
  extensions: [],
  schemas: [],
  ...entries,
});

const relation = (name: string, kind = "r"): Row => ({
  kind,
  name,
  persistence: "p",
  schema: "s",
});
const column: Row = {
  collation: null,
  default: null,
  dimensions: 0,
  generated: "",
  identity: "",
  name: "c",
  notNull: false,
  position: 1,
  relation: "t",
  schema: "s",
  type: "integer",
};
const constraint = (type: string, name = "k"): Row => ({
  definition: "CHECK ((c > 0))",
  name,
  schema: "s",
  table: "t",
  type,
});
const index = (name: string, table = "t"): Row => ({
  definition: `CREATE INDEX ${name}`,
  name,
  schema: "s",
  table,
});
const parameters: Row = {
  cache: "1",
  cycle: false,
  increment: "1",
  max: "9",
  min: "1",
  start: "1",
  type: "integer",
};
const identitySequence: Row = {
  ...parameters,
  column: "c",
  name: "t_c_seq",
  schema: "s",
  table: "t",
};
const sequence: Row = {
  ...parameters,
  name: "q",
  ownerColumn: null,
  ownerSchema: null,
  ownerTable: null,
  schema: "s",
};
const fn: Row = {
  arguments: "x integer",
  body: "select 1",
  configuration: null,
  cost: "100",
  identityArguments: "x integer",
  kind: "f",
  language: "sql",
  leakproof: false,
  name: "f",
  parallel: "u",
  result: "integer",
  returnsSet: false,
  rows: "0",
  schema: "s",
  securityDefiner: false,
  strict: false,
  volatility: "v",
};
const trigger: Row = {
  definition: "CREATE TRIGGER g",
  enabled: "O",
  name: "g",
  schema: "s",
  table: "t",
};
const language: Row = {
  handler: "public.h",
  inline: null,
  name: "pl",
  role: null,
  trusted: false,
  validator: null,
};
const accessMethod: Row = { handler: "pg_catalog.bthandler", kind: "i", name: "am" };
const conversion: Row = {
  default: false,
  destination: "UTF8",
  function: "app.f",
  name: "cv",
  role: null,
  schema: "s",
  source: "LATIN1",
};
const operator: Row = {
  commutator: null,
  function: "app.f",
  hashes: false,
  join: null,
  left: "integer",
  merges: false,
  name: "+++",
  negator: null,
  restrict: null,
  right: "integer",
  role: null,
  schema: "s",
};
const operatorClass = {
  detail: "for integer",
  kind: "class",
  member: "s.f",
  method: "btree",
  name: "c",
  role: null,
  schema: "s",
};
const foreignData: Row = {
  detail: "wrapper=w options=a=1",
  kind: "server",
  name: "s",
  role: null,
};
const publication: Row = {
  detail: "publish=insert tables=s.t",
  name: "p",
  role: null,
};
const publicationMember: Row = {
  columns: "id",
  hasWhere: false,
  publication: "supabase_realtime",
  schema: "public",
  table: "messages",
};
const subscription: Row = {
  detail: "enabled=false slot=s publications=p",
  name: "s",
  role: null,
};
const foreignTable: Row = {
  detail: "server=s options=table_name=t",
  kind: "table",
  name: "ft",
  schema: "app",
  sub: "",
};
const textSearch: Row = {
  detail: "pg_catalog.dsimple_init pg_catalog.dsimple_lexize",
  kind: "template",
  name: "tp",
  role: null,
  schema: "s",
};
const cast: Row = {
  context: "e",
  function: "app.f",
  method: "f",
  source: "integer",
  target: "bigint",
};
const transform: Row = {
  fromSql: "app.f",
  language: "plpgsql",
  toSql: null,
  type: "integer",
};
const statistics: Row = {
  kinds: "dfm",
  name: "st",
  role: null,
  schema: "s",
  table: "t",
  tableSchema: "s",
  target: null,
  terms: "a, b",
};
const view: Row = { definition: " SELECT 1;", name: "v", schema: "s" };
const comment = (kind: string, name: string, sub: string | null = null): Row => ({
  comment: "old",
  kind,
  name,
  schema: "s",
  sub,
});

interface Case {
  readonly changed?: { readonly line: string; readonly row: Row };
  readonly context?: Partial<Record<Entry, readonly Row[]>>;
  readonly entry: Entry;
  readonly object: string;
  readonly row: Row;
}

const securityLabel = {
  argTypes: null,
  column: null,
  extension: null,
  kind: "table",
  label: "old",
  name: "t",
  provider: "dummy",
  schema: "s",
};

const owner = { kind: "table", name: "t", role: "a", schema: "s" };
const list = { arguments: null, column: null, items: "a", name: "t", object: "table", schema: "s" };

const cases: readonly Case[] = [
  { entry: "schemas", object: "schema s", row: { name: "s" } },
  {
    changed: {
      line: "schema other instead of s; version 1.8 instead of 1.6",
      row: { name: "citext", schema: "other", version: "1.8" },
    },
    entry: "extensions",
    object: "extension citext",
    row: { name: "citext", schema: "s", version: "1.6" },
  },
  {
    changed: {
      line: 'labels ["b"] instead of ["a"]',
      row: { labels: '["b"]', name: "e", schema: "s" },
    },
    entry: "enums",
    object: "type s.e",
    row: { labels: '["a"]', name: "e", schema: "s" },
  },
  {
    changed: { line: "persistence u instead of p", row: { ...relation("t"), persistence: "u" } },
    entry: "relations",
    object: "table s.t",
    row: relation("t"),
  },
  {
    changed: {
      line: 'position 2 instead of 1; type text instead of integer; dimensions 1 instead of 0; not null true instead of false; identity a instead of none; generated s instead of none; collation pg_catalog."C" instead of none; default 1 instead of none',
      row: {
        ...column,
        collation: 'pg_catalog."C"',
        default: "1",
        dimensions: 1,
        generated: "s",
        identity: "a",
        notNull: true,
        position: 2,
        type: "text",
      },
    },
    entry: "columns",
    object: "column s.t.c",
    row: column,
  },
  {
    changed: {
      line: "definition CHECK ((c > 1)) instead of CHECK ((c > 0))",
      row: { ...constraint("c"), definition: "CHECK ((c > 1))" },
    },
    entry: "constraints",
    object: "check constraint s.t.k",
    row: constraint("c"),
  },
  {
    changed: {
      line: "table u instead of t",
      row: { ...index("i"), table: "u" },
    },
    entry: "indexes",
    object: "index s.i",
    row: index("i"),
  },
  {
    changed: {
      line: "name n instead of t_c_seq; start 2 instead of 1; cycle true instead of false",
      row: { ...identitySequence, cycle: true, name: "n", start: "2" },
    },
    entry: "identitySequences",
    object: "identity sequence of column s.t.c",
    row: identitySequence,
  },
  {
    changed: {
      line: "max 10 instead of 9; owner s.t.c instead of none",
      row: { ...sequence, max: "10", ownerColumn: "c", ownerSchema: "s", ownerTable: "t" },
    },
    entry: "sequences",
    object: "sequence s.q",
    row: sequence,
  },
  {
    changed: {
      line: "volatility i instead of v; security definer true instead of false; returns set true instead of false; body select 2 instead of select 1",
      row: { ...fn, body: "select 2", returnsSet: true, securityDefiner: true, volatility: "i" },
    },
    entry: "functions",
    object: "function s.f(x integer)",
    row: fn,
  },
  {
    changed: {
      line: "handler public.h2 instead of public.h; inline public.i instead of none; trusted true instead of false; role owner instead of none",
      row: { ...language, handler: "public.h2", inline: "public.i", role: "owner", trusted: true },
    },
    entry: "languages",
    object: "language pl",
    row: language,
  },
  {
    changed: {
      line: "kind t instead of i; handler pg_catalog.heap_tableam_handler instead of pg_catalog.bthandler",
      row: { ...accessMethod, handler: "pg_catalog.heap_tableam_handler", kind: "t" },
    },
    entry: "accessMethods",
    object: "access method am",
    row: accessMethod,
  },
  {
    changed: {
      line: "for LATIN2 instead of LATIN1; default true instead of false; function app.g instead of app.f; role owner instead of none",
      row: { ...conversion, default: true, function: "app.g", role: "owner", source: "LATIN2" },
    },
    entry: "conversions",
    object: "conversion s.cv",
    row: conversion,
  },
  {
    changed: {
      line: "function app.g instead of app.f; hashes true instead of false",
      row: { ...operator, function: "app.g", hashes: true },
    },
    entry: "operators",
    object: "operator s.+++(integer, integer)",
    row: operator,
  },
  {
    changed: {
      line: "detail for integer default instead of for integer; role owner instead of none",
      row: { ...operatorClass, detail: "for integer default", role: "owner" },
    },
    entry: "operatorFamilies",
    object: "operator class s.c USING btree s.f",
    row: operatorClass,
  },
  {
    changed: {
      line: "function none instead of app.f; method i instead of f; context a instead of e",
      row: { ...cast, context: "a", function: null, method: "i" },
    },
    entry: "casts",
    object: "cast from integer to bigint",
    row: cast,
  },
  {
    changed: {
      line: "FROM SQL app.g instead of app.f; TO SQL app.t instead of none",
      row: { ...transform, fromSql: "app.g", toSql: "app.t" },
    },
    entry: "transforms",
    object: "transform for integer language plpgsql",
    row: transform,
  },
  {
    changed: {
      line: "kinds d instead of dfm; target 100 instead of none; role owner instead of none",
      row: { ...statistics, kinds: "d", role: "owner", target: 100 },
    },
    entry: "statistics",
    object: "statistics s.st",
    row: statistics,
  },
  {
    changed: {
      line: "detail wrapper=w options=a=2 instead of wrapper=w options=a=1",
      row: { ...foreignData, detail: "wrapper=w options=a=2" },
    },
    entry: "foreignData",
    object: "foreign data server s",
    row: foreignData,
  },
  {
    changed: {
      line: "detail publish=insert tables=s.u instead of publish=insert tables=s.t",
      row: { ...publication, detail: "publish=insert tables=s.u" },
    },
    entry: "publications",
    object: "publication p",
    row: publication,
  },
  {
    changed: {
      line: "columns id,body instead of id; row filter true instead of false",
      row: { ...publicationMember, columns: "id,body", hasWhere: true },
    },
    entry: "publicationMembers",
    object: "member public.messages of publication supabase_realtime",
    row: publicationMember,
  },
  {
    changed: {
      line: "detail enabled=true slot=s publications=p instead of enabled=false slot=s publications=p",
      row: { ...subscription, detail: "enabled=true slot=s publications=p" },
    },
    entry: "subscriptions",
    object: "subscription s",
    row: subscription,
  },
  {
    changed: {
      line: "detail server=s2 options=table_name=t instead of server=s options=table_name=t",
      row: { ...foreignTable, detail: "server=s2 options=table_name=t" },
    },
    entry: "foreignTables",
    object: "foreign table app.ft",
    row: foreignTable,
  },
  {
    changed: {
      line: "detail pg_catalog.dsimple_lexize instead of pg_catalog.dsimple_init pg_catalog.dsimple_lexize",
      row: { ...textSearch, detail: "pg_catalog.dsimple_lexize" },
    },
    entry: "textSearch",
    object: "text search template s.tp",
    row: textSearch,
  },
  {
    changed: { line: "enabled D instead of O", row: { ...trigger, enabled: "D" } },
    entry: "triggers",
    object: "trigger s.t.g",
    row: trigger,
  },
  {
    changed: { line: "definition", row: { ...view, definition: " SELECT\n 2;" } },
    context: { relations: [relation("v", "m")] },
    entry: "views",
    object: "materialized view s.v",
    row: view,
  },
  {
    changed: { line: "text new instead of old", row: { ...comment("table", "t"), comment: "new" } },
    entry: "comments",
    object: "comment on table s.t",
    row: comment("table", "t"),
  },
  {
    changed: { line: "label new instead of old", row: { ...securityLabel, label: "new" } },
    entry: "securityLabels",
    object: "security label on table s.t",
    row: securityLabel,
  },
  {
    changed: { line: "role b instead of a", row: { ...owner, role: "b" } },
    entry: "owners",
    object: "table s.t",
    row: owner,
  },
  {
    changed: {
      line: "privileges no privilege instead of a",
      row: { ...list, items: "no privilege" },
    },
    entry: "privileges",
    object: "privileges on table s.t",
    row: list,
  },
  {
    changed: {
      line: "privileges no privilege instead of a",
      row: { items: "no privilege", objects: "tables", role: "r", schema: "s" },
    },
    entry: "defaultPrivileges",
    object: "default privileges for role r in schema s on tables",
    row: { items: "a", objects: "tables", role: "r", schema: "s" },
  },
];

test("every fingerprint entry has a case", () => {
  assert.deepEqual(
    cases.map(({ entry }) => entry).toSorted(),
    Object.keys(emptyFingerprint).toSorted(),
  );
});

for (const { changed, context, entry, object, row } of cases) {
  test(`${entry}: missing, unexpected and changed lines`, () => {
    const without = state({ ...context });
    const withRow = state({ ...context, [entry]: [row] });
    assert.deepEqual(describeDifferences(withRow, withRow), []);
    // A view row alone has no line: its relation row stands for it.
    if (entry === "owners") {
      // An object without a row belongs to the migration role: a change, not a missing object.
      assert.deepEqual(describeDifferences(withRow, without), [
        `changed ${object}: role none instead of a`,
      ]);
      assert.deepEqual(describeDifferences(without, withRow), [
        `changed ${object}: role a instead of none`,
      ]);
    } else if (entry === "privileges" || entry === "defaultPrivileges") {
      // Without a row, a list is the default: a change too.
      assert.deepEqual(describeDifferences(withRow, without), [
        `changed ${object}: privileges none instead of a`,
      ]);
      assert.deepEqual(describeDifferences(without, withRow), [
        `changed ${object}: privileges a instead of none`,
      ]);
    } else if (entry !== "views") {
      assert.deepEqual(describeDifferences(withRow, without), [`missing ${object}`]);
      assert.deepEqual(describeDifferences(without, withRow), [`unexpected ${object}`]);
    }
    if (changed) {
      assert.deepEqual(
        describeDifferences(withRow, state({ ...context, [entry]: [changed.row] })),
        [`changed ${object}: ${changed.line}`],
      );
    }
  });
}

test("object kinds follow relkind and contype", () => {
  const kinds = state({
    constraints: ["p", "u", "f", "c", "x", "n"].map((type) => constraint(type, type)),
    relations: ["r", "p", "v", "m", "S", "i", "f"].map((kind) => relation(`r_${kind}`, kind)),
  });
  assert.deepEqual(describeDifferences(state({}), kinds), [
    "unexpected sequence s.r_S",
    "unexpected foreign table s.r_f",
    "unexpected index s.r_i",
    "unexpected materialized view s.r_m",
    "unexpected partitioned table s.r_p",
    "unexpected table s.r_r",
    "unexpected view s.r_v",
    "unexpected check constraint s.t.c",
    "unexpected foreign key s.t.f",
    "unexpected not-null constraint s.t.n",
    "unexpected primary key s.t.p",
    "unexpected unique constraint s.t.u",
    "unexpected exclusion constraint s.t.x",
  ]);
});

test("comment names follow their kind", () => {
  const comments = state({
    comments: [
      { ...comment("schema", "s") },
      { ...comment("extension", "citext") },
      comment("function", "f", "x integer"),
      comment("type", "e"),
      comment("column", "t", "c"),
    ],
  });
  assert.deepEqual(describeDifferences(comments, state({})), [
    "missing comment on extension citext",
    "missing comment on schema s",
    "missing comment on type s.e",
    "missing comment on function s.f(x integer)",
    "missing comment on column s.t.c",
  ]);
});

const whole = state({
  columns: [column, { ...column, relation: "v" }],
  comments: [
    comment("table", "t"),
    comment("column", "t", "c"),
    comment("constraint", "t", "k"),
    comment("trigger", "t", "g"),
    comment("index", "i"),
    comment("view", "v"),
  ],
  constraints: [constraint("c")],
  identitySequences: [identitySequence],
  indexes: [index("i")],
  relations: [relation("t"), relation("i", "i"), relation("v", "v"), relation("q", "S")],
  sequences: [sequence],
  triggers: [trigger],
  views: [view],
});

test("a missing or unexpected relation stands for its sub-objects", () => {
  const lines = ["sequence s.q", "table s.t", "view s.v"];
  // `s.i` is an index of `s.t`.
  assert.deepEqual(
    describeDifferences(whole, state({})),
    lines.map((line) => `missing ${line}`),
  );
  assert.deepEqual(
    describeDifferences(state({}), whole),
    lines.map((line) => `unexpected ${line}`),
  );
});

test("an index of a kept table is listed once", () => {
  const table = state({ relations: [relation("t")] });
  const indexed = state({
    comments: [comment("index", "i")],
    indexes: [index("i")],
    relations: [relation("t"), relation("i", "i")],
  });
  assert.deepEqual(describeDifferences(indexed, table), ["missing index s.i"]);
});

test("a relation of another kind is missing and unexpected, without its sub-objects", () => {
  const as = (kind: string, definition: string) =>
    state({
      columns: [{ ...column, relation: "v", type: kind }],
      relations: [relation("v", kind)],
      views: [{ ...view, definition }],
    });
  assert.deepEqual(describeDifferences(as("v", "a"), as("m", "b")), [
    "missing view s.v",
    "unexpected materialized view s.v",
  ]);
});

test("entries are listed in the order of ADR 0032's table", () => {
  const all = Object.fromEntries(cases.map(({ entry, row }) => [entry, [row]]));
  const kept = state({ relations: [relation("t"), relation("v", "v"), relation("q", "S")] });
  const filled = state({ ...all, relations: kept.relations });
  assert.deepEqual(
    describeDifferences(kept, filled).map((line) => line.replace(/^unexpected /, "")),
    [
      "schema s",
      "extension citext",
      "type s.e",
      "column s.t.c",
      "check constraint s.t.k",
      "index s.i",
      "identity sequence of column s.t.c",
      "sequence s.q",
      "function s.f(x integer)",
      "language pl",
      "access method am",
      "conversion s.cv",
      "operator s.+++(integer, integer)",
      "foreign data server s",
      "foreign table app.ft",
      "publication p",
      "member public.messages of publication supabase_realtime",
      "subscription s",
      "text search template s.tp",
      "operator class s.c USING btree s.f",
      "cast from integer to bigint",
      "transform for integer language plpgsql",
      "statistics s.st",
      "trigger s.t.g",
      "view s.v",
      "changed table s.t: role a instead of none",
      "changed privileges on table s.t: privileges a instead of none",
      "changed default privileges for role r in schema s on tables: privileges a instead of none",
      "comment on table s.t",
      "security label on table s.t",
    ],
  );
});

test("values over 60 characters or spanning lines are not printed", () => {
  const labels = (value: string) => state({ enums: [{ labels: value, name: "e", schema: "s" }] });
  const sixty = "x".repeat(60);
  assert.deepEqual(describeDifferences(labels("a"), labels(sixty)), [
    `changed type s.e: labels ${sixty} instead of a`,
  ]);
  for (const long of [`${sixty}x`, "a\nb"]) {
    assert.deepEqual(describeDifferences(labels("a"), labels(long)), ["changed type s.e: labels"]);
    assert.deepEqual(describeDifferences(labels(long), labels("a")), ["changed type s.e: labels"]);
  }
});

test("lines are ordered by entry, then by name in code-point order, without a cap", () => {
  // U+FF5A sorts before U+1D41A by code point, after it by UTF-16 code unit.
  const names = ["\u{1D41A}", "\u{FF5A}", "b", "B"];
  const many = Array.from({ length: 500 }, (_, id) => `n${String(id).padStart(3, "0")}`);
  const lines = describeDifferences(
    state({ enums: names.map((name) => ({ labels: "[]", name, schema: "s" })) }),
    state({ schemas: [...many, "z"].map((name) => ({ name })) }),
  );
  assert.deepEqual(lines, [
    ...[...many, "z"].map((name) => `unexpected schema ${name}`),
    ...["B", "b", "\u{FF5A}", "\u{1D41A}"].map((name) => `missing type s.${name}`),
  ]);
});

test("an entry a history row lacks is empty", () => {
  const { functions: _, ...older } = state({});
  assert.deepEqual(describeDifferences(older as CatalogFingerprint, state({ functions: [fn] })), [
    "unexpected function s.f(x integer)",
  ]);
});
