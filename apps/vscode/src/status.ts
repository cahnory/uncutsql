import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

import * as vscode from "vscode";

import type { LoadedDialectModule, ResolvedConfig } from "@uncutsql/cli";
import { dialect as bundledDialect } from "@uncutsql/sqlite";
// Read at build time: the bundled dialect's version is the one the extension ships.
import bundledPackage from "@uncutsql/sqlite/package.json" with { type: "json" };

import { installationFor, versionOf } from "./uncutsql.ts";

/** What the extension knows about the project of a schema document (ADR 0044, Decision 3). */
export type Inspection =
  /** The configuration that owns the document failed to resolve. */
  | { readonly configError: string }
  | {
      readonly config: ResolvedConfig | undefined;
      /** Why the configured dialect did not load, when it did not. */
      readonly failure: string | undefined;
      /** The dialect module when it loaded; undefined without a dialect or when the import failed. */
      readonly module: LoadedDialectModule | undefined;
      /** Why the document, a migration down, is not analyzed (ADR 0046 Decision 6). */
      readonly skip?: string | undefined;
    };

interface ItemSnapshot {
  readonly command:
    | { readonly arguments: readonly unknown[]; readonly command: string }
    | undefined;
  readonly detail: string | undefined;
  readonly selector: readonly { language: string; pattern: string; scheme: string }[];
  readonly severity: "error" | "information" | "warning";
  readonly text: string;
}

const uncutSelector = { language: "sql", pattern: "**/*.uncut.sql", scheme: "file" };

/** The first `"mappers"` (JSON) or `mappers:` (JS/TS configuration) key of a configuration. */
const MAPPERS_KEY = /"mappers"|\bmappers\s*:/;

/**
 * The Project, Dialect and Mappers language status items. They match schema documents only:
 * `*.uncut.sql` files, each known configuration's single-file `schema` and the migration downs shown.
 */
