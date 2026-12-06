import type * as vscode from "vscode";

import type { ProfileDescription } from "./mapping.ts";

/** Escapes Markdown syntax but keeps spaces: `MarkdownString.appendText` turns them into `&nbsp;`. */
const escapeMarkdown = (text: string) => text.replace(/[\\`*_{}[\]()#+\-.!<>|~&]/g, "\\$&");

/**
 * Appends one section per description to a hover: a separator, a header naming the
 * profiles and the language, the labelled types then the definitions in a code block, then
 * the notes. The extension never reads a mapper's output; it only lays out what the
 * mapper described (ADR 0043, Decision 4).
 */
export function appendDescriptions(
  markdown: vscode.MarkdownString,
  sections: readonly ProfileDescription[],
) {
  for (const { description, profiles, stale } of sections) {
    markdown.appendMarkdown("\n\n---\n\n**");
    markdown.appendMarkdown(
      escapeMarkdown(`${profiles.join(", ")} (${description.language})${stale ? " (stale)" : ""}`),
    );
    markdown.appendMarkdown("**");
    const types = description.types.map(({ label, text }) => `${label}: ${text}`);
    const definitions = description.definitions ?? [];
    // A blank line between the labelled types and the declarations they use.
    const lines = [
      ...types,
      ...(types.length > 0 && definitions.length > 0 ? [""] : []),
      ...definitions,
    ];
    if (lines.length > 0) {
      markdown.appendMarkdown("\n");
      markdown.appendCodeblock(lines.join("\n"), description.language);
    }
    for (const note of description.notes ?? []) {
      markdown.appendMarkdown("\n\n");
      markdown.appendMarkdown(escapeMarkdown(note));
    }
  }
  return markdown;
}
