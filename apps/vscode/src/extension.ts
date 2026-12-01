import { stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

import { Effect } from "effect";
import * as vscode from "vscode";

import { loadLanguageService, resolveConfig } from "@uncutsql/cli";
import { declarationAt, definitions, referenceAt, referencesTo } from "@uncutsql/core";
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

import { createIndex } from "./index.ts";
import type { IndexEntry } from "./index.ts";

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

function make(range: vscode.Range, message: string, severity: vscode.DiagnosticSeverity) {
  const diagnostic = new vscode.Diagnostic(range, message, severity);
  diagnostic.source = "UncutSQL";
  return diagnostic;
}

const locationOf = (entry: IndexEntry, span: SourceSpan) =>
  new vscode.Location(
    entry.uri,
    new vscode.Range(entry.positionAt(span.start), entry.positionAt(span.end)),
  );

/**
 * Project-wide findings for the entry of `doc`. Keys are compared exactly and
 * never interpreted. A file with a parser error contributes nothing, so while
 * any file fails to parse the whole project is suspended and only a notice is
 * reported (invariant 5).
 */
function projectFindings(doc: vscode.TextDocument, entries: readonly IndexEntry[]) {
  const self = entries.find((entry) => entry.path === doc.uri.fsPath);
  if (!self) {
    return [];
  }
  const failing = entries.find(
    (entry) => entry.path !== self.path && entry.analysis.diagnostics.length > 0,
  );
  if (self.analysis.diagnostics.length > 0 || failing) {
    // A failing file already shows its own parser errors; it is named in the others.
    return failing
      ? [
          make(
            new vscode.Range(0, 0, 0, 0),
            `Project checks are suspended because ${vscode.workspace.asRelativePath(failing.uri, false)} fails to parse`,
            vscode.DiagnosticSeverity.Information,
          ),
        ]
      : [];
  }
  const declared = new Map<string, { entry: IndexEntry; span: SourceSpan }[]>();
  for (const entry of entries) {
    for (const declaration of entry.analysis.declarations) {
      const list = declared.get(declaration.key) ?? [];
      list.push({ entry, span: declaration.selection });
      declared.set(declaration.key, list);
    }
  }
  const found: vscode.Diagnostic[] = [];
  for (const reference of self.analysis.references) {
    if (!declared.has(reference.key)) {
      found.push(
        make(
          range(doc, reference),
          `Unresolved reference ${self.textBetween(reference.start, reference.end)}: not declared in the project`,
          vscode.DiagnosticSeverity.Warning,
        ),
      );
    }
  }
  for (const declaration of self.analysis.declarations) {
    const all = declared.get(declaration.key) ?? [];
    if (all.length > 1) {
      const diagnostic = make(
        range(doc, declaration.selection),
        `${self.textBetween(declaration.selection.start, declaration.selection.end)} is declared more than once in the project`,
        vscode.DiagnosticSeverity.Error,
      );
      diagnostic.relatedInformation = all
        .filter((other) => other.entry !== self || other.span !== declaration.selection)
        .map(
          (other) =>
            new vscode.DiagnosticRelatedInformation(
              locationOf(other.entry, other.span),
              "Also declared here",
            ),
        );
      found.push(diagnostic);
    }
  }
  return found;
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
      if (!project) {
        diagnostics.set(doc.uri, []);
        return;
      }
      const found: vscode.Diagnostic[] = analysis(doc, project.service).diagnostics.map((error) =>
        make(range(doc, error), error.message, vscode.DiagnosticSeverity.Error),
      );
      let entries: IndexEntry[] = [];
      try {
        entries = await index.entries(project.path, project.service);
      } catch (error) {
        console.error(error);
      }
      if (pending.get(doc) !== request || doc.isClosed) {
        return;
      }
      found.push(...projectFindings(doc, entries));
      diagnostics.set(doc.uri, found);
    } catch (error) {
      if (pending.get(doc) === request && !doc.isClosed) {
        diagnostics.delete(doc.uri);
      }
      console.error(error);
    }
  }
  const refreshAll = () => vscode.workspace.textDocuments.forEach((doc) => void refresh(doc));
  const index = createIndex(analysis);
  const reload = () => {
    services.clear();
    index.clear();
  };
  const configs = vscode.workspace.createFileSystemWatcher(
    "**/{package.json,.uncutsqlrc.json,uncutsql.config.*}",
  );
  const sources = vscode.workspace.createFileSystemWatcher("**/*.uncut.sql");
  context.subscriptions.push(
    diagnostics,
    index,
    // Every project change (edit, watcher event, config reload) refreshes all open files.
    index.onDidChange(refreshAll),
    sources,
    sources.onDidCreate((uri) => index.membershipChanged(uri.fsPath)),
    sources.onDidDelete((uri) => index.membershipChanged(uri.fsPath)),
    sources.onDidChange((uri) => index.contentChanged(uri.fsPath)),
    configs,
    configs.onDidCreate(reload),
    configs.onDidChange(reload),
    configs.onDidDelete(reload),
    vscode.workspace.onDidChangeWorkspaceFolders(refreshAll),
    vscode.workspace.onDidOpenTextDocument(refresh),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (matches(event.document)) {
        index.contentChanged();
      }
    }),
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
        for (const entry of await index.entries(path, service, token)) {
          for (const span of definitions(reference, entry.analysis)) {
            locations.push(
              new vscode.Location(
                entry.uri,
                new vscode.Range(entry.positionAt(span.start), entry.positionAt(span.end)),
              ),
            );
          }
        }
        return token.isCancellationRequested ? undefined : locations;
      },
    }),
    vscode.languages.registerHoverProvider(selector, {
      async provideHover(doc, position, token) {
        const project = await projectFor(doc);
        if (!project) {
          return;
        }
        const { path, service } = project;
        const parsed = analysis(doc, service);
        const reference = referenceAt(parsed, doc.offsetAt(position));
        if (reference) {
          const targets: { line: number; relative: string; text: string }[] = [];
          for (const entry of await index.entries(path, service, token)) {
            for (const span of definitions(reference, entry.analysis)) {
              const line = entry.positionAt(span.start).line;
              targets.push({
                line: line + 1,
                relative: vscode.workspace.asRelativePath(entry.uri, false),
                text: entry.lineText(line).trim().replace(/,$/, ""),
              });
            }
          }
          if (token.isCancellationRequested || targets.length === 0) {
            return undefined;
          }
          const markdown = new vscode.MarkdownString();
          targets.forEach((target, i) => {
            if (i > 0) {
              markdown.appendMarkdown("\n\n");
            }
            markdown.appendText(`${target.relative}:${target.line}`);
            markdown.appendCodeblock(target.text, "sql");
          });
          return new vscode.Hover(markdown, range(doc, reference));
        }
        const declaration = declarationAt(parsed, doc.offsetAt(position));
        if (!declaration) {
          return;
        }
        let count = 0;
        for (const entry of await index.entries(path, service, token)) {
          count += entry.analysis.references.filter(
            (other) => other.key === declaration.key,
          ).length;
        }
        if (token.isCancellationRequested) {
          return undefined;
        }
        return new vscode.Hover(
          `${count} foreign key reference${count === 1 ? "" : "s"}`,
          range(doc, declaration.selection),
        );
      },
    }),
    vscode.languages.registerReferenceProvider(selector, {
      async provideReferences(doc, position, context, token) {
        const project = await projectFor(doc);
        if (!project) {
          return;
        }
        const { path, service } = project;
        const parsed = analysis(doc, service);
        const offset = doc.offsetAt(position);
        const found = referenceAt(parsed, offset) ?? declarationAt(parsed, offset);
        if (!found) {
          return;
        }
        const locations: vscode.Location[] = [];
        for (const entry of await index.entries(path, service, token)) {
          for (const span of referencesTo(found.key, entry.analysis, context.includeDeclaration)) {
            locations.push(
              new vscode.Location(
                entry.uri,
                new vscode.Range(entry.positionAt(span.start), entry.positionAt(span.end)),
              ),
            );
          }
        }
        return token.isCancellationRequested ? undefined : locations;
      },
    }),
  );
  refreshAll();
}
