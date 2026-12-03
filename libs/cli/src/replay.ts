import type { ReplayOptions } from "@uncutsql/core";

import type { SchemaLock } from "./lock.ts";

/** What `adopt` and `compact` hand the driver, whatever the target migration. */
export const replayOptions = (
  lock: SchemaLock,
  replayDatabase: string | undefined,
): ReplayOptions => ({
  ...(lock.database.externals && { externals: lock.database.externals }),
  ...(replayDatabase !== undefined && { replayDatabase }),
});
