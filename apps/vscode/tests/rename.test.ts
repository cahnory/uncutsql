import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  LanguageService,
  SchemaAnalysis,
  SchemaDeclaration,
  SchemaName,
} from "@uncutsql/core";

import { renameTarget } from "../src/rename.ts";

// Pure tests for the production rename seam extension.ts renamePlan routes through. They prove the
// helper filters the candidates by the site key, refuses zero/duplicate/unnamable targets with the exact
// wording, selects the unique declaration, and forwards that declaration's exact opaque nameKey as the
// previousNameKey context — so removing the second argument or selecting the wrong declaration fails here.

const emptyAnalysis: SchemaAnalysis = {
  declarations: [],
  diagnostics: [],
  references: [],
  symbols: [],
};

/** A declaration shape; `nameKey` is omitted when absent, as the services build them. */
const declaration = (
  key: string,
  nameKey?: string,
  extra: Partial<Pick<SchemaDeclaration, "kind" | "scope" | "subject" | "text">> = {},
): SchemaDeclaration => ({
  key,
  selection: { end: 17, start: 12 },
  ...(nameKey === undefined ? {} : { nameKey }),
  ...extra,
});

/** A mock service whose `name` records the exact arguments each call receives. */
const recording = (result: SchemaName | undefined) => {
  const calls: { readonly input: string; readonly previousNameKey: string | undefined }[] = [];
  const service: LanguageService = {
    analyze: () => emptyAnalysis,
    name: (input, previousNameKey) => {
      calls.push({ input, previousNameKey });
      return result;
    },
  };
  return { calls, service };
};

test("renameTarget filters the candidates by the site key, not by nameKey or position", () => {
  const { calls, service } = recording({ nameKey: "people", text: "people" });
  const byNameKey = declaration("orders", "users"); // nameKey equals the site key; key does not
  const byKey = declaration("users", "alpha"); // key equals the site key; nameKey differs
  const result = renameTarget(service, [{ declarations: [byNameKey, byKey] }], "users", "people");
  if ("refusal" in result) {
    assert.fail(`unexpected refusal: ${result.refusal}`);
  }
  assert.equal(result.declaration, byKey);
  assert.deepEqual(result.target, { nameKey: "people", text: "people" });
  assert.deepEqual(calls, [{ input: "people", previousNameKey: "alpha" }]);
});

test("renameTarget selects the unique match across all analyses", () => {
  const { calls, service } = recording({ nameKey: "people", text: "people" });
  const match = declaration("users", "users");
  const result = renameTarget(
    service,
    [
      { declarations: [declaration("orders", "orders")] },
      { declarations: [declaration("users.id", "id"), match] },
    ],
    "users",
    "people",
  );
  if ("refusal" in result) {
    assert.fail(`unexpected refusal: ${result.refusal}`);
  }
  assert.equal(result.declaration, match);
  assert.deepEqual(calls, [{ input: "people", previousNameKey: "users" }]);
});

test("renameTarget refuses when no declaration has the site key, without reading a name", () => {
  const { calls, service } = recording(undefined);
  const result = renameTarget(
    service,
    [{ declarations: [declaration("orders", "orders")] }],
    "users",
    "people",
  );
  assert.deepEqual(result, { refusal: "Cannot rename: this name is not declared in the project" });
  assert.deepEqual(calls, []);
});

test("renameTarget refuses when more than one declaration has the site key, without reading a name", () => {
  const { calls, service } = recording(undefined);
  const result = renameTarget(
    service,
    [
      { declarations: [declaration("users", "users")] },
      { declarations: [declaration("users", "users")] },
    ],
    "users",
    "people",
  );
  assert.deepEqual(result, {
    refusal: "Cannot rename: this name is declared more than once in the project",
  });
  assert.deepEqual(calls, []);
});

test("renameTarget refuses when the unique declaration has no nameKey, without reading a name", () => {
  const { calls, service } = recording(undefined);
  const result = renameTarget(
    service,
    [{ declarations: [declaration("users")] }],
    "users",
    "people",
  );
  assert.deepEqual(result, { refusal: "This name cannot be renamed" });
  assert.deepEqual(calls, []);
});

test("renameTarget forwards the selected declaration's exact opaque nameKey, byte for byte", () => {
  // A dialect may build tagged name keys; the seam forwards the key opaque, so dropping the second
  // argument or parsing the key fails this test.
  const { calls, service } = recording({ nameKey: "people", text: "people" });
  const result = renameTarget(
    service,
    [{ declarations: [declaration("users", "v2:Users")] }],
    "users",
    "people",
  );
  if ("refusal" in result) {
    assert.fail(`unexpected refusal: ${result.refusal}`);
  }
  assert.deepEqual(calls, [{ input: "people", previousNameKey: "v2:Users" }]);
});

test("renameTarget selects an ended-lifetime-shaped declaration and forwards its nameKey", () => {
  // An ended lifetime (dropped or renamed away) drops `kind` and `subject` but keeps its `nameKey` in the
  // existing SchemaDeclaration shape, so it still supplies the context like a live declaration does.
  const ended = declaration("users", "users", { scope: "main", text: "users" });
  assert.equal(ended.kind, undefined);
  assert.equal(ended.subject, undefined);
  const { calls, service } = recording({ nameKey: "people", text: "people" });
  const result = renameTarget(service, [{ declarations: [ended] }], "users", "people");
  if ("refusal" in result) {
    assert.fail(`unexpected refusal: ${result.refusal}`);
  }
  assert.equal(result.declaration, ended);
  assert.deepEqual(calls, [{ input: "people", previousNameKey: "users" }]);
});

test("renameTarget selects the declaration and yields an undefined target for an empty prepare input", () => {
  // A prepare with no new name yet passes the empty input; the declaration is still selected and the name
  // read with its key, and the caller (not the seam) decides the empty target is not a refusal.
  const { calls, service } = recording(undefined);
  const result = renameTarget(
    service,
    [{ declarations: [declaration("users", "users")] }],
    "users",
    "",
  );
  if ("refusal" in result) {
    assert.fail(`unexpected refusal: ${result.refusal}`);
  }
  assert.equal(result.declaration.key, "users");
  assert.equal(result.target, undefined);
  assert.deepEqual(calls, [{ input: "", previousNameKey: "users" }]);
});
