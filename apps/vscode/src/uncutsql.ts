import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import * as vscode from "vscode";

import * as bundledCli from "@uncutsql/cli";
// Read at build time: the bundled version is the one the extension ships and calls the API of.
import cliPackage from "@uncutsql/cli/package.json" with { type: "json" };

/**
 * An UncutSQL installation: the `@uncutsql/cli` public API is the only contract between the
 * extension and UncutSQL (ADR 0044, Decision 4). Core functions come from its re-exports and
 * Effects run with its `runPromise`, so cli, core and effect versions never mix.
 */
export type UncutSQL = typeof import("@uncutsql/cli");

const bundled: UncutSQL = bundledCli;
const bundledVersion: string = cliPackage.version;

const parse = (version: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);

/**
 * The `@uncutsql/cli` versions whose API the extension calls: the bundled version's caret range.
 * Same major, and for 0.x the same minor, and not lower than the bundled version.
 */
// fallow-ignore-next-line unused-export
export const supportedRange = `^${bundledVersion}`;

/** Whether `version` satisfies `supportedRange`; a prerelease never does. */
function inSupportedRange(version: string): boolean {
  const found = parse(version);
  const base = parse(bundledVersion);
  if (!found || !base || found[0] !== base[0] || (base[0] === 0 && found[1] !== base[1])) {
    return false;
  }
  return found[0] === 0
    ? found[2]! >= base[2]!
    : found[1]! > base[1]! || (found[1] === base[1] && found[2]! >= base[2]!);
}

type Loaded =
  | { readonly installation: UncutSQL; readonly version: string }
  | { readonly problem: string };

// Workspace installations by resolved package directory, like language services by configuration.
const loaded = new Map<string, Promise<Loaded>>();
const refused = new Set<string>();
/** Every refusal message shown, for the extension-host tests. */
const refusals: string[] = [];

async function load(directory: string): Promise<Loaded> {
  let version: string | undefined;
  try {
    const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    version = String(manifest.version);
    if (!inSupportedRange(version)) {
      return {
        problem: `The workspace's @uncutsql/cli ${version} (${directory}) is outside the supported range ${supportedRange}; using the bundled version ${bundledVersion}.`,
      };
    }
    const root = manifest.exports?.["."];
    const entry = typeof root === "string" ? root : (root?.import ?? root?.default);
    if (typeof entry !== "string") {
      return unloadable(directory, version, "package.json has no exports entry");
    }
    const module = await import(pathToFileURL(resolve(directory, entry)).href);
    return { installation: module as UncutSQL, version };
  } catch (error) {
    return unloadable(directory, version, error instanceof Error ? error.message : String(error));
  }
}

function unloadable(directory: string, version: string | undefined, message: string): Loaded {
  return {
    problem: `The workspace's @uncutsql/cli${version ? ` ${version}` : ""} (${directory}) could not be loaded: ${message}; using the bundled version ${bundledVersion}.`,
  };
}

function loadOnce(directory: string) {
  let found = loaded.get(directory);
  if (!found) {
    found = load(directory);
    loaded.set(directory, found);
  }
  return found;
}

let state: { readonly context: vscode.ExtensionContext; readonly onChange: () => void } | undefined;

/** Gives the module the workspace state and what to run when the selected version changes. */
export function configure(context: vscode.ExtensionContext, onChange: () => void) {
  state = { context, onChange };
}

const ACCEPTED = "uncutsql.acceptedSdk";
const PROMPTED = "uncutsql.sdkPrompted";

const folderOf = (directory: string) =>
  vscode.workspace.getWorkspaceFolder(vscode.Uri.file(directory));

const sdkSetting = (folder: vscode.WorkspaceFolder) => {
  const found = vscode.workspace.getConfiguration("uncutsql", folder.uri).inspect<string>("sdk");
  return found?.workspaceFolderValue ?? found?.workspaceValue;
};

const accepted = () => state?.context.workspaceState.get<Record<string, string>>(ACCEPTED) ?? {};

/** The package directory `uncutsql.sdk` selects for `folder`, only while it is accepted. */
function chosenDirectory(folder: vscode.WorkspaceFolder): string | undefined {
  const value = sdkSetting(folder);
  return value && accepted()[folder.uri.fsPath] === value
    ? resolve(folder.uri.fsPath, value)
    : undefined;
}

/** The installation that serves the configuration in `directory`: the accepted workspace one or the bundled copy. */
export async function installationFor(directory: string): Promise<UncutSQL> {
  const folder = folderOf(directory);
  const chosen = folder && chosenDirectory(folder);
  if (!chosen) {
    return bundled;
  }
  const found = await loadOnce(chosen);
  if ("installation" in found) {
    return found.installation;
  }
  if (!refused.has(chosen)) {
    refused.add(chosen);
    refusals.push(found.problem);
    void vscode.window.showWarningMessage(found.problem);
  }
  return bundled;
}

