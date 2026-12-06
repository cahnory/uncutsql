import * as bundledCli from "@uncutsql/cli";

/**
 * An UncutSQL installation: the `@uncutsql/cli` public API is the only contract between the
 * extension and UncutSQL (ADR 0044, Decision 4). Core functions come from its re-exports and
 * Effects run with its `runPromise`, so cli, core and effect versions never mix.
 */
export type UncutSQL = typeof import("@uncutsql/cli");

/** The copy bundled with the extension; the workspace-version work selects against it. */
// fallow-ignore-next-line unused-export
export const bundled: UncutSQL = bundledCli;

/** The installation that serves the configuration in `directory`; always the bundled copy for now. */
export function installationFor(_directory: string): UncutSQL {
  return bundled;
}
