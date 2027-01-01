import assert from "node:assert/strict";
import { test } from "node:test";

import type { LanguageService, SchemaAnalysis, SchemaName } from "../src/index.ts";

// Contract tests for LanguageService.name (ADR 0018 Decision 4) after the optional rename-context
// slice: the signature is `name(input, previousNameKey?)`. These prove the signature contract at its
// definition site. The PostgreSQL/SQLite compatibility files prove their real one-argument
// implementations behave unchanged, and the VS Code rename seam tests prove the production forwarding.
// Context-needing normalization behavior itself belongs to the later MySQL implementation slice, so no
// mock here claims it.

const analysis: SchemaAnalysis = { declarations: [], diagnostics: [], references: [], symbols: [] };

test("a one-argument name implementation stays valid and ignores the context", () => {
  // Assignable to the two-argument-optional contract; tsc checks this assignment.
  const service: LanguageService = {
    analyze: () => analysis,
    name: (input: string): SchemaName => ({ nameKey: input, text: input }),
  };
  // Existing one-argument call sites are unchanged.
  assert.deepEqual(service.name!("users"), { nameKey: "users", text: "users" });
  // The extension now forwards a context; a one-argument implementation ignores it (extra args drop).
  assert.deepEqual(service.name!("users", "previous"), { nameKey: "users", text: "users" });
  assert.deepEqual(service.name!("users", undefined), { nameKey: "users", text: "users" });
});

test("a two-argument name implementation receives the exact previousNameKey context", () => {
  const calls: (string | undefined)[] = [];
  const service: LanguageService = {
    analyze: () => analysis,
    name: (input, previousNameKey) => {
      calls.push(previousNameKey);
      return { nameKey: input, text: input };
    },
  };
  service.name!("users", "v2:Users");
  service.name!("users", "users");
  service.name!("users");
  assert.deepEqual(calls, ["v2:Users", "users", undefined]);
});