export function createStatus(
  inspect: (doc: vscode.TextDocument) => Promise<Inspection | undefined>,
  isMigrationDown: (doc: vscode.TextDocument) => boolean,
) {
  const project = vscode.languages.createLanguageStatusItem("uncutsql.project", [uncutSelector]);
  const dialect = vscode.languages.createLanguageStatusItem("uncutsql.dialect", [uncutSelector]);
  const mappers = vscode.languages.createLanguageStatusItem("uncutsql.mappers", [uncutSelector]);
  const version = vscode.languages.createLanguageStatusItem("uncutsql.version", [uncutSelector]);
  project.name = "UncutSQL project";
  dialect.name = "UncutSQL dialect";
  mappers.name = "UncutSQL mappers";
  version.name = "UncutSQL version";
  const files = new Set<string>();
  let request = 0;

  const setSelector = () => {
    const selector = [
      uncutSelector,
      ...[...files].map((pattern) => ({ language: "sql", pattern, scheme: "file" })),
    ];
    project.selector = selector;
    dialect.selector = selector;
    mappers.selector = selector;
    version.selector = selector;
  };

  /** Records a configuration found for a document: its single-file schema becomes a match. */
  async function known(config: ResolvedConfig) {
    const schema = config.schema;
    if (!schema || schema.endsWith(".uncut.sql") || schema.endsWith(".down.sql")) {
      return;
    }
    if (
      files.has(schema) ||
      !(await stat(schema).then(
        (found) => found.isFile(),
        () => false,
      ))
    ) {
      return;
    }
    files.add(schema);
    setSelector();
  }

  /** A migration down of a configured project matches once it has been shown. */
  function matched(path: string) {
    if (!files.has(path)) {
      files.add(path);
      setSelector();
    }
  }

  const open = (path: string): vscode.Command => ({
    arguments: [vscode.Uri.file(path)],
    command: "vscode.open",
    title: "Open configuration",
  });

  function showProject(found: Inspection) {
    project.text = "UncutSQL";
    project.severity = vscode.LanguageStatusSeverity.Information;
    project.command = undefined;
    if ("configError" in found) {
      project.severity = vscode.LanguageStatusSeverity.Error;
      project.detail = found.configError;
      return;
    }
    const source = found.config?.source?.path;
    project.detail = source
      ? vscode.workspace.asRelativePath(vscode.Uri.file(source), false)
      : "No configuration: SQLite defaults";
    project.command = source ? open(source) : undefined;
    if (found.skip !== undefined) {
      project.detail = `Skipped standalone down SQL. Use uncutsql verify to check the migration pair. Reason: ${found.skip}`;
    }
  }

  async function showDialect(found: Inspection) {
    dialect.severity = vscode.LanguageStatusSeverity.Information;
    dialect.command = undefined;
    dialect.detail = "";
    const selection = "config" in found ? found.config?.dialect : undefined;
    if (!("config" in found) || !selection) {
      dialect.text = `${bundledDialect.name} ${bundledPackage.version}`;
      return;
    }
    const loaded = found.module && "dialect" in found.module ? found.module.dialect : undefined;
    if (!loaded) {
      const error =
        found.module && "dialectError" in found.module ? found.module.dialectError : undefined;
      dialect.text = selection.specifier;
      dialect.detail = error?.message ?? found.failure ?? "The dialect failed to load";
      dialect.severity = vscode.LanguageStatusSeverity.Error;
      return;
    }
    const installation = await installationFor(found.config!.directory);
    const where = await installation
      .runPromise(installation.pluginPackage(selection))
      .catch(() => undefined);
    if (where && "path" in where) {
      dialect.text = `${loaded.name} ${where.path}`;
    } else if (where) {
      dialect.text = `${loaded.name} ${where.version}`;
      dialect.command = {
        arguments: [vscode.Uri.file(where.manifest)],
        command: "vscode.open",
        title: "Open package.json",
      };
    } else {
      dialect.text = loaded.name;
    }
    dialect.detail = loaded.experimental === true ? "experimental" : "";
  }

  /** `<profile>: <package> <version>`, `<profile>: <path>`, or `<profile>: <specifier>` on failure. */
  async function showMappers(found: Inspection) {
    const profiles = "config" in found && found.config ? Object.entries(found.config.mappers) : [];
    const installation = await installationFor(
      "config" in found && found.config ? found.config.directory : "",
    );
    // Everything is read before anything is assigned, so the item never shows a half-updated state.
    const detail = await Promise.all(
      profiles.map(async ([name, profile]) => {
        const where = await installation
          .runPromise(installation.pluginPackage(profile.plugin))
          .catch(() => undefined);
        if (where && "path" in where) {
          return `${name}: ${where.path}`;
        }
        return where
          ? `${name}: ${where.name} ${where.version}`
          : `${name}: ${profile.plugin.specifier}`;
      }),
    ).then((lines) => lines.join("\n"));
    const source = "config" in found ? found.config?.source?.path : undefined;
    const command = source ? await openMappers(source) : undefined;
    mappers.severity = vscode.LanguageStatusSeverity.Information;
    mappers.text = profiles.length === 1 ? "1 mapper" : `${profiles.length} mappers`;
    mappers.detail = detail;
    mappers.command = command;
  }

  /** `bundled <version>` or `workspace <version>`; a warning when the workspace installs another version. */
  async function showVersion(found: Inspection, doc: vscode.TextDocument) {
    const directory =
      "config" in found && found.config ? found.config.directory : dirname(doc.uri.fsPath);
    const info = await versionOf(directory);
    version.text = `${info.kind} ${info.version}`;
    version.severity = info.mismatch
      ? vscode.LanguageStatusSeverity.Warning
      : vscode.LanguageStatusSeverity.Information;
    version.detail = info.mismatch
      ? `The workspace installs @uncutsql/cli ${info.mismatch}; the bundled copy is in use`
      : "";
    version.command = { command: "uncutsql.selectVersion", title: "Select Version" };
  }

  /** Opens the configuration with the selection on its `mappers` key, or at the top without one. */
  async function openMappers(path: string): Promise<vscode.Command> {
    const uri = vscode.Uri.file(path);
    const doc = await vscode.workspace.openTextDocument(uri);
    const match = MAPPERS_KEY.exec(doc.getText());
    if (!match) {
      return open(path);
    }
    const range = new vscode.Range(
      doc.positionAt(match.index),
      doc.positionAt(match.index + match[0].length),
    );
    return {
      arguments: [uri, { selection: range }],
      command: "vscode.open",
      title: "Open configuration",
    };
  }

  /** Shows the project of `doc`; a newer call supersedes an older one still loading. */
  async function show(doc: vscode.TextDocument | undefined) {
    if (!doc || doc.uri.scheme !== "file") {
      return;
    }
    const down = basename(doc.uri.fsPath).endsWith(".down.sql");
    if (down && !isMigrationDown(doc)) {
      return;
    }
    const current = ++request;
    try {
      const found = await inspect(doc);
      if (!found || current !== request) {
        return;
      }
      if (down && "config" in found) {
        if (!found.config) {
          return;
        }
        matched(doc.uri.fsPath);
      }
      showProject(found);
      await showDialect(found);
      await showMappers(found);
      await showVersion(found, doc);
    } catch (error) {
      console.error(error);
    }
  }

  const snapshot = (item: vscode.LanguageStatusItem): ItemSnapshot => ({
    command: item.command && {
      arguments: item.command.arguments ?? [],
      command: item.command.command,
    },
    detail: item.detail,
    selector: item.selector as ItemSnapshot["selector"],
    severity:
      item.severity === vscode.LanguageStatusSeverity.Error
        ? "error"
        : item.severity === vscode.LanguageStatusSeverity.Warning
          ? "warning"
          : "information",
    text: item.text,
  });

  return {
    dispose() {
      project.dispose();
      dialect.dispose();
      mappers.dispose();
      version.dispose();
    },
    known,
    /** Forgets the known configurations; they are found again as documents are inspected. */
    reset() {
      files.clear();
      setSelector();
    },
    show,
    snapshot: () => ({
      dialect: snapshot(dialect),
      mappers: snapshot(mappers),
      project: snapshot(project),
      version: snapshot(version),
    }),
  };
}
