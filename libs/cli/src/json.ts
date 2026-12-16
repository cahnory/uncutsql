// The JSON files people edit by hand (configuration, decision files) are read as JSONC: comments
// and trailing commas are allowed. Parsing is jsonc-parser's; what is ours is what it does not
// provide: refusing on the first error, values built like `JSON.parse` builds them, the exact
// number check, and keeping comments when a decision file is rewritten.

import { isDeepStrictEqual } from "node:util";

import { Effect, Result } from "effect";
import { createScanner, parseTree, printParseErrorCode } from "jsonc-parser";
import type { SyntaxKind as Kind, Node, ParseError } from "jsonc-parser";

/**
 * The scanner tokens this module looks at. jsonc-parser declares `SyntaxKind` as an ambient const
 * enum, which `verbatimModuleSyntax` cannot read, so its values are repeated here.
 */
const SyntaxKind = {
  BlockCommentTrivia: 13 as Kind.BlockCommentTrivia,
  CommaToken: 5 as Kind.CommaToken,
  EOF: 17 as Kind.EOF,
  LineBreakTrivia: 14 as Kind.LineBreakTrivia,
  LineCommentTrivia: 12 as Kind.LineCommentTrivia,
  Trivia: 15 as Kind.Trivia,
} as const;

const decimal = (spelling: string) => {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(spelling);
  if (!match) {
    return undefined;
  }
  const [, sign, integer, fraction = "", exponent = "0"] = match;
  const digits = `${integer}${fraction}`.replace(/^0+/, "");
  const trimmed = digits.replace(/0+$/, "");
  return trimmed === ""
    ? { digits: "0", exponent: 0, sign }
    : {
        digits: trimmed,
        exponent: Number(exponent) - fraction.length + (digits.length - trimmed.length),
        sign,
      };
};

/** Whether two decimal spellings denote the same number, signed zero included. */
const sameDecimal = (left: string, right: string) => {
  const a = decimal(left);
  const b = decimal(right);
  return (
    a !== undefined &&
    b !== undefined &&
    a.sign === b.sign &&
    a.digits === b.digits &&
    a.exponent === b.exponent
  );
};

const position = (text: string, offset: number) => {
  const lines = text.slice(0, offset).split("\n");
  return `line ${lines.length}, column ${lines.at(-1)!.length + 1}`;
};

/** `InvalidSymbol` as `invalid symbol`. */
const describe = ({ error }: ParseError) =>
  printParseErrorCode(error)
    .replace(/(?<!^)([A-Z])/g, " $1")
    .toLowerCase();

const tree = (text: string): Effect.Effect<Node, SyntaxError> =>
  Effect.suspend(() => {
    const errors: ParseError[] = [];
    const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
    const [first] = errors;
    return first !== undefined
      ? Effect.fail(new SyntaxError(`${describe(first)} at ${position(text, first.offset)}`))
      : root === undefined
        ? Effect.fail(new SyntaxError("expected a JSON value"))
        : Effect.succeed(root);
  });

/**
 * A node's value as `JSON.parse` builds it: plain objects with own properties, `__proto__`
 * included (jsonc-parser's `getNodeValue` gives null-prototype objects, its `parse` assigns
 * `__proto__`), the last of duplicate keys winning.
 */
const valueOf = (node: Node): unknown => {
  switch (node.type) {
    case "array":
      return node.children!.map(valueOf);
    case "object": {
      const object = {};
      for (const [key, value] of node.children!.map((property) => property.children!)) {
        Object.defineProperty(object, key!.value as string, {
          configurable: true,
          enumerable: true,
          value: valueOf(value!),
          writable: true,
        });
      }
      return object;
    }
    default:
      return node.value;
  }
};

/** The first number whose value differs from its spelling, if any. */
const inexactNumber = (text: string, node: Node): Node | undefined =>
  node.type === "number"
    ? sameDecimal(text.slice(node.offset, node.offset + node.length), String(node.value))
      ? undefined
      : node
    : node.children?.reduce<Node | undefined>(
        (found, child) => found ?? inexactNumber(text, child),
        undefined,
      );

/** Parse JSONC: comments and trailing commas are allowed, anything else malformed is refused. */
export const parseJsonc = (text: string): Effect.Effect<unknown, SyntaxError> =>
  Effect.map(tree(text), valueOf);

