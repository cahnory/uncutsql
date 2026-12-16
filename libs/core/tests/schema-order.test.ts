import assert from "node:assert/strict";
import { test } from "node:test";

import { Result } from "effect";

import { orderSchemaDocuments } from "@uncutsql/core";
import type { DocumentDependencies, SchemaFileCycle } from "@uncutsql/core";

interface Doc {
  readonly declares?: readonly string[];
  readonly name: string;
  readonly needs?: readonly string[];
}

const doc = (name: string, declares: string[] = [], needs: string[] = []): Doc => ({
  declares,
  name,
  needs,
});

const fake = {
  schemaDependencies: (document: Doc): DocumentDependencies => ({
    declares: (document.declares ?? []).map((key) => ({ key, kind: "relation" })),
    needs: (document.needs ?? []).map((key, statement) => ({
      key: { key, kind: "relation" },
      label: `table ${key}`,
      statement,
    })),
  }),
};

const order = (documents: readonly Doc[]): string[] => {
  const result = orderSchemaDocuments(fake, documents);
  assert.ok(Result.isSuccess(result));
  return result.success.map((index) => documents[index]!.name);
};

const cycle = (documents: readonly Doc[]): SchemaFileCycle => {
  const result = orderSchemaDocuments(fake, documents);
  assert.ok(Result.isFailure(result));
  return result.failure;
};

test("identity without edges and without the hook", () => {
  const documents = [doc("a", ["a"]), doc("b", ["b"]), doc("c", ["c"])];
  assert.deepEqual(order(documents), ["a", "b", "c"]);
  assert.deepEqual(orderSchemaDocuments({}, documents), Result.succeed([0, 1, 2]));
  assert.deepEqual(orderSchemaDocuments(fake, []), Result.succeed([]));
});

test("independent documents keep path order around a moved one", () => {
  const documents = [doc("a", ["a"], ["z"]), doc("b"), doc("c"), doc("z", ["z"]), doc("d")];
  assert.deepEqual(order(documents), ["b", "c", "z", "a", "d"]);
});

test("a document that needs a later one moves just after it", () => {
  assert.deepEqual(order([doc("a", [], ["c"]), doc("b"), doc("c", ["c"])]), ["b", "c", "a"]);
});

test("several declarers of one key all order before the need", () => {
  const documents = [doc("a", [], ["t"]), doc("b", ["t"]), doc("c"), doc("d", ["t"])];
  assert.deepEqual(order(documents), ["b", "c", "d", "a"]);
});

test("a need waits only for the declarers before it when there are some", () => {
  // CREATE TABLE t; ALTER TABLE t RENAME TO t_old; CREATE TABLE t (LIKE t_old): loads in path order.
  const documents = [doc("1", ["t"]), doc("2", ["t_old"], ["t"]), doc("3", ["t"], ["t_old"])];
  assert.deepEqual(order(documents), ["1", "2", "3"]);
});

test("a need on a key the document itself declares adds no edge", () => {
  assert.deepEqual(order([doc("a", ["t"], ["t"]), doc("b", ["u"])]), ["a", "b"]);
});

test("a key no document declares adds no edge", () => {
  assert.deepEqual(order([doc("a", [], ["nowhere"]), doc("b")]), ["a", "b"]);
});

const steps = (documents: readonly Doc[]) =>
  cycle(documents).steps.map((step) => [
    documents[step.document]!.name,
    step.statement,
    step.label,
    documents[step.declaredBy]!.name,
  ]);

test("a two-document cycle reports the same steps whatever the unrelated documents", () => {
  const a = doc("a", ["a"], ["x", "b"]);
  const b = doc("b", ["b"], ["a"]);
  const expected = [
    ["a", 1, "table b", "b"],
    ["b", 0, "table a", "a"],
  ];
  const free = doc("free", ["free"]);
  const other = doc("other", ["other"], ["free"]);
  assert.deepEqual(steps([a, b]), expected);
  assert.deepEqual(steps([free, a, other, b]), expected);
  assert.deepEqual(steps([other, free, a, b]), expected);
  assert.match(
    cycle([a, b]).message,
    /^document 1 statement 2 needs table b, declared in document 2$/m,
  );
});

test("a three-document cycle reports the same steps whatever the unrelated documents", () => {
  const a = doc("a", ["a"], ["b"]);
  const b = doc("b", ["b"], ["c"]);
  const c = doc("c", ["c"], ["a"]);
  const expected = [
    ["a", 0, "table b", "b"],
    ["b", 0, "table c", "c"],
    ["c", 0, "table a", "a"],
  ];
  const free = doc("free", ["free"]);
  assert.deepEqual(steps([a, b, c]), expected);
  assert.deepEqual(steps([free, a, b, c]), expected);
  assert.deepEqual(steps([a, free, c, b]), expected);
  assert.deepEqual(steps([c, b, free, a]), [
    ["c", 0, "table a", "a"],
    ["a", 0, "table b", "b"],
    ["b", 0, "table c", "c"],
  ]);
});

test("a document that waits on a cycle without being in it is not reported", () => {
  const documents = [doc("w", [], ["a"]), doc("a", ["a"], ["b"]), doc("b", ["b"], ["a"])];
  assert.deepEqual(
    steps(documents).map((step) => step[0]),
    ["a", "b"],
  );
});

test("10 000 documents in a reversed chain sort without quadratic work", () => {
  const size = 10_000;
  const documents = Array.from({ length: size }, (_, index) =>
    doc(`d${index}`, [`k${index}`], index + 1 < size ? [`k${index + 1}`] : []),
  );
  const started = performance.now();
  const result = orderSchemaDocuments(fake, documents);
  const elapsed = performance.now() - started;
  assert.ok(Result.isSuccess(result));
  assert.deepEqual(
    result.success,
    Array.from({ length: size }, (_, index) => size - 1 - index),
  );
  assert.ok(elapsed < 2000, `took ${elapsed} ms`);
});
