import assert from "node:assert/strict";
import { test } from "node:test";

import { Result } from "effect";

import {
  canonicalCharset,
  canonicalCollation,
  collationCharsets,
  defaultCollations,
  resolveCharsetPair,
} from "../src/model/charsets.ts";

const resolve = (declared: { charset?: string; collation?: string }) => {
  const result = resolveCharsetPair(declared);
  assert.ok(
    Result.isSuccess(result),
    `${JSON.stringify(declared)}: ${String(Result.isFailure(result) && result.failure.message)}`,
  );
  return result.success;
};

const diagnostic = (declared: { charset?: string; collation?: string }): string => {
  const result = resolveCharsetPair(declared);
  assert.ok(Result.isFailure(result), `${JSON.stringify(declared)} should be a diagnostic`);
  return result.failure.message;
};

test("names are lower-cased and utf8 maps to utf8mb3", () => {
  assert.equal(canonicalCharset("UTF8MB4"), "utf8mb4");
  assert.equal(canonicalCharset("utf8"), "utf8mb3");
  assert.equal(canonicalCharset("UTF8"), "utf8mb3");
  assert.equal(canonicalCollation("UTF8_General_CI"), "utf8mb3_general_ci");
  assert.equal(canonicalCollation("utf8mb4_bin"), "utf8mb4_bin");
  assert.deepEqual(resolve({ charset: "utf8", collation: "utf8_unicode_ci" }), {
    charset: "utf8mb3",
    collation: "utf8mb3_unicode_ci",
  });
});

test("a charset alone implies its default collation", () => {
  assert.deepEqual(resolve({ charset: "utf8mb4" }), {
    charset: "utf8mb4",
    collation: "utf8mb4_0900_ai_ci",
  });
  assert.deepEqual(resolve({ charset: "utf8" }), {
    charset: "utf8mb3",
    collation: "utf8mb3_general_ci",
  });
  assert.deepEqual(resolve({ charset: "Latin1" }), {
    charset: "latin1",
    collation: "latin1_swedish_ci",
  });
  assert.deepEqual(resolve({ charset: "ascii" }), {
    charset: "ascii",
    collation: "ascii_general_ci",
  });
  assert.equal(resolve({}), undefined);
});

test("a collation alone implies its charset", () => {
  assert.deepEqual(resolve({ collation: "utf8mb4_unicode_ci" }), {
    charset: "utf8mb4",
    collation: "utf8mb4_unicode_ci",
  });
  assert.deepEqual(resolve({ collation: "utf8_bin" }), {
    charset: "utf8mb3",
    collation: "utf8mb3_bin",
  });
  assert.deepEqual(resolve({ collation: "ASCII_BIN" }), {
    charset: "ascii",
    collation: "ascii_bin",
  });
});

test("the table maps every default collation to its own charset", () => {
  for (const [charset, collation] of Object.entries(defaultCollations)) {
    assert.equal(collationCharsets[collation], charset);
  }
  for (const [collation, charset] of Object.entries(collationCharsets)) {
    assert.ok(collation.startsWith(`${charset}_`), collation);
  }
  assert.equal(collationCharsets["utf8mb4_ja_0900_as_cs_ks"], "utf8mb4");
  assert.equal(collationCharsets["utf8mb3_tolower_ci"], "utf8mb3");
});

test("CHARACTER SET binary, unknown names and mismatches are diagnostics", () => {
  assert.match(diagnostic({ charset: "binary" }), /use BINARY, VARBINARY or BLOB/);
  assert.match(diagnostic({ charset: "BINARY" }), /use BINARY, VARBINARY or BLOB/);
  assert.match(diagnostic({ collation: "binary" }), /use BINARY, VARBINARY or BLOB/);
  assert.match(diagnostic({ charset: "utf16" }), /unsupported charset utf16/);
  assert.match(
    diagnostic({ charset: "utf16", collation: "utf8mb4_bin" }),
    /unsupported charset utf16/,
  );
  assert.match(diagnostic({ collation: "utf16_bin" }), /unknown collation utf16_bin/);
  assert.match(
    diagnostic({ charset: "latin1", collation: "utf8mb4_bin" }),
    /COLLATION 'utf8mb4_bin' is not valid for CHARACTER SET 'latin1'/,
  );
  assert.match(
    diagnostic({ charset: "utf8mb4", collation: "utf8_bin" }),
    /COLLATION 'utf8mb3_bin' is not valid for CHARACTER SET 'utf8mb4'/,
  );
});
