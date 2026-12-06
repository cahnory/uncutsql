import { stat } from "node:fs/promises";
import { basename } from "node:path";

import { Effect } from "effect";
import * as vscode from "vscode";

import { pluginPackage } from "@uncutsql/cli";
import type { LoadedDialectModule } from "@uncutsql/cli";
import { dialect as bundledDialect } from "@uncutsql/sqlite";
// Read at build time: the bundled dialect's version is the one the extension ships.
import bundledPackage from "@uncutsql/sqlite/package.json" with { type: "json" };

import type { ResolvedConfig } from "./mapping.ts";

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
    };

interface ItemSnapshot {
  readonly command:
    | { readonly arguments: readonly unknown[]; readonly command: string }
    | undefined;
  readonly detail: string | undefined;
  readonly selector: readonly { language: string; pattern: string; scheme: string }[];
  readonly severity: "error" | "information";
  readonly text: string;
}

const uncutSelector = { language: "sql", pattern: "**/*.uncut.sql", scheme: "file" };

/**
 * The Project and Dialect language status items. They match schema documents only: `*.uncut.sql`
 * files and each known configuration's single-file `schema`; down files never match.
 */
export function createStatus(
  inspect: (doc: vscode.TextDocument) => Promise<Inspection | undefined>,
) {
  const project = vscode.languages.createLanguageStatusItem("uncutsql.project", [uncutSelector]);
  const dialect = vscode.languages.createLanguageStatusItem("uncutsql.dialect", [uncutSelector]);
  project.name = "UncutSQL project";
  dialect.name = "UncutSQL dialect";
  const files = new Set<string>();
  let request = 0;

  const setSelector = () => {
    const selector = [
      uncutSelector,
      ...[...files].map((pattern) => ({ language: "sql", pattern, scheme: "file" })),
    ];
    project.selector = selector;
    dialect.selector = selector;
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
    const where = await Effect.runPromise(
      pluginPackage(selection).pipe(Effect.catch(() => Effect.succeed(undefined))),
    );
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

  /** Shows the project of `doc`; a newer call supersedes an older one still loading. */
  async function show(doc: vscode.TextDocument | undefined) {
    if (!doc || doc.uri.scheme !== "file" || basename(doc.uri.fsPath).endsWith(".down.sql")) {
      return;
    }
    const current = ++request;
    try {
      const found = await inspect(doc);
      if (!found || current !== request) {
        return;
      }
      showProject(found);
      await showDialect(found);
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
    severity: item.severity === vscode.LanguageStatusSeverity.Error ? "error" : "information",
    text: item.text,
  });

  return {
    dispose() {
      project.dispose();
      dialect.dispose();
    },
    known,
    /** Forgets the known configurations; they are found again as documents are inspected. */
    reset() {
      files.clear();
      setSelector();
    },
    show,
    snapshot: () => ({ dialect: snapshot(dialect), project: snapshot(project) }),
  };
}
