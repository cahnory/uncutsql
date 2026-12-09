// A test-only SQLite dialect whose fit guard hook answers `Guard` (ADR 0049 Decision 4): finalize
// refuses the answer, since fit guards are not written yet.
import type { Dialect } from "@uncutsql/core";

// The CLI loads dialects by URL: it has no package dependency on any of them.
const { dialect: sqlite } = (await import(
  new URL("../../../sqlite/src/index.ts", import.meta.url).href
)) as { dialect: Dialect<unknown, unknown> };

export const dialect = {
  ...sqlite,
  fitGuard: () => ({ _tag: "Guard" as const, statements: ["SELECT 1;"] }),
};
