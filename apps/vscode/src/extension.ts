import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import * as vscode from "vscode";

import type { DownContext, LoadedDialectModule, ResolvedConfig } from "@uncutsql/cli";
import type {
  Dialect,
  LanguageService,
  SchemaAnalysis,
  SchemaCompletion,
  SchemaSymbol,
  SchemaSymbolKind,
  SemanticSubject,
  SourceSpan,
} from "@uncutsql/core";
// The bundled default for files without a configured dialect. No code compares
// a configured specifier with it: a configured dialect is always loaded.
import { dialect as defaultDialect } from "@uncutsql/sqlite";
import { languageService as defaultService } from "@uncutsql/sqlite/language-service";

import { appendDescriptions } from "./hover.ts";
import { createIndex } from "./index.ts";
import type { IndexEntry } from "./index.ts";
import { createMapping } from "./mapping.ts";
import type { MapperProblem } from "./mapping.ts";
import { findProjectConfig } from "./projectConfig.ts";
import { dialectOf, languageServiceOf } from "./providers.ts";
import { createStatus } from "./status.ts";
import type { Inspection } from "./status.ts";
import {
  configure,
  installationFor,
  offerWorkspaceVersion,
  selectVersion,
  shownRefusals,
} from "./uncutsql.ts";
import type { UncutSQL } from "./uncutsql.ts";

const selector: vscode.DocumentSelector = { language: "sql", scheme: "file" };
const matches = (doc: vscode.TextDocument) => vscode.languages.match(selector, doc) > 0;
const range = (doc: vscode.TextDocument, span: SourceSpan) =>
  new vscode.Range(doc.positionAt(span.start), doc.positionAt(span.end));

interface Project {
  /** The resolved configuration that owns the schema, when there is one. */
  readonly config?: ResolvedConfig;
  /** The UncutSQL installation that serves the project. */
  readonly installation: UncutSQL;
  readonly path: string;
  readonly service: LanguageService;
}

// Services loaded from project configuration, keyed by config directory and
// specifier. Node's module cache is never evicted, so an edited relative
// dialect module needs an extension host restart.
const modules = new Map<string, Promise<LoadedDialectModule | undefined>>();
const warned = new Set<string>();
// Why a configured dialect failed to import, by the same key as `modules`.
const failures = new Map<string, string>();
// The status items, created on activation; projects found before are recorded as they are met.
let status: ReturnType<typeof createStatus> | undefined;

function warnOnce(key: string, message: string) {
  if (!warned.has(key)) {
    warned.add(key);
    void vscode.window.showWarningMessage(message);
  }
}

/**
 * The `uncutsql.hover.mappers` the user set, read at hover time. VS Code gives an unset array
 * setting the default `[]`, which `get` cannot tell from a user's `[]`; only a set value counts.
 */
function hoverMappers(): string[] | undefined {
  const found = vscode.workspace.getConfiguration("uncutsql").inspect<string[]>("hover.mappers");
  return found?.workspaceValue ?? found?.globalValue;
}

// One load per configuration and specifier gives both the language service and the
// dialect, so an AST always goes to the dialect of the module that parsed it.
function moduleFor(installation: UncutSQL, settings: Parameters<UncutSQL["loadDialectModule"]>[0]) {
  const selection = settings.dialect;
  const key = selection.directory + "\0" + selection.specifier;
  let loaded = modules.get(key);
  if (!loaded) {
    loaded = installation.runPromise(installation.loadDialectModule(settings)).then(
      (found) => {
        if (!found.languageService) {
          warnOnce(key, `${selection.specifier} provides no UncutSQL language service`);
        }
        return found;
      },
      (error: { message: string }) => {
        failures.set(key, error.message);
        warnOnce(key, error.message);
        return undefined;
      },
    );
    modules.set(key, loaded);
  }
  return loaded;
}

const serviceFor = async (
  installation: UncutSQL,
  settings: Parameters<UncutSQL["loadDialectModule"]>[0],
) => languageServiceOf(await moduleFor(installation, settings));

