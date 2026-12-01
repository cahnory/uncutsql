import assert from "node:assert/strict";
import { test } from "node:test";

import {
  declarationAt,
  definitions,
  nameSpan,
  referenceAt,
  referencesTo,
  renameSiteAt,
  renameSpans,
} from "../src/index.ts";
import type { SchemaAnalysis, SchemaReference } from "../src/index.ts";

const analysis: SchemaAnalysis = {
  declarations: [
    { key: "users", selection: { end: 17, start: 12 } },
    { key: "orders", selection: { end: 40, start: 34 } },
    { key: "users", selection: { end: 60, start: 55 } },
  ],
  diagnostics: [],
  references: [
    { end: 10, key: "users", start: 5 },
    { end: 20, key: "users", start: 15 },
    { end: 30, key: "orders", start: 25 },
    { end: 26, key: "orders", start: 22 },
    { end: 50, key: "Users", start: 45 },
  ],
  symbols: [],
};

const reference = (index: number): SchemaReference => {
  const found = analysis.references[index];
  assert.ok(found, `reference ${index}`);
  return found;
};

test("referenceAt uses half-open spans", () => {
  assert.equal(referenceAt(analysis, 5), analysis.references[0]);
  assert.equal(referenceAt(analysis, 9), analysis.references[0]);
  assert.equal(referenceAt(analysis, 10), undefined);
  assert.equal(referenceAt(analysis, 4), undefined);
});

test("referenceAt returns the first reference when spans overlap", () => {
  // References 2 (25-30) and 3 (22-26) both contain offset 25; the earlier one wins.
  assert.equal(referenceAt(analysis, 25), analysis.references[2]);
  // Offset 23 lies only in reference 3's span.
  assert.equal(referenceAt(analysis, 23), analysis.references[3]);
});

test("referenceAt returns undefined when no reference covers the offset", () => {
  assert.equal(referenceAt(analysis, 0), undefined);
  assert.equal(referenceAt({ ...analysis, references: [] }, 5), undefined);
});

test("definitions returns every matching declaration in declaration order", () => {
  assert.deepEqual(definitions(reference(0), analysis), [
    { end: 17, start: 12 },
    { end: 60, start: 55 },
  ]);
});

test("definitions returns the selection of a single match", () => {
  assert.deepEqual(definitions(reference(2), analysis), [{ end: 40, start: 34 }]);
});

test("definitions returns an empty list when no declaration has the key", () => {
  assert.deepEqual(definitions({ end: 1, key: "missing", start: 0 }, analysis), []);
});

test("definitions compares keys exactly, so keys differing only in case do not match", () => {
  assert.deepEqual(definitions(reference(4), analysis), []);
});

test("declarationAt uses half-open selections", () => {
  assert.equal(declarationAt(analysis, 12), analysis.declarations[0]);
  assert.equal(declarationAt(analysis, 16), analysis.declarations[0]);
  assert.equal(declarationAt(analysis, 17), undefined);
  assert.equal(declarationAt(analysis, 11), undefined);
});

test("declarationAt returns the first declaration when selections overlap", () => {
  const overlapping: SchemaAnalysis = {
    ...analysis,
    declarations: [
      { key: "users", selection: { end: 20, start: 10 } },
      { key: "orders", selection: { end: 15, start: 12 } },
    ],
  };
  assert.equal(declarationAt(overlapping, 13), overlapping.declarations[0]);
});

test("declarationAt returns undefined when no declaration covers the offset", () => {
  assert.equal(declarationAt({ ...analysis, declarations: [] }, 12), undefined);
});

test("referencesTo lists the references with the key, and the declarations only when requested", () => {
  assert.deepEqual(referencesTo("users", analysis, false), [
    { end: 10, start: 5 },
    { end: 20, start: 15 },
  ]);
  assert.deepEqual(referencesTo("users", analysis, true), [
    { end: 10, start: 5 },
    { end: 20, start: 15 },
    { end: 17, start: 12 },
    { end: 60, start: 55 },
  ]);
  assert.deepEqual(referencesTo("Users", analysis, true), [{ end: 50, start: 45 }]);
  assert.deepEqual(referencesTo("missing", analysis, true), []);
});

