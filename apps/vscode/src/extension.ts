import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

import { Effect } from "effect";
import * as vscode from "vscode";

import { loadLanguageService, resolveConfig, schemaFiles } from "@uncutsql/cli";
import { definitions, referenceAt } from "@uncutsql/core";
import type {
  LanguageService,
  SchemaAnalysis,
  SchemaSymbol,
  SchemaSymbolKind,
  SourceSpan,
} from "@uncutsql/core";
// The bundled default for files without a configured dialect. No code compares
// a configured specifier with it: a configured dialect is always loaded.
import { languageService as defaultService } from "@uncutsql/sqlite/language-service";

const selector: vscode.DocumentSelector = { language: "sql", scheme: "file" };
const matches = (doc: vscode.TextDocument) => vscode.languages.match(selector, doc) > 0;
const range = (doc: vscode.TextDocument, span: SourceSpan) =>
  new vscode.Range(doc.positionAt(span.start), doc.positionAt(span.end));

interface Project {
  readonly path: string;
  readonly service: LanguageService;
}

// Services loaded from project configuration, keyed by config directory and
// specifier. Node's module cache is never evicted, so an edited relative
// dialect module needs an extension host restart.
const services = new Map<string, Promise<LanguageService | undefined>>();
const warned = new Set<string>();

function warnOnce(key: string, message: string) {
  if (!warned.has(key)) {
    warned.add(key);
    void vscode.window.showWarningMessage(message);
  }
}

function serviceFor(selection: { readonly directory: string; readonly specifier: string }) {
  const key = selection.directory + "\0" + selection.specifier;
  let service = services.get(key);
  if (!service) {
    service = Effect.runPromise(
      loadLanguageService(selection).pipe(
        Effect.tap((loaded) =>
          Effect.sync(() => {
            if (!loaded) {
              warnOnce(key, `${selection.specifier} provides no UncutSQL language service`);
            }
          }),
        ),
        Effect.catch((error) =>
          Effect.sync(() => {
            warnOnce(key, error.message);
            return undefined;
          }),
        ),
      ),
    );
    services.set(key, service);
  }
  return service;
}

async function projectFor(doc: vscode.TextDocument): Promise<Project | undefined> {
  const path = doc.uri.fsPath;
  const fallback = path.endsWith(".uncut.sql") ? path : undefined;
  const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
  const loose = fallback ? { path: fallback, service: defaultService } : undefined;
  if (!root) {
    return loose;
  }
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    const config = await Effect.runPromise(resolveConfig({}, directory));
    if (config.configured) {
      let schema: string | undefined;
      if (!config.schema) {
        schema = fallback;
      } else if (path === config.schema) {
        schema = path;
      } else {
        const child = relative(config.schema, path);
        if (!fallback || child.startsWith(".." + sep) || child === ".." || isAbsolute(child)) {
          return undefined;
        }
        schema = (await stat(config.schema)).isDirectory() ? config.schema : undefined;
      }
      if (!schema) {
        return undefined;
      }
      const service = config.dialect ? await serviceFor(config.dialect) : defaultService;
      return service && { path: schema, service };
    }
    if (directory === root || directory === dirname(directory)) {
      return loose;
    }
  }
}

const kinds: Record<SchemaSymbolKind, vscode.SymbolKind> = {
  column: vscode.SymbolKind.Field,
  index: vscode.SymbolKind.Key,
  namespace: vscode.SymbolKind.Namespace,
  table: vscode.SymbolKind.Struct,
  trigger: vscode.SymbolKind.Event,
  view: vscode.SymbolKind.Interface,
};

function outline(doc: vscode.TextDocument, symbol: SchemaSymbol): vscode.DocumentSymbol {
  const entry = new vscode.DocumentSymbol(
    symbol.name,
    symbol.detail ?? "",
    kinds[symbol.kind],
    range(doc, symbol.range),
    range(doc, symbol.selection),
  );
  entry.children = symbol.children.map((child) => outline(doc, child));
  return entry;
}