/** The names of migration downs: numbered, draft and baseline. Other down files are left alone. */
const migrationDown = /^(?:baseline-.*|\d+|draft)\.down\.sql$/;

interface Down {
  readonly context: DownContext<unknown>;
  readonly installation: UncutSQL;
  readonly service: LanguageService;
}

/**
 * A migration down of a configured project, with the migrations that precede it or why it is
 * skipped (ADR 0046 Decision 6). Only diagnostics and completion serve downs.
 */
async function downFor(doc: vscode.TextDocument): Promise<Down | undefined> {
  const path = doc.uri.fsPath;
  const config = migrationDown.test(basename(path)) ? await findConfig(doc) : undefined;
  if (!config) {
    return undefined;
  }
  const installation = await installationFor(config.directory);
  // As a loaded dialect module is typed: only its own parser makes the ASTs it receives.
  let dialect = defaultDialect as unknown as Dialect<unknown, unknown>;
  let service: LanguageService = defaultService;
  if (config.dialect) {
    const settings = { config: config.config, dialect: config.dialect };
    const module = await moduleFor(installation, settings);
    // The providers.ts selectors: a dialectError keeps the exact languageService for regular
    // providers, but down analysis requires the loaded dialect and stays disabled without it.
    const loaded = dialectOf(module);
    const loadedService = languageServiceOf(module);
    if (!loaded || !loadedService) {
      return undefined;
    }
    dialect = loaded;
    service = loadedService;
  }
  const context = await installation.runPromise(
    installation.downContext(dialect, path, doc.getText()),
  );
  return { context, installation, service };
}

/** What the language service takes of an analyzable down's context. */
const precedingOf = (context: Exclude<DownContext<unknown>, { skip: string }>) => ({
  documents: context.documents.map((document) => document.sql),
  ...(context.externals && { externals: context.externals }),
});

async function projectFor(doc: vscode.TextDocument): Promise<Project | undefined> {
  const path = doc.uri.fsPath;
  if (basename(path).endsWith(".down.sql")) {
    return undefined;
  }
  const fallback = path.endsWith(".uncut.sql") ? path : undefined;
  const loose = fallback
    ? {
        installation: await installationFor(dirname(path)),
        path: fallback,
        service: defaultService,
      }
    : undefined;
  const config = await findConfig(doc);
  if (!config) {
    return loose;
  }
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
  const installation = await installationFor(config.directory);
  const service = config.dialect
    ? await serviceFor(installation, { config: config.config, dialect: config.dialect })
    : defaultService;
  return service && { config, installation, path: schema, service };
}

/** The nearest configuration above the document inside its workspace folder, if any. */
async function findConfig(doc: vscode.TextDocument): Promise<ResolvedConfig | undefined> {
  const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
  if (!root) {
    return undefined;
  }
  // findProjectConfig resolves structurally (the editor exception): the walk itself validates no
  // managedSchemas list. Validation happens only where a path consumes the dialect through
  // loadDialectModule (moduleFor/serviceFor), which keeps the exact languageService on
  // { dialectError, languageService }; status.known runs only on a configured resolution.
  const config = await findProjectConfig(installationFor, dirname(doc.uri.fsPath), root);
  if (config) {
    await status?.known(config);
  }
  return config;
}

/** What the status items show for a document; a failure to resolve is reported, not thrown. */
async function inspect(doc: vscode.TextDocument): Promise<Inspection> {
  try {
    const config = await findConfig(doc);
    if (config) {
      void offerWorkspaceVersion(config.directory);
    }
    const down = await downFor(doc);
    const skip = down && "skip" in down.context ? down.context.skip : undefined;
    if (!config?.dialect) {
      return { config, failure: undefined, module: undefined, skip };
    }
    const settings = { config: config.config, dialect: config.dialect };
    const module = await moduleFor(await installationFor(config.directory), settings);
    const key = config.dialect.directory + "\0" + config.dialect.specifier;
    return { config, failure: failures.get(key), module, skip };
  } catch (error) {
    return { configError: error instanceof Error ? error.message : String(error) };
  }
}

