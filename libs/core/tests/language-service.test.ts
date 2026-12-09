import assert from "node:assert/strict";
import { test } from "node:test";

import {
  completionCandidates,
  declarationAt,
  definitions,
  referenceAt,
  referencesTo,
  renameSiteAt,
  renameSpans,
} from "../src/index.ts";
import type {
  SchemaAnalysis,
  SchemaCompletion,
  SchemaDeclaration,
  SchemaReference,
} from "../src/index.ts";
import { nameSpan } from "../src/language-service.ts";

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

const span = { end: 0, start: 0 };
const completionSite = (
  expected: SchemaCompletion["expected"],
  scope: string,
  qualify?: boolean,
): SchemaCompletion => ({ expected, scope, span, ...(qualify ? { qualify } : {}) });
const declare = (
  declaration: Omit<SchemaDeclaration, "selection"> & {
    readonly selection?: SchemaDeclaration["selection"];
  },
): SchemaDeclaration => ({ selection: span, ...declaration });

test("completionCandidates lists tables of the completion scope with their text", () => {
  const candidates = completionCandidates(completionSite("table", "public"), [
    {
      declarations: [
        declare({ key: "public.users", kind: "table", scope: "public", text: "users" }),
        declare({
          key: "app.orders",
          kind: "table",
          qualifiedText: "app.orders",
          scope: "app",
          text: "orders",
        }),
        declare({ key: 'public."Odd"', kind: "table", scope: "public", text: '"Odd"' }),
      ],
    },
  ]);
  assert.deepEqual(candidates, [
    { key: "public.users", kind: "table", source: 0, text: "users" },
    { key: 'public."Odd"', kind: "table", source: 0, text: '"Odd"' },
  ]);
});

test("completionCandidates excludes other-scope tables without qualify", () => {
  const analyses = [
    {
      declarations: [
        declare({
          key: "app.orders",
          kind: "table",
          qualifiedText: "app.orders",
          scope: "app",
          text: "orders",
        }),
      ],
    },
  ];
  assert.deepEqual(completionCandidates(completionSite("table", "public"), analyses), []);
});

test("completionCandidates inserts qualifiedText for other-scope tables under qualify", () => {
  const candidates = completionCandidates(completionSite("table", "public", true), [
    {
      declarations: [
        declare({
          key: "public.users",
          kind: "table",
          qualifiedText: "public.users",
          scope: "public",
          text: "users",
        }),
        declare({
          key: "app.orders",
          kind: "table",
          qualifiedText: "app.orders",
          scope: "app",
          text: "orders",
        }),
        declare({ key: "app.legacy", kind: "table", scope: "app", text: "legacy" }),
      ],
    },
  ]);
  assert.deepEqual(candidates, [
    { key: "public.users", kind: "table", source: 0, text: "users" },
    { key: "app.orders", kind: "table", source: 0, text: "app.orders" },
  ]);
});

test("completionCandidates scopes columns by the table key and never qualifies them", () => {
  const analyses = [
    {
      declarations: [
        declare({ key: "MAIN.A.ID", kind: "column", scope: "MAIN.A", text: "id" }),
        declare({ key: "MAIN.B.ID", kind: "column", scope: "MAIN.B", text: "id" }),
        declare({ key: "MAIN.A", kind: "table", scope: "MAIN", text: "a" }),
      ],
    },
  ];
  assert.deepEqual(completionCandidates(completionSite("column", "MAIN.A", true), analyses), [
    { key: "MAIN.A.ID", kind: "column", source: 0, text: "id" },
  ]);
});

test("completionCandidates ignores declarations without kind or text", () => {
  const analyses = [
    {
      declarations: [
        declare({ key: "public.plain", scope: "public", text: "plain" }),
        declare({ key: "public.untexted", kind: "table", scope: "public" }),
        declare({ key: "public.kept", kind: "table", scope: "public", text: "kept" }),
      ],
    },
  ];
  assert.deepEqual(completionCandidates(completionSite("table", "public"), analyses), [
    { key: "public.kept", kind: "table", source: 0, text: "kept" },
  ]);
});

test("completionCandidates never offers function declarations", () => {
  const analyses = [
    {
      declarations: [
        declare({ key: "public.touch()", kind: "function", scope: "public", text: "touch" }),
        declare({
          key: "public.touch",
          kind: "function",
          qualifiedText: "public.touch",
          scope: "public",
          text: "touch",
        }),
      ],
    },
  ];
  assert.deepEqual(completionCandidates(completionSite("table", "public", true), analyses), []);
  assert.deepEqual(completionCandidates(completionSite("column", "public", true), analyses), []);
});

test("completionCandidates keeps the first analysis for a duplicate key and reports its source", () => {
  const analyses = [
    {
      declarations: [
        declare({ key: "public.other", kind: "table", scope: "public", text: "other" }),
      ],
    },
    {
      declarations: [
        declare({ key: "public.users", kind: "table", scope: "public", text: "users-first" }),
        declare({ key: "public.users", kind: "table", scope: "public", text: "users-second" }),
      ],
    },
    {
      declarations: [
        declare({ key: "public.users", kind: "table", scope: "public", text: "users-third" }),
      ],
    },
  ];
  assert.deepEqual(completionCandidates(completionSite("table", "public"), analyses), [
    { key: "public.other", kind: "table", source: 0, text: "other" },
    { key: "public.users", kind: "table", source: 1, text: "users-first" },
  ]);
});

test("completionCandidates compares scopes and keys exactly", () => {
  const analyses = [
    {
      declarations: [
        declare({ key: "Public.users", kind: "table", scope: "Public", text: "users" }),
      ],
    },
  ];
  assert.deepEqual(completionCandidates(completionSite("table", "public"), analyses), []);
});