export function activate(context: vscode.ExtensionContext) {
  const diagnostics = vscode.languages.createDiagnosticCollection("uncutsql");
  const cache = new WeakMap<
    vscode.TextDocument,
    { parsed: SchemaAnalysis; service: LanguageService; version: number }
  >();
  function analysis(doc: vscode.TextDocument, service: LanguageService) {
    const previous = cache.get(doc);
    if (previous?.version === doc.version && previous.service === service) {
      return previous.parsed;
    }
    const parsed = service.analyze(doc.getText());
    cache.set(doc, { parsed, service, version: doc.version });
    return parsed;
  }
  const pending = new WeakMap<vscode.TextDocument, object>();
  async function refresh(doc: vscode.TextDocument) {
    if (!matches(doc)) {
      return;
    }
    const request = {};
    pending.set(doc, request);
    try {
      const project = await projectFor(doc);
      if (pending.get(doc) !== request || doc.isClosed) {
        return;
      }
      diagnostics.set(
        doc.uri,
        project
          ? analysis(doc, project.service).diagnostics.map((error) => {
              const diagnostic = new vscode.Diagnostic(
                range(doc, error),
                error.message,
                vscode.DiagnosticSeverity.Error,
              );
              diagnostic.source = "UncutSQL";
              return diagnostic;
            })
          : [],
      );
    } catch (error) {
      if (pending.get(doc) === request && !doc.isClosed) {
        diagnostics.delete(doc.uri);
      }
      console.error(error);
    }
  }
  const refreshAll = () => vscode.workspace.textDocuments.forEach((doc) => void refresh(doc));
  const reload = () => {
    services.clear();
    refreshAll();
  };
  const configs = vscode.workspace.createFileSystemWatcher(
    "**/{package.json,.uncutsqlrc.json,uncutsql.config.*}",
  );
  context.subscriptions.push(
    diagnostics,
    configs,
    configs.onDidCreate(reload),
    configs.onDidChange(reload),
    configs.onDidDelete(reload),
    vscode.workspace.onDidChangeWorkspaceFolders(refreshAll),
    vscode.workspace.onDidOpenTextDocument(refresh),
    vscode.workspace.onDidChangeTextDocument((event) => refresh(event.document)),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      pending.delete(doc);
      diagnostics.delete(doc.uri);
    }),
    vscode.languages.registerDocumentSymbolProvider(selector, {
      async provideDocumentSymbols(doc) {
        const project = await projectFor(doc);
        if (project) {
          return analysis(doc, project.service).symbols.map((symbol) => outline(doc, symbol));
        }
        return undefined;
      },
    }),
    vscode.languages.registerDefinitionProvider(selector, {
      async provideDefinition(doc, position, token) {
        const project = await projectFor(doc);
        if (!project) {
          return;
        }
        const { path, service } = project;
        const reference = referenceAt(analysis(doc, service), doc.offsetAt(position));
        if (!reference) {
          return;
        }
        const locations: vscode.Location[] = [];
        for (const file of await schemaFiles(path)) {
          if (token.isCancellationRequested) {
            return;
          }
          const uri = vscode.Uri.file(file);
          const target = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === file);
          if (target) {
            for (const span of definitions(reference, analysis(target, service))) {
              locations.push(new vscode.Location(uri, range(target, span)));
            }
            continue;
          }
          const diskText = await readFile(file, "utf8");
          const parsed = service.analyze(diskText);
          const positionAt = (offset: number) => {
            const lines = diskText.slice(0, offset).split(/\r\n|\r|\n/);
            return new vscode.Position(lines.length - 1, lines.at(-1)!.length);
          };
          for (const span of definitions(reference, parsed)) {
            locations.push(
              new vscode.Location(
                uri,
                new vscode.Range(positionAt(span.start), positionAt(span.end)),
              ),
            );
          }
        }
        return locations;
      },
    }),
  );
  refreshAll();
}
