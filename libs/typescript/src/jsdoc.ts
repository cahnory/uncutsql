import ts from "typescript";

/**
 * Attach a database comment to a node as a leading JSDoc comment. The node is returned, changed in
 * place. Without a comment, or with a blank one, nothing is attached.
 */
export const addJsDocComment = <Node extends ts.Node>(
  node: Node,
  comment: string | undefined,
): Node => {
  const lines = (comment ?? "")
    .replace(/\r\n?/g, "\n")
    // The only sequence that would end the comment.
    .replaceAll("*/", "*\\/")
    .split("\n")
    .map((line) => line.replace(/ +$/, ""));
  const first = lines.findIndex((line) => line !== "");
  if (first === -1) {
    return node;
  }
  const text = lines.slice(first, lines.findLastIndex((line) => line !== "") + 1);
  return ts.addSyntheticLeadingComment(
    node,
    ts.SyntaxKind.MultiLineCommentTrivia,
    text.length === 1
      ? `* ${text[0]} `
      : `*\n${text.map((line) => (line === "" ? " *" : ` * ${line}`)).join("\n")}\n `,
    true,
  );
};
