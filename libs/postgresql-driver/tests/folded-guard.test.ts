// The script allowlist accepts every folded guard probe of ADR 0049 Decision 5 (DMG-16-1). The
// probes run in `libs/postgresql/tests/native/folded-guard.ts`.
import { test } from "node:test";

import { Effect } from "effect";

import { conversions, validated } from "@uncutsql/postgresql/conformance";

import { parseScript } from "../src/script.ts";

test("the script allowlist accepts the folded guard probes", () => {
  const folded = conversions((column) => `(${column}::text || 'x')::integer`);
  for (const migration of [...Object.values(folded), ...Object.values(validated)]) {
    Effect.runSync(parseScript(migration));
  }
});
