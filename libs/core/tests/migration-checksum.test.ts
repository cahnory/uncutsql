import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { hashMigrationPair } from "@uncutsql/core";

test("hashMigrationPair matches the pair vectors and preserves down line endings", () => {
  const up = "SELECT 1;\n";
  const down = "-- uncutsql-down unavailable: Example.";
  assert.equal(
    hashMigrationPair(up, `${down}\n`),
    "1f4d353ce45ced889105879bb0a41c4eeef3f98d86f94a2c3b1a5259ceba8fd3",
  );
  assert.equal(
    hashMigrationPair(up, `${down}\r\n`),
    "2404b18839029c1ade355c66df74260d4210433b21404df59e4461c69277bc5e",
  );
});

test("hashMigrationPair encodes strings as UTF-8 and includes a BOM", () => {
  const text = "\uFEFFé雪";
  const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0xc3, 0xa9, 0xe9, 0x9b, 0xaa);
  const digest = hashMigrationPair(text, "down");
  assert.equal(digest, hashMigrationPair(bytes, "down"));
  assert.equal(digest, hashMigrationPair(bytes, new TextEncoder().encode("down")));
  assert.notEqual(digest, hashMigrationPair(text.slice(1), "down"));
  assert.notEqual(digest, hashMigrationPair("down", text));
});

test("hashMigrationPair hashes byte views verbatim across SHA-256 padding boundaries", () => {
  const bytes = Uint8Array.from({ length: 1026 }, (_, index) => index % 256);
  const down = bytes.subarray(512, 769);
  for (const length of [0, 55, 56, 63, 64, 65, 1024]) {
    const up = bytes.subarray(1, 1 + length);
    const expected = createHash("sha256")
      .update("uncutsql-migration-pair-v1\0", "ascii")
      .update(createHash("sha256").update(up).digest())
      .update(createHash("sha256").update(down).digest())
      .digest("hex");
    assert.equal(hashMigrationPair(up, down), expected, `up length ${length}`);
  }
});
