import assert from "node:assert/strict";
import { test } from "node:test";

import * as cli from "@uncutsql/cli";

import {
  configCapabilityProblem,
  createInstallationFallback,
  loadedModule,
  unloadable,
  versionOfLoad,
} from "../src/installation.ts";
import type { InstallationFallback, Loaded } from "../src/installation.ts";
import type { UncutSQL } from "../src/uncutsql.ts";

// These tests execute the exact helper flow uncutsql.ts wires into load(), installationFor() and
// versionOf(): an API-less old workspace stand-in must be refused before any configuration API is
// called on it, warned about once per directory, and reported as bundled by the Version item.

const bundledVersion = "0.18.0";

/** An old workspace module stand-in: it has the old configuration API but no capability marker. */
const oldStandIn = () => {
  const calls: string[] = [];
  const module = {
    resolveConfig: () => {
      calls.push("resolveConfig");
    },
    resolveStructuralConfig: () => {
      calls.push("resolveStructuralConfig");
    },
    runPromise: (effect: unknown) => {
      calls.push("runPromise");
      return Promise.resolve(effect);
    },
  };
  return { calls, module };
};

const problemOf = (found: Loaded): string => {
  if (!("problem" in found)) {
    assert.fail("expected a refusal problem");
  }
  return found.problem;
};

test("the bundled installation declares the capability the gate requires", () => {
  assert.equal(cli.configValidationCapability, 1);
  assert.equal(typeof cli.resolveStructuralConfig, "function");
  assert.equal(configCapabilityProblem(cli), undefined);
});

test("loadedModule refuses an API-less old module before any configuration API call", () => {
  // The capability decision never looks at a configuration list, so the refusal holds whatever
  // the project holds — including an absent list. loadedModule takes no list at all.
  const { calls, module } = oldStandIn();
  const found = loadedModule(module, "/workspace", "0.18.1", bundledVersion);
  const problem = problemOf(found);
  assert.match(problem, /no config validation capability/);
  assert.match(problem, /0\.18\.1/);
  assert.match(problem, /\/workspace/);
  assert.match(problem, /bundled version 0\.18\.0/);
  assert.deepEqual(calls, []);
  // A resolveStructuralConfig lookalike without the marker is still refused, atomically.
  assert.match(
    configCapabilityProblem({ resolveStructuralConfig: () => null }) ?? "",
    /capability/,
  );
  assert.match(configCapabilityProblem(null) ?? "", /capability/);
  assert.match(configCapabilityProblem({}) ?? "", /capability/);
});

test("loadedModule passes a capable module through as the installation", () => {
  const capable = { configValidationCapability: 1, resolveStructuralConfig: () => null };
  const found = loadedModule(capable, "/workspace", "0.18.1", bundledVersion);
  if (!("installation" in found)) {
    assert.fail("expected the module to load");
  }
  assert.equal(found.installation, capable as unknown as UncutSQL);
  assert.equal(found.version, "0.18.1");
});

test("unloadable formats the refusal message with and without a version", () => {
  assert.equal(
    problemOf(unloadable("/w", "0.18.1", "reason", bundledVersion)),
    "The workspace's @uncutsql/cli 0.18.1 (/w) could not be loaded: reason; using the bundled version 0.18.0.",
  );
  assert.equal(
    problemOf(unloadable("/w", undefined, "reason", bundledVersion)),
    "The workspace's @uncutsql/cli (/w) could not be loaded: reason; using the bundled version 0.18.0.",
  );
});

test("the fallback warns once per refused directory and returns the bundled installation", () => {
  const warnings: string[] = [];
  const bundled = { name: "bundled" } as unknown as UncutSQL;
  const fallback: InstallationFallback = createInstallationFallback(bundled, (problem) =>
    warnings.push(problem),
  );
  const { calls, module } = oldStandIn();
  const refused = loadedModule(module, "/workspace/a", "0.18.1", bundledVersion);
  const problem = problemOf(refused);
  // Repeated asks for the same directory warn exactly once and keep returning the bundled copy.
  assert.equal(fallback.installationFor(refused, "/workspace/a"), bundled);
  assert.equal(fallback.installationFor(refused, "/workspace/a"), bundled);
  assert.equal(fallback.installationFor(refused, "/workspace/a"), bundled);
  assert.deepEqual(warnings, [problem]);
  assert.deepEqual(fallback.refusals(), [problem]);
  assert.deepEqual(calls, []);
  // A second refused directory warns once more.
  const other = loadedModule(module, "/workspace/b", "0.18.1", bundledVersion);
  assert.equal(fallback.installationFor(other, "/workspace/b"), bundled);
  assert.equal(fallback.installationFor(other, "/workspace/b"), bundled);
  assert.equal(warnings.length, 2);
  assert.equal(fallback.refusals().length, 2);
  // A loaded workspace module is returned as-is, without any warning.
  const capable = { configValidationCapability: 1, resolveStructuralConfig: () => null };
  const loaded = loadedModule(capable, "/workspace/c", "0.18.1", bundledVersion);
  assert.equal(fallback.installationFor(loaded, "/workspace/c"), capable as unknown as UncutSQL);
  assert.equal(warnings.length, 2);
});

test("versionOfLoad reports bundled for a refused in-range module, consistently with the fallback", () => {
  // 0.18.1 satisfies the extension's ^0.18.0 range but the stand-in declares no capability: the
  // same load result installationFor refuses must report the bundled version, with the mismatch.
  const { module } = oldStandIn();
  const refused = loadedModule(module, "/workspace", "0.18.1", bundledVersion);
  assert.deepEqual(versionOfLoad(refused, { version: "0.18.1" }, bundledVersion), {
    kind: "bundled",
    mismatch: "0.18.1",
    version: bundledVersion,
  });
  // Controls: a loaded workspace module reports workspace; no mismatch when versions agree; no
  // install found on disk means no mismatch either.
  const capable = { configValidationCapability: 1, resolveStructuralConfig: () => null };
  const loaded = loadedModule(capable, "/workspace", "0.18.1", bundledVersion);
  assert.deepEqual(versionOfLoad(loaded, { version: "0.18.1" }, bundledVersion), {
    kind: "workspace",
    mismatch: undefined,
    version: "0.18.1",
  });
  assert.deepEqual(versionOfLoad(refused, { version: bundledVersion }, bundledVersion), {
    kind: "bundled",
    mismatch: undefined,
    version: bundledVersion,
  });
  assert.deepEqual(versionOfLoad(refused, undefined, bundledVersion), {
    kind: "bundled",
    mismatch: undefined,
    version: bundledVersion,
  });
  assert.deepEqual(versionOfLoad(undefined, { version: "0.18.1" }, bundledVersion), {
    kind: "bundled",
    mismatch: "0.18.1",
    version: bundledVersion,
  });
});