const exactTree = (text: string) =>
  Effect.flatMap(tree(text), (root) => {
    const inexact = inexactNumber(text, root);
    return inexact === undefined
      ? Effect.succeed(root)
      : Effect.fail(
          new SyntaxError(
            `The number ${text.slice(inexact.offset, inexact.offset + inexact.length)} cannot be represented exactly; it would be read as ${String(inexact.value)}.`,
          ),
        );
  });

/**
 * Parse JSONC like {@link parseJsonc}, refusing a number the parser cannot keep as written:
 * generated SQL spells a number from its parsed value, so `0.10000000000000001` or
 * `9007199254740993` would silently become another value (ADR 0042, "Core question flow", point 8).
 */
export const parseExactJsonc = (text: string): Effect.Effect<unknown, SyntaxError> =>
  Effect.map(exactTree(text), valueOf);

interface Comment {
  readonly end: number;
  readonly offset: number;
}

const commentsOf = (text: string) => {
  const scanner = createScanner(text, false);
  const comments: Comment[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
    if (kind === SyntaxKind.LineCommentTrivia || kind === SyntaxKind.BlockCommentTrivia) {
      const offset = scanner.getTokenOffset();
      comments.push({ end: offset + scanner.getTokenLength(), offset });
    }
  }
  return comments;
};

/** The tokens of a gap between two values, offsets relative to the gap. */
const gapTokens = (gap: string) => {
  const scanner = createScanner(gap, false);
  const tokens: { kind: Kind; offset: number }[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
    tokens.push({ kind, offset: scanner.getTokenOffset() });
  }
  return tokens;
};

/** `gap` without its commas, which the container's layout puts back. */
const withoutCommas = (gap: string) =>
  gapTokens(gap)
    .filter(({ kind }) => kind === SyntaxKind.CommaToken)
    .reverse()
    .reduce((text, { offset }) => text.slice(0, offset) + text.slice(offset + 1), gap);

/** Whether `gap` ends with a line comment, which the next value must not follow on its line. */
const endsWithLineComment = (gap: string) =>
  gapTokens(gap)
    .filter(({ kind }) => kind !== SyntaxKind.Trivia)
    .at(-1)?.kind === SyntaxKind.LineCommentTrivia;

/**
 * Splits a gap between two values in what stays with the value before it and what goes with the
 * value after it: at its first line break, so a comment on the line of a value stays with that
 * value and a comment on the next lines goes with the next one. A gap without line break splits
 * after its comma, or, at the edge of a container (`edge`), before everything. Commas are removed.
 */
const split = (gap: string, edge: boolean) => {
  const tokens = gapTokens(gap);
  const lineBreak = tokens.find(({ kind }) => kind === SyntaxKind.LineBreakTrivia);
  const comma = tokens.find(({ kind }) => kind === SyntaxKind.CommaToken);
  const at = lineBreak ? lineBreak.offset : edge || comma === undefined ? 0 : comma.offset + 1;
  return { after: withoutCommas(gap.slice(at)), before: withoutCommas(gap.slice(0, at)) };
};

/** What decides which entry of the new array an entry of the old one becomes. */
export type Identity = (element: unknown) => string | undefined;

/**
 * The text of `fresh`, a rendering of the new document, rewritten over `previous` so that the
 * comments of `previous` stay with what they are written next to: a member of an object by its
 * name, an element of an array by `identity` (by value when it gives none). Array elements take
 * the order of `fresh`; members keep the order of `previous`, new ones last. A comment goes away
 * only with the member or element it belongs to. Without comments in `previous`, the result is
 * `fresh`. The result is checked to hold exactly the value of `fresh`.
 */
