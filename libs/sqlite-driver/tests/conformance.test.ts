// Native migration conformance of the SQLite executor (ADR 0008 Decision 3, check 4): every
// schema of `@uncutsql/sqlite/conformance` migrates up, tears down, re-applies and rolls back
// on a fresh database file. The executor refuses `:memory:`, so each check gets a temporary
// directory. SQLite needs no server: `skip` is always `false`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrationConformance } from "@uncutsql/conformance";
import type { NativeTargets } from "@uncutsql/conformance";
import { dialect, fromDatabaseSchema } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import { executor } from "../src/index.ts";

const targets: NativeTargets = {
  skip: false,
  withTarget: async (body) => {
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-conformance-"));
    try {
      return await body(join(directory, "app.sqlite"));
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
};

migrationConformance("SQLite", { dialect, executor, fromDatabaseSchema, schemas, targets });
