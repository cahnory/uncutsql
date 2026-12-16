import assert from "node:assert/strict";
import { test } from "node:test";

import {
  builtinCasts,
  builtinFunctions,
  builtinOperators,
  builtinTypes,
} from "../src/model/builtin-catalog.ts";

test("the generated catalog decodes", () => {
  const sum = builtinFunctions().filter(
    (fn) => fn.name === "sum" && fn.argumentTypes[0] === "int4",
  );
  assert.deepEqual(
    sum.map((fn) => [fn.kind, fn.result, fn.volatility, fn.setReturning]),
    [["aggregate", "int8", "immutable", false]],
  );
  const concat = builtinFunctions().find((fn) => fn.name === "concat_ws");
  assert.equal(concat?.variadic, "any");
  assert.ok(builtinFunctions().some((fn) => fn.kind === "window" && fn.name === "row_number"));
  assert.ok(builtinFunctions().some((fn) => fn.setReturning && fn.name === "generate_series"));
  assert.ok(builtinFunctions().some((fn) => fn.defaults > 0));
  assert.ok(builtinFunctions().some((fn) => fn.argumentNames.includes("delimiter")));
  const plus = builtinOperators().find(
    (op) => op.name === "+" && op.left === "int4" && op.right === "int4",
  );
  assert.equal(plus?.result, "int4");
  assert.ok(builtinOperators().some((op) => op.name === "-" && op.left === undefined));
  const cast = builtinCasts().find((c) => c.source === "int4" && c.target === "int8");
  assert.deepEqual([cast?.context, cast?.method], ["implicit", "function"]);
  const text = builtinTypes().find((type) => type.name === "text");
  assert.deepEqual(
    [text?.category, text?.preferred, text?.collatable, text?.array, text?.typtype],
    ["S", true, true, "_text", "b"],
  );
  assert.equal(builtinTypes().find((type) => type.name === "int4")?.collatable, false);
});
