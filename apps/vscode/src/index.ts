import { readFile, stat } from "node:fs/promises";

import * as vscode from "vscode";

import type { LanguageService, SchemaAnalysis } from "@uncutsql/core";

import type { UncutSQL } from "./uncutsql.ts";

export interface IndexEntry {
  readonly analysis: SchemaAnalysis;
  /** The text of a zero-based line, without its terminator. */
  lineText(line: number): string;
  readonly path: string;
  /** Maps a UTF-16 offset of the analyzed text to an editor position. */
  positionAt(offset: number): vscode.Position;
  /** The analyzed text between two UTF-16 offsets. */
  textBetween(start: number, end: number): string;
  readonly uri: vscode.Uri;
}

interface DiskEntry {
  readonly entry: IndexEntry;
  readonly mtimeMs: number;
  readonly service: LanguageService;
}

/** What the index needs of a project: its language service and the installation that serves it. */
interface Owner {
  readonly installation: UncutSQL;
  readonly service: LanguageService;
}

interface ProjectIndex extends Owner {
  readonly disk: Map<string, DiskEntry>;
  files: Promise<readonly string[]> | undefined;
}

function textEntry(path: string, text: string, analysis: SchemaAnalysis): IndexEntry {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    starts.push(match.index + match[0].length);
  }
  const end = (line: number) => {
    let stop = line + 1 < starts.length ? starts[line + 1]! : text.length;
    while (stop > starts[line]! && (text[stop - 1] === "\n" || text[stop - 1] === "\r")) {
      stop--;
    }
    return stop;
  };
  return {
    analysis,
    lineText: (line) => text.slice(starts[line] ?? text.length, end(line)),
    path,
    positionAt(offset) {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle]! <= offset) {
          low = middle;
        } else {
          high = middle - 1;
        }
      }
      return new vscode.Position(low, offset - starts[low]!);
    },
    textBetween: (start, end) => text.slice(start, end),
    uri: vscode.Uri.file(path),
  };
}

/** The declarations a schema file contributes to completion. */
interface CompletionSource {
  readonly declarations: SchemaAnalysis["declarations"];
  readonly uri: vscode.Uri;
}

/**
 * One index per project (schema path and language service). Open buffers are
 * analyzed from their current text (cached by document version through
 * `analyze`); closed files are read from disk and re-analyzed only when their
 * modification time changes. Completion instead reads `lastGood`, the last
 * analysis of an open buffer without errors (a syntax error or a statement that
 * cannot apply), and never analyzes a buffer.
 * Nothing is persisted.
 */
export function createIndex(
  analyze: (doc: vscode.TextDocument, service: LanguageService) => SchemaAnalysis,
  lastGood: (doc: vscode.TextDocument, service: LanguageService) => SchemaAnalysis | undefined,
) {
  const projects = new Map<string, ProjectIndex>();
  const changed = new vscode.EventEmitter<void>();

  function project(path: string, { installation, service }: Owner) {
    let found = projects.get(path);
    if (!found || found.service !== service || found.installation !== installation) {
      found = { disk: new Map(), files: undefined, installation, service };
      projects.set(path, found);
    }
    return found;
  }

  async function diskEntry(index: ProjectIndex, file: string) {
    const { mtimeMs } = await stat(file);
    const cached = index.disk.get(file);
    if (cached && cached.mtimeMs === mtimeMs && cached.service === index.service) {
      return cached.entry;
    }
    const text = await readFile(file, "utf8");
    const entry = textEntry(file, text, index.service.analyze(text));
    index.disk.set(file, { entry, mtimeMs, service: index.service });
    return entry;
  }

  /** The cached schema file list; a failed lookup is dropped so the next call retries. */
  function schemaPaths(index: ProjectIndex, path: string) {
    if (!index.files) {
      const files = index.installation.schemaFiles(path);
      index.files = files;
      files.catch(() => {
        index.files = undefined;
      });
    }
    return index.files;
  }

  const openDocument = (file: string) =>
    vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === file);

  return {
    /** Configuration changed: drop everything. */
    clear() {
      projects.clear();
      changed.fire();
    },
    /**
     * Completion sources in schema file order: the last good analysis of each open
     * buffer, and each closed file without errors. Files with nothing to offer are left out.
     */
    async completionSources(
      path: string,
      owner: Owner,
      token: vscode.CancellationToken,
    ): Promise<CompletionSource[]> {
      const index = project(path, owner);
      const result: CompletionSource[] = [];
      for (const file of await schemaPaths(index, path)) {
        if (token.isCancellationRequested) {
          break;
        }
        const open = openDocument(file);
        if (open) {
          const analysis = lastGood(open, owner.service);
          if (analysis) {
            result.push({ declarations: analysis.declarations, uri: open.uri });
          }
          continue;
        }
        try {
          const { analysis, uri } = await diskEntry(index, file);
          if (analysis.diagnostics.length === 0) {
            result.push({ declarations: analysis.declarations, uri });
          }
        } catch {
          index.disk.delete(file);
        }
      }
      return result;
    },
    contentChanged(path?: string) {
      if (path) {
        for (const index of projects.values()) {
          index.disk.delete(path);
        }
      }
      changed.fire();
    },
    dispose() {
      projects.clear();
      changed.dispose();
    },
    /** Every schema file of the project, open buffers first-class, closed files from disk. */
    async entries(
      path: string,
      owner: Owner,
      token?: vscode.CancellationToken,
    ): Promise<IndexEntry[]> {
      const index = project(path, owner);
      const result: IndexEntry[] = [];
      for (const file of await schemaPaths(index, path)) {
        if (token?.isCancellationRequested) {
          break;
        }
        const open = openDocument(file);
        if (open) {
          result.push({
            analysis: analyze(open, owner.service),
            lineText: (line) => (line < open.lineCount ? open.lineAt(line).text : ""),
            path: file,
            positionAt: (offset) => open.positionAt(offset),
            textBetween: (start, end) => open.getText().slice(start, end),
            uri: open.uri,
          });
          continue;
        }
        try {
          result.push(await diskEntry(index, file));
        } catch {
          // Deleted since the file list was read; the watcher refreshes the list.
          index.disk.delete(file);
        }
      }
      return result;
    },
    /** A `*.uncut.sql` file was created or deleted: file lists and its entry are stale. */
    membershipChanged(path: string) {
      for (const index of projects.values()) {
        index.files = undefined;
        index.disk.delete(path);
      }
      changed.fire();
    },
    /** Fires when a project file changes on disk or an open SQL buffer is edited. */
    onDidChange: changed.event,
  };
}
