import assert from "node:assert/strict";
import { test } from "node:test";

import { formatExtractOmissions, sortExtractOmissions } from "@uncutsql/core";

import type { Refusal } from "../src/inspect.ts";
import { dependentUnits, omissionOfRefusal } from "../src/omissions.ts";

const refusal = (name: string, unit?: string, more: Partial<Refusal> = {}): Refusal => ({
  category: "unsupported",
  kind: "partitioned table",
  name,
  ...(unit === undefined ? {} : { unit }),
  ...more,
});

const units = new Map(
  ["b", "c", "d", "e"].map((id) => [id, { kind: "table", name: `public.${id}` }]),
);

const edge = (dependent: string, referenced: string) => ({ dependent, referenced });

test("dependents are transitive and name a nearest omitted object", () => {
  const found = dependentUnits([refusal("public.a", "a")], units, [
    edge("c", "b"),
    edge("b", "a"),
    edge("d", "c"),
    edge("d", "a"),
    edge("a", "d"),
    // Not a managed unit, so neither omitted nor followed.
    edge("x", "a"),
    edge("e", "x"),
  ]);
  assert.deepEqual(formatExtractOmissions([...found.values()]), [
    "dependent table public.b (depends on partitioned table public.a)",
    "dependent table public.c (depends on table public.b)",
    "dependent table public.d (depends on partitioned table public.a)",
  ]);
});

test("a refused unit is not a dependent, and a refusal without a unit has none", () => {
  assert.equal(
    dependentUnits([refusal("public.a", "a"), refusal("public.b", "b")], units, [edge("b", "a")])
      .size,
    0,
  );
  assert.equal(dependentUnits([refusal("public.a")], units, [edge("b", "a")]).size, 0);
});

test("the detail of two nearest omissions is the first by name", () => {
  const found = dependentUnits([refusal("public.z", "z"), refusal("public.a", "a")], units, [
    edge("b", "z"),
    edge("b", "a"),
  ]);
  assert.equal(found.get("b")?.detail, "partitioned table public.a");
});

test("omissions are ordered by category, then by name in code-point order", () => {
  const omitted = sortExtractOmissions([
    { category: "dependent", kind: "table", name: "public.a" },
    omissionOfRefusal(
      refusal("public.a", undefined, { category: "unmanaged", kind: "row-level security" }),
    ),
    omissionOfRefusal(refusal("public.\u{10000}")),
    omissionOfRefusal(refusal("public.�")),
    omissionOfRefusal(refusal("public.Z", undefined, { suffix: "why" })),
  ]);
  assert.deepEqual(
    omitted.map(({ category, name }) => `${category} ${name}`),
    [
      "unsupported public.Z",
      "unsupported public.�",
      "unsupported public.\u{10000}",
      "unmanaged public.a",
      "dependent public.a",
    ],
  );
  assert.equal(omitted[0]?.detail, "why");
});
