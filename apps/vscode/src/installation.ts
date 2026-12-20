// Pure installation decisions for the extension host wiring in uncutsql.ts: the capability gate,
// the load result after the import and capability check, the one-warning-per-directory fallback,
// and the Version item decision. No vscode import: the extension-host tests and the pure tests
// exercise these exact helpers.

import type { UncutSQL } from "./uncutsql.ts";

/** The result of loading a workspace `@uncutsql/cli` installation. */
export type Loaded =
  | { readonly installation: UncutSQL; readonly version: string }
  | { readonly problem: string };

/** The Version status item's decision for a directory. */
export interface VersionInfo {
  readonly kind: "bundled" | "workspace";
  /** The workspace version when the bundled copy is in use and the workspace installs another one. */
  readonly mismatch: string | undefined;
  readonly version: string;
}

/** The problem message of a refused workspace installation, naming the bundled fallback. */
export const unloadable = (
  directory: string,
  version: string | undefined,
  message: string,
  bundledVersion: string,
): Loaded => ({
  problem: `The workspace's @uncutsql/cli${version ? ` ${version}` : ""} (${directory}) could not be loaded: ${message}; using the bundled version ${bundledVersion}.`,
});

const hasConfigValidationCapability = (module: unknown): boolean => {
  if (module === null || typeof module !== "object") {
    return false;
  }
  const candidate = module as Record<string, unknown>;
  return (
    candidate.configValidationCapability === 1 &&
    typeof candidate.resolveStructuralConfig === "function"
  );
};

/**
 * The capability decision: `undefined` when the module may serve as an installation, else the
 * reason it is refused. The marker atomically means structural resolution works
 * (`resolveStructuralConfig`), the default `resolveConfig` is validated, and `loadDialectModule`
 * has rules-aware managed-schema validation. An older module is refused here, before any
 * configuration API is called on it, whatever list the configuration holds — including an absent
 * one, since the decision never looks at a list.
 */
export const configCapabilityProblem = (module: unknown): string | undefined =>
  hasConfigValidationCapability(module)
    ? undefined
    : "the module declares no config validation capability (configValidationCapability 1 with a resolveStructuralConfig() function); its configuration API is older than the extension requires";

/**
 * The load result after the import and the capability check: the module as the installation when
 * it declares the capability, else the refusal problem. Import, manifest and range handling stay
 * with the caller (uncutsql.ts `load`).
 */
export const loadedModule = (
  module: unknown,
  directory: string,
  version: string,
  bundledVersion: string,
): Loaded => {
  const problem = configCapabilityProblem(module);
  return problem === undefined
    ? { installation: module as UncutSQL, version }
    : unloadable(directory, version, problem, bundledVersion);
};

/** The fallback wiring: one warning per refused directory, then the bundled installation. */
export interface InstallationFallback {
  /**
   * The installation for a load result: the loaded module's installation, or the bundled one after
   * reporting the problem — at most once per directory, however often the fallback is asked.
   */
  readonly installationFor: (found: Loaded, directory: string) => UncutSQL;
  /** The refusal messages shown so far, for the extension-host tests. */
  readonly refusals: () => readonly string[];
}

export const createInstallationFallback = (
  bundled: UncutSQL,
  warn: (problem: string) => void,
): InstallationFallback => {
  const refused = new Set<string>();
  const refusals: string[] = [];
  return {
    installationFor: (found, directory) => {
      if ("installation" in found) {
        return found.installation;
      }
      if (!refused.has(directory)) {
        refused.add(directory);
        refusals.push(found.problem);
        warn(found.problem);
      }
      return bundled;
    },
    refusals: () => [...refusals],
  };
};

/**
 * The Version item decision, from the same load result `installationFor` uses: a loaded workspace
 * module reports `workspace`; anything else — including an API-less in-range module refused by the
 * capability gate — reports `bundled`, with the mismatch when the workspace installs another
 * version. `installed` is the workspace install found on disk, when the caller looked it up.
 */
export const versionOfLoad = (
  found: Loaded | undefined,
  installed: { readonly version: string } | undefined,
  bundledVersion: string,
): VersionInfo => {
  if (found !== undefined && "installation" in found) {
    return { kind: "workspace", mismatch: undefined, version: found.version };
  }
  return {
    kind: "bundled",
    mismatch: installed && installed.version !== bundledVersion ? installed.version : undefined,
    version: bundledVersion,
  };
};