const kinds: Record<SchemaSymbolKind, vscode.SymbolKind> = {
  column: vscode.SymbolKind.Field,
  extension: vscode.SymbolKind.Package,
  function: vscode.SymbolKind.Function,
  index: vscode.SymbolKind.Key,
  namespace: vscode.SymbolKind.Namespace,
  table: vscode.SymbolKind.Struct,
  trigger: vscode.SymbolKind.Event,
  type: vscode.SymbolKind.Enum,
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
 * never interpreted. A file with errors (a syntax error or a statement that cannot
 * apply) contributes nothing, so while any file has errors the whole project is
 * suspended and only a notice is reported (invariant 5).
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
    // A failing file already shows its own errors; it is named in the others.
    return failing
      ? [
          make(
            new vscode.Range(0, 0, 0, 0),
            `Project checks are suspended because ${vscode.workspace.asRelativePath(failing.uri, false)} has errors`,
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
  const items = createStatus(inspect, (doc) => migrationDown.test(basename(doc.uri.fsPath)));
  status = items;
  // `good` is the last analysis without diagnostics. Its offsets may be stale: only
  // completion reads it, and only for declaration names.
  const cache = new WeakMap<
    vscode.TextDocument,
    {
      good: SchemaAnalysis | undefined;
      parsed: SchemaAnalysis;
      service: LanguageService;
      version: number;
    }
  >();
  function analysis(doc: vscode.TextDocument, service: LanguageService) {
    const previous = cache.get(doc);
    if (previous?.version === doc.version && previous.service === service) {
      return previous.parsed;
    }
    const parsed = service.analyze(doc.getText());
    const stale = previous?.service === service ? previous.good : undefined;
    const good = parsed.diagnostics.length === 0 ? parsed : stale;
    cache.set(doc, { good, parsed, service, version: doc.version });
    return parsed;
  }
  function lastGood(doc: vscode.TextDocument, service: LanguageService) {
    const cached = cache.get(doc);
    return cached?.service === service ? cached.good : undefined;
  }
  async function provideCompletionItems(
    doc: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ) {
    if (basename(doc.uri.fsPath).endsWith(".down.sql")) {
      return downCompletionItems(doc, position, token);
    }
    const project = await projectFor(doc);
    if (!project?.service.complete || token.isCancellationRequested) {
      return undefined;
    }
    const { path, service } = project;
    const completion = service.complete?.(doc.getText(), doc.offsetAt(position));
    if (!completion) {
      return undefined;
    }
    const sources = [
      { declarations: completion.declarations ?? [], uri: doc.uri },
      ...(await index.completionSources(path, project, token)),
    ];
    if (token.isCancellationRequested) {
      return undefined;
    }
    return completionItems(doc, project.installation, completion, sources);
  }
  /** Completion in a down, against the schema after its up. */
  async function downCompletionItems(
    doc: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ) {
    const down = await downFor(doc);
    if (!down || "skip" in down.context || token.isCancellationRequested) {
      return undefined;
    }
    const completion = down.service.complete?.(
      doc.getText(),
      doc.offsetAt(position),
      precedingOf(down.context),
    );
    if (!completion) {
      return undefined;
    }
    const declarations = completion.declarations ?? [];
    const files = [doc.uri, ...down.context.documents.map(({ path }) => vscode.Uri.file(path))];
    const sources = files.map((uri, index) => ({
      declarations: declarations.filter((item) => (item.document ?? -1) === index - 1),
      uri,
    }));
    return completionItems(doc, down.installation, completion, sources);
  }
  /** The items of a completion, each naming the file of its source. */
  function completionItems(
    doc: vscode.TextDocument,
    installation: UncutSQL,
    completion: SchemaCompletion,
    sources: readonly (Pick<SchemaAnalysis, "declarations"> & { readonly uri: vscode.Uri })[],
  ) {
    const span = range(doc, completion.span);
    return installation.completionCandidates(completion, sources).map((candidate) => {
      const item = new vscode.CompletionItem(
        {
          description: vscode.workspace.asRelativePath(sources[candidate.source]!.uri, false),
          label: candidate.text,
        },
        candidate.kind === "table"
          ? vscode.CompletionItemKind.Struct
          : vscode.CompletionItemKind.Field,
      );
      item.insertText = candidate.text;
      item.filterText = candidate.text;
      item.range = span;
      return item;
    });
  }
  // The completion provider is registered while an open document's service can complete.
  const completable = new Set<vscode.TextDocument>();
  let completionProvider: vscode.Disposable | undefined;
  function setCompletable(doc: vscode.TextDocument, value: boolean) {
    if (value) {
      completable.add(doc);
    } else {
      completable.delete(doc);
    }
    if (completable.size === 0) {
      completionProvider?.dispose();
      completionProvider = undefined;
    } else {
      completionProvider ??= vscode.languages.registerCompletionItemProvider(
        selector,
        {
          provideCompletionItems: (doc, position, token) =>
            provideCompletionItems(doc, position, token),
        },
        " ",
        "(",
        ",",
        ".",
      );
    }
  }
  /**
   * Validates a rename at `position` and, with `newName`, builds the edit. Every refusal
   * is returned as a message; nothing is edited unless the whole project is understood (invariant 4).
   * Keys, name keys and scopes are compared exactly and never interpreted.
   */
  async function renamePlan(
    doc: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    newName?: string,
  ): Promise<
    | { readonly refusal: string }
    | {
        readonly edit: vscode.WorkspaceEdit;
        readonly placeholder: string;
        readonly range: vscode.Range;
      }
  > {
    const project = await projectFor(doc);
    if (!project) {
      return { refusal: "This file is not part of an UncutSQL project" };
    }
    const { path, service } = project;
    if (!service.name) {
      return { refusal: "This dialect does not support rename" };
    }
    const entries = await index.entries(path, project, token);
    const rel = (entry: IndexEntry) => vscode.workspace.asRelativePath(entry.uri, false);
    const failing = entries.find((entry) => entry.analysis.diagnostics.length > 0);
    if (failing) {
      return { refusal: `Cannot rename: ${rel(failing)} has errors` };
    }
    const self = entries.find((entry) => entry.path === doc.uri.fsPath);
    if (!self) {
      return { refusal: "This file is not part of the project schema" };
    }
    const site = project.installation.renameSiteAt(self.analysis, doc.offsetAt(position));
    if (!site) {
      return { refusal: "Only a table or column name can be renamed" };
    }
    const declared = entries.flatMap((entry) =>
      entry.analysis.declarations.filter((declaration) => declaration.key === site.key),
    );
    const declaration = declared[0];
    if (declared.length !== 1 || declaration?.nameKey === undefined) {
      return {
        refusal:
          declared.length === 0
            ? "Cannot rename: this name is not declared in the project"
            : declared.length > 1
              ? "Cannot rename: this name is declared more than once in the project"
              : "This name cannot be renamed",
      };
    }
    const target = service.name(newName ?? "");
    if (newName !== undefined && !target) {
      return { refusal: `${newName} is not a valid name` };
    }
    // A case-only change keeps every token denoting the same object.
    if (!target || target.nameKey !== declaration.nameKey) {
      for (const entry of entries) {
        const use = entry.analysis.unresolvedNames?.find(
          (candidate) => candidate.nameKey === declaration.nameKey,
        );
        if (use) {
          return {
            refusal: `Cannot rename ${self.textBetween(site.span.start, site.span.end)}: ${rel(entry)}:${entry.positionAt(use.start).line + 1} uses this name in ${
              {
                check: "a CHECK constraint",
                comment: "a COMMENT ON target",
                default: "a DEFAULT expression",
                generated: "a generated column expression",
                index: "an index expression",
                query: "a CREATE TABLE AS query",
                table: "a TEMP table",
                trigger: "a trigger",
                type: "a type name",
                view: "a view",
              }[use.context]
            }, which rename cannot update`,
          };
        }
      }
    }
    const span = new vscode.Range(doc.positionAt(site.span.start), doc.positionAt(site.span.end));
    const edit = new vscode.WorkspaceEdit();
    if (target) {
      if (declaration.scope !== undefined) {
        const clash = entries.some((entry) =>
          entry.analysis.declarations.some(
            (other) =>
              other.key !== declaration.key &&
              other.scope === declaration.scope &&
              other.nameKey === target.nameKey,
          ),
        );
        if (clash) {
          return { refusal: `Cannot rename: ${newName} already exists in this scope` };
        }
      }
      for (const entry of entries) {
        for (const found of project.installation.renameSpans(site.key, entry.analysis)) {
          edit.replace(
            entry.uri,
            new vscode.Range(entry.positionAt(found.start), entry.positionAt(found.end)),
            target.text,
          );
        }
      }
    }
    return { edit, placeholder: doc.getText(span), range: span };
  }
  /** The rename plan, or its refusal thrown: VS Code shows a thrown Error's message. */
  async function renameOrRefuse(
    doc: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    newName?: string,
  ) {
    const plan = await renamePlan(doc, position, token, newName);
    if ("refusal" in plan) {
      // oxlint-disable-next-line workspace/no-throw -- RenameProvider contract: VS Code shows a thrown Error's message as the refusal
      throw new Error(plan.refusal);
    }
    return plan;
  }
  const pending = new WeakMap<vscode.TextDocument, object>();
  /** A down shows only its own diagnostics; a skipped one shows none. */
  async function refreshDown(doc: vscode.TextDocument, request: object) {
    const down = await downFor(doc);
    if (pending.get(doc) !== request || doc.isClosed) {
      return;
    }
    const context = down && !("skip" in down.context) ? down.context : undefined;
    setCompletable(doc, context !== undefined && down?.service.complete !== undefined);
    const found = context
      ? down!.service.analyze(doc.getText(), precedingOf(context)).diagnostics
      : [];
    diagnostics.set(
      doc.uri,
      found.map((error) => make(range(doc, error), error.message, vscode.DiagnosticSeverity.Error)),
    );
  }
  async function refresh(doc: vscode.TextDocument) {
    if (!matches(doc)) {
      return;
    }
    const request = {};
    pending.set(doc, request);
    try {
      if (basename(doc.uri.fsPath).endsWith(".down.sql")) {
        await refreshDown(doc, request);
        return;
      }
      const project = await projectFor(doc);
      if (pending.get(doc) !== request || doc.isClosed) {
        return;
      }
      setCompletable(doc, project?.service.complete !== undefined);
      if (!project) {
        diagnostics.set(doc.uri, []);
        return;
      }
      if (project.config) {
        mapping.track({ ...project, config: project.config });
      }
      const found: vscode.Diagnostic[] = analysis(doc, project.service).diagnostics.map((error) =>
        make(range(doc, error), error.message, vscode.DiagnosticSeverity.Error),
      );
      let entries: IndexEntry[] = [];
      try {
        entries = await index.entries(project.path, project);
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
        setCompletable(doc, false);
      }
      console.error(error);
    }
  }
  const showStatus = () => void status?.show(vscode.window.activeTextEditor?.document);
  const refreshAll = () => {
    vscode.workspace.textDocuments.forEach((doc) => void refresh(doc));
    showStatus();
  };
  const index = createIndex(analysis, lastGood);
  const mapping = createMapping({
    entries: (project) => index.entries(project.path, project),
    moduleFor: (project) =>
      moduleFor(project.installation, {
        config: project.config.config,
        dialect: project.config.dialect!,
      }),
    publish: (project, problems) => void publishProblems(project, problems),
    warnOnce,
  });
  /**
   * Mapper problems live in their own collection, so parser and project diagnostics are untouched.
   * Each is placed on the declaration of its first subject in any project file, else at the start
   * of the configuration file.
   */
  const mapperDiagnostics = vscode.languages.createDiagnosticCollection("uncutsql-mapper");
  const published = new Map<string, Map<string, vscode.Diagnostic[]>>();
  const publishing = new Map<string, object>();
  function showProblems() {
    const all = new Map<string, vscode.Diagnostic[]>();
    for (const files of published.values()) {
      for (const [uri, found] of files) {
        all.set(uri, [...(all.get(uri) ?? []), ...found]);
      }
    }
    mapperDiagnostics.clear();
    for (const [uri, found] of all) {
      mapperDiagnostics.set(vscode.Uri.parse(uri), found);
    }
  }
  async function publishProblems(
    project: Parameters<Parameters<typeof createMapping>[0]["publish"]>[0],
    problems: readonly MapperProblem[] | undefined,
  ) {
    const key = project.config.directory;
    const request = {};
    publishing.set(key, request);
    try {
      const files = new Map<string, vscode.Diagnostic[]>();
      if (problems?.length) {
        const entries = await index.entries(project.path, project);
        for (const problem of problems) {
          const subject = problem.subject;
          let target: { range: vscode.Range; uri: vscode.Uri } | undefined;
          for (const entry of entries) {
            const declaration =
              subject &&
              entry.analysis.declarations.find(
                (candidate) => candidate.subject && isDeepStrictEqual(candidate.subject, subject),
              );
            if (declaration) {
              target = {
                range: new vscode.Range(
                  entry.positionAt(declaration.selection.start),
                  entry.positionAt(declaration.selection.end),
                ),
                uri: entry.uri,
              };
              break;
            }
          }
          const source = project.config.source?.path;
          if (!target && source) {
            target = { range: new vscode.Range(0, 0, 0, 0), uri: vscode.Uri.file(source) };
          }
          if (!target) {
            continue;
          }
          const diagnostic = make(
            target.range,
            `[${problem.profile}] ${problem.message}`,
            problem.severity === "error"
              ? vscode.DiagnosticSeverity.Error
              : vscode.DiagnosticSeverity.Warning,
          );
          const list = files.get(target.uri.toString()) ?? [];
          list.push(diagnostic);
          files.set(target.uri.toString(), list);
        }
      }
      if (publishing.get(key) !== request) {
        return;
      }
      if (files.size === 0) {
        published.delete(key);
      } else {
        published.set(key, files);
      }
      showProblems();
    } catch (error) {
      console.error(error);
    }
  }
  const reload = () => {
    modules.clear();
    failures.clear();
    status?.reset();
    showStatus();
    mapping.clear();
    published.clear();
    publishing.clear();
    mapperDiagnostics.clear();
    index.clear();
  };
  configure(context, reload);
  const configs = vscode.workspace.createFileSystemWatcher(
    "**/{package.json,.uncutsqlrc.json,.uncutsqlrc.jsonc,uncutsql.config.*}",
  );
  const sources = vscode.workspace.createFileSystemWatcher("**/*.uncut.sql");
  // A down is analyzed against the migrations on disk.
  const migrations = vscode.workspace.createFileSystemWatcher(
    "**/{*.up.sql,*.down.sql,uncutsql.lock.json}",
  );
  context.subscriptions.push(
    diagnostics,
    items,
    { dispose: () => (status = undefined) },
    vscode.window.onDidChangeActiveTextEditor(showStatus),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("uncutsql.sdk")) {
        reload();
        refreshAll();
      }
    }),
    vscode.commands.registerCommand(
      "uncutsql.selectVersion",
      async (choice?: "bundled" | "workspace") => {
        const doc = vscode.window.activeTextEditor?.document;
        const config = doc && matches(doc) ? await findConfig(doc) : undefined;
        await selectVersion(config?.directory ?? (doc && dirname(doc.uri.fsPath)), choice);
      },
    ),
    mapperDiagnostics,
    index,
    mapping,
    // Every project change (edit, watcher event, config reload) refreshes all open files
    // and schedules the mapping again.
    index.onDidChange(refreshAll),
    index.onDidChange(() => mapping.invalidate()),
    sources,
    sources.onDidCreate((uri) => index.membershipChanged(uri.fsPath)),
    sources.onDidDelete((uri) => index.membershipChanged(uri.fsPath)),
    sources.onDidChange((uri) => index.contentChanged(uri.fsPath)),
    migrations,
    migrations.onDidCreate(refreshAll),
    migrations.onDidChange(refreshAll),
    migrations.onDidDelete(refreshAll),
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
      cache.delete(doc);
      diagnostics.delete(doc.uri);
      setCompletable(doc, false);
    }),
    { dispose: () => completionProvider?.dispose() },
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
        const reference = project.installation.referenceAt(
          analysis(doc, service),
          doc.offsetAt(position),
        );
        if (!reference) {
          return;
        }
        const locations: vscode.Location[] = [];
        for (const entry of await index.entries(path, project, token)) {
          for (const span of project.installation.definitions(reference, entry.analysis)) {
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
        const reference = project.installation.referenceAt(parsed, doc.offsetAt(position));
        // Mapper sections for a subject; nothing when the project has no mapping.
        const describe = async (subject: SemanticSubject | undefined) =>
          subject && project.config
            ? mapping.describe({ ...project, config: project.config }, subject, hoverMappers())
            : [];
        if (reference) {
          const targets: { line: number; relative: string; text: string }[] = [];
          let subject: SemanticSubject | undefined;
          for (const entry of await index.entries(path, project, token)) {
            subject ??= entry.analysis.declarations.find(
              (declaration) => declaration.key === reference.key && declaration.subject,
            )?.subject;
            for (const span of project.installation.definitions(reference, entry.analysis)) {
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
          appendDescriptions(markdown, await describe(subject));
          return token.isCancellationRequested
            ? undefined
            : new vscode.Hover(markdown, range(doc, reference));
        }
        const declaration = project.installation.declarationAt(parsed, doc.offsetAt(position));
        if (!declaration) {
          return;
        }
        let count = 0;
        for (const entry of await index.entries(path, project, token)) {
          count += entry.analysis.references.filter(
            (other) => other.key === declaration.key,
          ).length;
        }
        if (token.isCancellationRequested) {
          return undefined;
        }
        const markdown = new vscode.MarkdownString(
          `${count} foreign key reference${count === 1 ? "" : "s"}`,
        );
        appendDescriptions(markdown, await describe(declaration.subject));
        return token.isCancellationRequested
          ? undefined
          : new vscode.Hover(markdown, range(doc, declaration.selection));
      },
    }),
    vscode.languages.registerRenameProvider(selector, {
      async prepareRename(doc, position, token) {
        const plan = await renameOrRefuse(doc, position, token);
        return { placeholder: plan.placeholder, range: plan.range };
      },
      async provideRenameEdits(doc, position, newName, token) {
        const plan = await renameOrRefuse(doc, position, token, newName);
        return plan.edit;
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
        const found =
          project.installation.referenceAt(parsed, offset) ??
          project.installation.declarationAt(parsed, offset);
        if (!found) {
          return;
        }
        const locations: vscode.Location[] = [];
        for (const entry of await index.entries(path, project, token)) {
          for (const span of project.installation.referencesTo(
            found.key,
            entry.analysis,
            context.includeDeclaration,
          )) {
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
  // Used only by the extension-host tests; not a user-facing API.
  return {
    async mapping(uri: vscode.Uri) {
      const doc = await vscode.workspace.openTextDocument(uri);
      const project = await projectFor(doc);
      if (!project?.config) {
        return undefined;
      }
      const summary = await mapping.summary({ ...project, config: project.config });
      return (
        summary && {
          profiles: [...summary.profiles],
          stale: summary.stale,
          version: summary.version,
        }
      );
    },
    /** The refusal messages of out-of-range or failing workspace installations. */
    refusals: shownRefusals,
    /** The Project and Dialect items as the user would see them, with their selectors. */
    status: () => items.snapshot(),
  };
}
