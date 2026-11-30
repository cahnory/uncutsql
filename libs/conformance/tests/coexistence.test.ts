// Self-tests of the coexistence checks on two synthetic dialects: `lines` declares one table per
// line (`t a b`), `calls` declares `t(a, b)` separated by `;`. A shared casing switch shows
// that leaked state fails the interleaving.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { checkInterleaved } from "../src/coexistence.ts";
import { coexistence, snapshotOutputs } from "../src/index.ts";
import type { CoexistingDialect, SchemaFixture } from "../src/index.ts";

interface Table {
  readonly columns: readonly string[];
  readonly name: string;
}
type Ast = readonly Table[];

const table = ({ columns, name }: Table): DatabaseTable => ({
  columns: columns.map((column) => ({
    constraints: [],
    dataType: null,
    key: column,
    name: column,
  })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});

const restore = (model: DatabaseSchema): Effect.Effect<Ast, Error> =>
  Effect.succeed(
    model.tables.map((item) => ({
      columns: item.columns.map(({ name }) => name),
      name: item.name,
    })),
  );

const subject = (
  split: (text: string) => readonly string[],
  read: (part: string) => Table,
  write: (item: Table) => string,
  separator: string,
  schemas: readonly SchemaFixture[],
): CoexistingDialect => ({
  dialect: {
    format: (ast) => Effect.succeed((ast as Ast).map(write).join(separator)),
    parse: (text) =>
      Effect.succeed(
        split(text)
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .map(read),
      ),
    toDatabaseSchema: (ast) => Effect.succeed({ tables: (ast as Ast).map(table) }),
  },
  fromDatabaseSchema: restore,
  schemas,
});

const lines = (
  format: (item: Table) => string = (item) => [item.name, ...item.columns].join(" "),
) =>
  subject(
    (text) => text.split("\n"),
    (part) => {
      const [name = "", ...columns] = part.split(/\s+/);
      return { columns, name };
    },
    format,
    "\n",
    [
      { file: "a.txt", text: "t a b\nu c" },
      { file: "b.txt", text: "v  d" },
    ],
  );

const calls = (onParse: () => void = () => {}) =>
  subject(
    (text) => {
      onParse();
      return text.split(";");
    },
    (part) => {
      const match = /^(\w+)\s*\(([\w\s,]*)\)$/.exec(part);
      return {
        columns: (match?.[2] ?? "").split(",").map((column) => column.trim()),
        name: match?.[1] ?? "",
      };
    },
    (item) => `${item.name}(${item.columns.join(", ")})`,
    ";\n",
    [{ file: "one.sql", text: "t(a,b); u(c)" }],
  );

const lineBaseline = snapshotOutputs(lines());

coexistence({ calls: calls(), lines: lines() }, { lines: lineBaseline });

test("the snapshot holds the formatted text, the model JSON and the restored text", () => {
  assert.deepEqual(
    [...lineBaseline.keys()],
    [
      "a.txt format",
      "a.txt model",
      "a.txt restored",
      "b.txt format",
      "b.txt model",
      "b.txt restored",
    ],
  );
  assert.equal(lineBaseline.get("b.txt format"), "v d");
});

test("state shared between dialects fails the interleaving in both orders", () => {
  const shared = { upper: false };
  const leaky = lines((item) => {
    const text = [item.name, ...item.columns].join(" ");
    return shared.upper ? text.toUpperCase() : text;
  });
  const subjects = {
    calls: calls(() => {
      shared.upper = true;
    }),
    lines: leaky,
  };
  const snapshots = new Map([["lines", snapshotOutputs(leaky)]]);
  snapshots.set("calls", snapshotOutputs(subjects.calls));
  shared.upper = false;
  for (const order of [
    ["calls", "lines"],
    ["lines", "calls"],
  ]) {
    shared.upper = false;
    assert.throws(() => checkInterleaved(subjects, snapshots, order), /lines: a\.txt format/);
  }
});

test("independent dialects pass the interleaving in both orders", () => {
  const subjects = { calls: calls(), lines: lines() };
  const snapshots = new Map([
    ["calls", snapshotOutputs(subjects.calls)],
    ["lines", snapshotOutputs(subjects.lines)],
  ]);
  checkInterleaved(subjects, snapshots, ["calls", "lines"]);
  checkInterleaved(subjects, snapshots, ["lines", "calls"]);
});