const renameAnalysis: SchemaAnalysis = {
  declarations: [
    { key: "users", nameKey: "users", scope: "main", selection: { end: 17, start: 12 } },
    { key: "users.id", selection: { end: 22, start: 20 } },
  ],
  diagnostics: [],
  occurrences: [
    { end: 4, key: "users", start: 2 },
    { end: 65, key: "users", start: 60 },
  ],
  references: [
    // `main.users`: the qualifier is outside the name selection.
    { end: 40, key: "users", selection: { end: 40, start: 36 }, start: 30 },
    { end: 50, key: "users", start: 45 },
    { end: 70, key: "users.id", start: 68 },
  ],
  symbols: [],
};

const [qualifiedReference, plainReference] = renameAnalysis.references;
assert.ok(qualifiedReference && plainReference);

test("nameSpan returns the selection when present and the reference span otherwise", () => {
  assert.deepEqual(nameSpan(qualifiedReference), { end: 40, start: 36 });
  assert.deepEqual(nameSpan(plainReference), { end: 50, start: 45 });
});

test("renameSiteAt finds a declaration selection", () => {
  assert.deepEqual(renameSiteAt(renameAnalysis, 12), {
    key: "users",
    span: { end: 17, start: 12 },
  });
});

test("renameSiteAt finds a reference by its name span, not its qualifier", () => {
  assert.deepEqual(renameSiteAt(renameAnalysis, 37), {
    key: "users",
    span: { end: 40, start: 36 },
  });
  assert.equal(renameSiteAt(renameAnalysis, 31), undefined);
});

test("renameSiteAt finds a plain reference and an occurrence", () => {
  assert.deepEqual(renameSiteAt(renameAnalysis, 46), {
    key: "users",
    span: { end: 50, start: 45 },
  });
  assert.deepEqual(renameSiteAt(renameAnalysis, 61), {
    key: "users",
    span: { end: 65, start: 60 },
  });
  assert.deepEqual(renameSiteAt(renameAnalysis, 3), {
    key: "users",
    span: { end: 4, start: 2 },
  });
});

test("renameSiteAt returns undefined where no site is", () => {
  assert.equal(renameSiteAt(renameAnalysis, 0), undefined);
  assert.equal(renameSiteAt(renameAnalysis, 17), undefined);
});

test("renameSpans lists every site with the key in document order", () => {
  assert.deepEqual(renameSpans("users", renameAnalysis), [
    { end: 4, start: 2 },
    { end: 17, start: 12 },
    { end: 40, start: 36 },
    { end: 50, start: 45 },
    { end: 65, start: 60 },
  ]);
});

test("renameSpans compares keys exactly and returns an empty list for unknown keys", () => {
  assert.deepEqual(renameSpans("users.id", renameAnalysis), [
    { end: 22, start: 20 },
    { end: 70, start: 68 },
  ]);
  assert.deepEqual(renameSpans("Users", renameAnalysis), []);
  assert.deepEqual(renameSpans("missing", renameAnalysis), []);
});

test("existing helpers ignore occurrences and reference selections", () => {
  assert.equal(referenceAt(renameAnalysis, 3), undefined);
  assert.equal(referenceAt(renameAnalysis, 61), undefined);
  assert.equal(referenceAt(renameAnalysis, 31), qualifiedReference);
  assert.deepEqual(referencesTo("users", renameAnalysis, true), [
    { end: 40, start: 30 },
    { end: 50, start: 45 },
    { end: 17, start: 12 },
  ]);
  assert.deepEqual(definitions(qualifiedReference, renameAnalysis), [{ end: 17, start: 12 }]);
  assert.equal(declarationAt(renameAnalysis, 21), renameAnalysis.declarations[1]);
});