export const keepComments = (
  previous: string,
  fresh: string,
  identity: Identity,
): Effect.Effect<string, SyntaxError> =>
  Effect.gen(function* () {
    const comments = commentsOf(previous);
    if (comments.length === 0) {
      return fresh;
    }
    const oldRoot = yield* tree(previous);
    const freshRoot = yield* exactTree(fresh);
    const slice = (text: string, node: Node) => text.slice(node.offset, node.offset + node.length);
    const commented = (node: Node) =>
      comments.some(({ end, offset }) => offset >= node.offset && end <= node.offset + node.length);
    const keyOf = (node: Node) => {
      if (node.type === "property") {
        return `:${node.children![0]!.value as string}`;
      }
      const value = valueOf(node);
      const id = identity(value);
      return id === undefined ? `=${JSON.stringify(value)}` : `#${id}`;
    };

    const render = (old: Node, next: Node): string => {
      // Members are matched by name: only their values can differ.
      if (old.type === "property") {
        const value = old.children![1]!;
        return (
          previous.slice(old.offset, value.offset) +
          render(value, next.children![1]!) +
          previous.slice(value.offset + value.length, old.offset + old.length)
        );
      }
      if (isDeepStrictEqual(valueOf(old), valueOf(next))) {
        return slice(previous, old);
      }
      return commented(old) &&
        old.type === next.type &&
        (old.type === "object" || old.type === "array")
        ? container(old, next)
        : slice(fresh, next);
    };

    const container = (old: Node, next: Node) => {
      const close = old.offset + old.length - 1;
      const children = old.children!;
      const bounds = [
        old.offset + 1,
        ...children.flatMap((child) => [child.offset, child.offset + child.length]),
        close,
      ];
      // gaps[i] precedes children[i]; the last one follows the last child.
      const gaps = bounds.flatMap((start, index) =>
        index % 2 === 0 ? [previous.slice(start, bounds[index + 1])] : [],
      );
      const head = split(gaps[0]!, true);
      const tail = split(gaps.at(-1)!, true);
      const inner = gaps.map((gap, index) =>
        index === 0 || index === gaps.length - 1 ? undefined : split(gap, false),
      );
      const unused = new Map<string, { child: Node; lead: string; trail: string }[]>();
      children.forEach((child, index) => {
        const key = keyOf(child);
        const part = {
          child,
          lead: index === 0 ? head.after : inner[index]!.after,
          trail: index === children.length - 1 ? tail.before : inner[index + 1]!.before,
        };
        unused.set(key, [...(unused.get(key) ?? []), part]);
      });
      // New values are laid out like the fresh rendering lays them out.
      const freshChildren = next.children!;
      const freshLead = (index: number) =>
        withoutCommas(
          fresh.slice(
            index === 0
              ? next.offset + 1
              : freshChildren[index - 1]!.offset + freshChildren[index - 1]!.length,
            freshChildren[index]!.offset,
          ),
        );
      let text = previous[old.offset]! + head.before;
      // What was written last, which may end with a line comment.
      let after = head.before;
      const pairs = freshChildren.map((child, index) => ({
        child,
        index,
        part: unused.get(keyOf(child))?.shift(),
      }));
      // Array entries take the new order; object members keep the file's, new ones last.
      const ordered =
        old.type === "array"
          ? pairs
          : [
              ...pairs
                .filter(({ part }) => part)
                .sort((a, b) => a.part!.child.offset - b.part!.child.offset),
              ...pairs.filter(({ part }) => !part),
            ];
      ordered.forEach(({ child, index, part }, position) => {
        const lead = part ? part.lead : freshLead(index);
        text +=
          (endsWithLineComment(after) && !lead.includes("\n") ? "\n" : "") +
          lead +
          (part ? render(part.child, child) : slice(fresh, child)) +
          (position < ordered.length - 1 ? "," : "");
        after = part ? part.trail : "";
        text += after;
      });
      // Without values, the one gap holds the head and the tail at once.
      const end = children.length === 0 ? head.after : tail.after;
      return (
        text +
        (endsWithLineComment(after) && !end.includes("\n") ? "\n" : "") +
        end +
        previous[close]!
      );
    };

    const text =
      previous.slice(0, oldRoot.offset) +
      render(oldRoot, freshRoot) +
      previous.slice(oldRoot.offset + oldRoot.length);
    const kept = yield* Effect.result(parseExactJsonc(text));
    return Result.isSuccess(kept) && isDeepStrictEqual(kept.success, valueOf(freshRoot))
      ? text
      : yield* Effect.fail(
          new SyntaxError(
            "its comments could not be kept while updating it; nothing was written. Remove the comments or update the file by hand.",
          ),
        );
  });