/**
 * The `@uncutsql/cli` package directory and version the workspace installs for `directory`. The
 * directory is the first `node_modules/@uncutsql/cli` found walking up, as Node looks it up, but
 * not resolved to its real path: under pnpm that path names one version and disappears on upgrade,
 * while `node_modules/@uncutsql/cli` stays, as `typescript.tsdk` points at `node_modules/typescript/lib`.
 */
async function workspaceInstall(directory: string) {
  for (let current = resolve(directory); ; current = dirname(current)) {
    const packageDirectory = join(current, "node_modules", "@uncutsql", "cli");
    try {
      const manifest = await readFile(join(packageDirectory, "package.json"), "utf8");
      return { directory: packageDirectory, version: String(JSON.parse(manifest).version) };
    } catch {
      if (dirname(current) === current) {
        return undefined;
      }
    }
  }
}

interface VersionInfo {
  readonly kind: "bundled" | "workspace";
  /** The workspace version when the bundled copy is in use and the workspace installs another one. */
  readonly mismatch: string | undefined;
  readonly version: string;
}

/** Which installation serves the configuration in `directory`, for the Version item. */
export async function versionOf(directory: string): Promise<VersionInfo> {
  const folder = folderOf(directory);
  const chosen = folder && chosenDirectory(folder);
  if (chosen) {
    const found = await loadOnce(chosen);
    if ("installation" in found) {
      return { kind: "workspace", mismatch: undefined, version: found.version };
    }
  }
  const installed = await workspaceInstall(directory);
  return {
    kind: "bundled",
    mismatch: installed && installed.version !== bundledVersion ? installed.version : undefined,
    version: bundledVersion,
  };
}

/** Runs the selection: records the acceptance and writes `uncutsql.sdk`, or removes the setting. */
async function choose(directory: string, choice: "bundled" | "workspace") {
  const folder = folderOf(directory);
  if (!folder || !state) {
    return;
  }
  const settings = vscode.workspace.getConfiguration("uncutsql", folder.uri);
  if (choice === "bundled") {
    await settings.update("sdk", undefined, vscode.ConfigurationTarget.WorkspaceFolder);
  } else {
    const installed = await workspaceInstall(directory);
    if (!installed) {
      void vscode.window.showWarningMessage("The workspace does not install @uncutsql/cli.");
      return;
    }
    const value = relative(folder.uri.fsPath, installed.directory) || ".";
    await state.context.workspaceState.update(ACCEPTED, {
      ...accepted(),
      [folder.uri.fsPath]: value,
    });
    await settings.update("sdk", value, vscode.ConfigurationTarget.WorkspaceFolder);
  }
  state.onChange();
}

/**
 * _UncutSQL: Select Version_ for the configuration in `directory`. A `choice` skips the quick pick.
 */
export async function selectVersion(
  directory: string | undefined,
  choice?: "bundled" | "workspace",
) {
  if (!directory) {
    void vscode.window.showWarningMessage("Open an UncutSQL schema document to select a version.");
    return;
  }
  let picked = choice;
  if (!picked) {
    const installed = await workspaceInstall(directory);
    const items: (vscode.QuickPickItem & { choice: "bundled" | "workspace" })[] = [
      { choice: "bundled", description: bundledVersion, label: "Use Bundled Version" },
    ];
    if (installed) {
      items.push({
        choice: "workspace",
        description: installed.version,
        label: "Use Workspace Version",
      });
    }
    picked = (await vscode.window.showQuickPick(items, { placeHolder: "Select UncutSQL version" }))
      ?.choice;
  }
  if (picked) {
    await choose(directory, picked);
  }
}

/** Offers the workspace version once per workspace, when it differs and `uncutsql.sdk` is unset. */
export async function offerWorkspaceVersion(directory: string) {
  const folder = folderOf(directory);
  if (!state || !folder || sdkSetting(folder) || state.context.workspaceState.get(PROMPTED)) {
    return;
  }
  const installed = await workspaceInstall(directory);
  if (!installed || installed.version === bundledVersion) {
    return;
  }
  await state.context.workspaceState.update(PROMPTED, true);
  const action = "Use Workspace Version";
  const answer = await vscode.window.showInformationMessage(
    `This workspace installs @uncutsql/cli ${installed.version}; the extension bundles ${bundledVersion}.`,
    action,
  );
  if (answer === action) {
    await selectVersion(directory, "workspace");
  }
}

/** The refusal messages shown so far; for the extension-host tests only. */
export const shownRefusals = () => [...refusals];
