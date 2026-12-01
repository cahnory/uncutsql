// Messages of a failed write batch (ADR 0016 Decisions 3 and 5), from D1's own messages.
import assert from "node:assert/strict";
import { test } from "node:test";

import { batchFailure } from "../src/executor.ts";

const cases = [
  [
    "D1_ERROR: CHECK constraint failed: uncutsql_history_tip_moved: SQLITE_CONSTRAINT",
    /^Migration 3 was not applied: the migration history changed after it was read .* Run the command again\.$/,
  ],
  [
    "CHECK constraint failed: uncutsql_foreign_key_violations",
    /^Migration 3 was not applied: it produced foreign-key violations/,
  ],
  ["FOREIGN KEY constraint failed: SQLITE_CONSTRAINT", /foreign-key violations/],
  [
    "string or blob too big: SQLITE_TOOBIG",
    /D1's size limits \(2 MB per row, 100,000 bytes per statement\): string or blob too big: SQLITE_TOOBIG\. Split the migration/,
  ],
  [
    "D1 DB storage operation exceeded timeout which caused object to be reset.",
    /30-second request limit: D1 DB storage operation exceeded timeout.*\. Split the migration into smaller ones\.$/,
  ],
  [
    "not authorized to use function: sqlite_version: SQLITE_AUTH",
    /D1 refused an operation or function: not authorized to use function: sqlite_version: SQLITE_AUTH\. Replace the function/,
  ],
  [
    "no such table: x: SQLITE_ERROR",
    /^Migration 3 was not applied: no such table: x: SQLITE_ERROR$/,
  ],
] as const;

for (const [cause, expected] of cases) {
  test(`a batch failing with "${cause}" is reported with the migration ID and a remedy`, () => {
    assert.match(batchFailure(3, cause), expected);
  });
}
