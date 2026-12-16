// The SQL/XML members of PostgreSQL's expression (ADR 0057 Decision 9.2, `gram.y`'s
// `func_expr_common_subexpr` and `a_expr IS [NOT] DOCUMENT`): the constructors, `XMLEXISTS` and the
// predicate, each a typed node that encodes back canonically.
import { Effect } from "effect";

import {
  attempt,
  built,
  encodeError,
  expect,
  make,
  parseError,
  read,
  refusalOf,
} from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";

import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import {
  closed,
  closeParen,
  comma,
  decodeList,
  encodeList,
  firstOf,
  opened,
} from "./call-helpers.ts";
import { infix, rejectAt } from "./members.ts";
import type { ExpressionMember, InfixMember } from "./members.ts";
import { precedence } from "./precedence.ts";
import type {
  Expression,
  IsDocumentExpression,
  XmlConcatCall,
  XmlElementCall,
  XmlExistsCall,
  XmlForestCall,
  XmlNamedValue,
  XmlParseCall,
  XmlPiCall,
  XmlRootCall,
  XmlSerializeCall,
} from "./types.ts";

/** The members of the SQL/XML forms, under the tag of the node each one writes. */
export interface XmlMembers {
  readonly IsDocumentExpression: InfixMember<IsDocumentExpression, Expression>;
  readonly XmlConcatCall: ExpressionMember<XmlConcatCall, Expression>;
  readonly XmlElementCall: ExpressionMember<XmlElementCall, Expression>;
  readonly XmlExistsCall: ExpressionMember<XmlExistsCall, Expression>;
  readonly XmlForestCall: ExpressionMember<XmlForestCall, Expression>;
  readonly XmlParseCall: ExpressionMember<XmlParseCall, Expression>;
  readonly XmlPiCall: ExpressionMember<XmlPiCall, Expression>;
  readonly XmlRootCall: ExpressionMember<XmlRootCall, Expression>;
  readonly XmlSerializeCall: ExpressionMember<XmlSerializeCall, Expression>;
}

/** What the members borrow from the expression they are part of. */
export interface XmlContext {
  readonly at: (minimum: number) => Codec<Expression>;
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const xmlWords = {
  as: keyword("AS"),
  by: keyword("BY"),
  content: keyword("CONTENT"),
  document: keyword("DOCUMENT"),
  indent: keyword("INDENT"),
  is: keyword("IS"),
  name: keyword("NAME"),
  no: keyword("NO"),
  not: keyword("NOT"),
  passing: keyword("PASSING"),
  preserve: keyword("PRESERVE"),
  ref: keyword("REF"),
  standalone: keyword("STANDALONE"),
  strip: keyword("STRIP"),
  value: keyword("VALUE"),
  version: keyword("VERSION"),
  whitespace: keyword("WHITESPACE"),
  xmlattributes: keyword("XMLATTRIBUTES"),
  xmlconcat: keyword("XMLCONCAT"),
  xmlelement: keyword("XMLELEMENT"),
  xmlexists: keyword("XMLEXISTS"),
  xmlforest: keyword("XMLFOREST"),
  xmlparse: keyword("XMLPARSE"),
  xmlpi: keyword("XMLPI"),
  xmlroot: keyword("XMLROOT"),
  xmlserialize: keyword("XMLSERIALIZE"),
  yes: keyword("YES"),
};
const w = xmlWords;

const documentOrContent = [
  [w.document, "DOCUMENT"],
  [w.content, "CONTENT"],
] as const;

const mechanisms = [
  [w.ref, "REF"],
  [w.value, "VALUE"],
] as const;

/**
 * `PASSING [BY REF | BY VALUE] value [BY REF | BY VALUE]` of `XMLEXISTS` and `XMLTABLE`, from the
 * `PASSING` word: the value, then the position after the clause. The mechanism words are noise.
 */
export const passingValue = (
  value: Codec<Expression>,
  cursor: Cursor,
): Effect.Effect<Read<Expression>, ParseError> =>
  Effect.gen(function* () {
    const word = yield* expect(w.passing, cursor);
    const before = yield* mechanism(word.next);
    const operand = yield* expect(value, before?.next ?? word.next);
    const after = yield* mechanism(operand.next);
    return read(operand.value, after?.next ?? operand.next, operand.nodes);
  });

/** `BY REF` or `BY VALUE`, or `undefined`. */
const mechanism = (cursor: Cursor): Effect.Effect<Read<string> | undefined, ParseError> =>
  Effect.gen(function* () {
    const by = yield* attempt(w.by, cursor);
    return by === undefined ? undefined : yield* firstOf(mechanisms, by.next);
  });

/** `XMLATTRIBUTES (`: a failure, uncommitted, when no `(` follows the word. */
const attributesOpen = make<void>({
  decode: (cursor) => opened(w.xmlattributes, cursor),
  encode: () => encodeError("XMLATTRIBUTES is written by its element"),
});

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

export const xmlMembers = (context: XmlContext): XmlMembers => {
  const { at, expression, names, typeName } = context;
  const atPrimary = at(precedence.primary);
  const atAboveIs = at(precedence.is + 1);

  /** The `)` of a call whose operands ended at `next`. */
  const finish = <A>(
    value: A,
    tag: string,
    cursor: Cursor,
    next: Cursor,
    nodes: readonly SourceNode[],
  ) => closed(value, tag, cursor, read(undefined, next), [read(undefined, next, [...nodes])]);

  /** `DOCUMENT` or `CONTENT`, required. */
  const documentOption = (cursor: Cursor) =>
    Effect.gen(function* () {
      const option = yield* firstOf(documentOrContent, cursor);
      return option ?? (yield* rejectAt(cursor, "DOCUMENT or CONTENT"));
    });

  /** `NAME label`: the cursor is after `(`. */
  const nameLabel = (cursor: Cursor) =>
    Effect.gen(function* () {
      const word = yield* expect(w.name, cursor);
      return yield* expect(names.columnLabel, word.next);
    });

  /** `value [AS name], …`, at least one. */
  const namedValues = (cursor: Cursor): Effect.Effect<Read<readonly XmlNamedValue[]>, ParseError> =>
    Effect.gen(function* () {
      const items: XmlNamedValue[] = [];
      const nodes: SourceNode[] = [];
      let next = cursor;
      while (true) {
        const value = yield* expect(expression, next);
        const as = yield* attempt(w.as, value.next);
        const label = as === undefined ? undefined : yield* expect(names.columnLabel, as.next);
        items.push({
          expression: value.value,
          ...(label === undefined ? {} : { name: label.value }),
        });
        nodes.push(...value.nodes);
        next = label?.next ?? value.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          return read<readonly XmlNamedValue[]>(items, next, nodes);
        }
        next = separator.next;
      }
    });

  const encodeNamedValues = (items: unknown): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (!Array.isArray(items) || items.length === 0) {
        return yield* encodeError("Expected at least one value");
      }
      const parts: string[] = [];
      for (const item of items as readonly XmlNamedValue[]) {
        const value = yield* expression.encode(item.expression);
        parts.push(
          item.name === undefined
            ? value
            : `${value} AS ${yield* names.columnLabel.encode(item.name)}`,
        );
      }
      return parts.join(", ");
    });

  const XmlElementCall: ExpressionMember<XmlElementCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlelement, cursor);
        const label = yield* nameLabel(open.next);
        let next = label.next;
        const nodes: SourceNode[] = [];
        let attributes: readonly XmlNamedValue[] | undefined;
        let content: readonly Expression[] | undefined;
        const separator = yield* attempt(comma, next);
        if (separator !== undefined) {
          const attributed = yield* attempt(attributesOpen, separator.next);
          if (attributed !== undefined) {
            const list = yield* namedValues(attributed.next);
            const close = yield* expect(closeParen, list.next);
            attributes = list.value;
            nodes.push(...list.nodes);
            next = close.next;
            const more = yield* attempt(comma, next);
            if (more !== undefined) {
              const items = yield* decodeList(expression, more.next);
              content = items.value;
              nodes.push(...items.nodes);
              next = items.next;
            }
          } else {
            const items = yield* decodeList(expression, separator.next);
            content = items.value;
            nodes.push(...items.nodes);
            next = items.next;
          }
        }
        return yield* finish(
          {
            _tag: "XmlElementCall" as const,
            ...(attributes === undefined ? {} : { attributes }),
            ...(content === undefined ? {} : { content }),
            name: label.value,
          },
          "XmlElementCall",
          cursor,
          next,
          nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const parts = [`NAME ${yield* names.columnLabel.encode(value.name)}`];
        if (value.attributes !== undefined) {
          parts.push(`XMLATTRIBUTES(${yield* encodeNamedValues(value.attributes)})`);
        }
        if (value.content !== undefined) {
          parts.push(yield* encodeList(expression, value.content, 1));
        }
        return `XMLELEMENT(${parts.join(", ")})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.xmlelement),
  };

  const XmlForestCall: ExpressionMember<XmlForestCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlforest, cursor);
        const list = yield* namedValues(open.next);
        return yield* finish(
          { _tag: "XmlForestCall" as const, items: list.value },
          "XmlForestCall",
          cursor,
          list.next,
          list.nodes,
        );
      }),
    encode: (value) => Effect.map(encodeNamedValues(value.items), (items) => `XMLFOREST(${items})`),
    precedence: precedence.primary,
    ...refusalOf(w.xmlforest),
  };

  const XmlConcatCall: ExpressionMember<XmlConcatCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlconcat, cursor);
        const list = yield* decodeList(expression, open.next);
        return yield* finish(
          { _tag: "XmlConcatCall" as const, arguments: list.value },
          "XmlConcatCall",
          cursor,
          list.next,
          list.nodes,
        );
      }),
    encode: (value) =>
      Effect.map(encodeList(expression, value.arguments, 1), (items) => `XMLCONCAT(${items})`),
    precedence: precedence.primary,
    ...refusalOf(w.xmlconcat),
  };

  const XmlPiCall: ExpressionMember<XmlPiCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlpi, cursor);
        const label = yield* nameLabel(open.next);
        const separator = yield* attempt(comma, label.next);
        const content =
          separator === undefined ? undefined : yield* expect(expression, separator.next);
        return yield* finish(
          {
            _tag: "XmlPiCall" as const,
            ...(content === undefined ? {} : { content: content.value }),
            name: label.value,
          },
          "XmlPiCall",
          cursor,
          (content ?? label).next,
          content?.nodes ?? [],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const name = yield* names.columnLabel.encode(value.name);
        const content =
          value.content === undefined ? "" : `, ${yield* expression.encode(value.content)}`;
        return `XMLPI(NAME ${name}${content})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.xmlpi),
  };

  const XmlRootCall: ExpressionMember<XmlRootCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlroot, cursor);
        const xml = yield* expect(expression, open.next);
        const separator = yield* expect(comma, xml.next);
        const word = yield* expect(w.version, separator.next);
        const no = yield* attempt(w.no, word.next);
        const noValue = no && (yield* attempt(w.value, no.next));
        const version = noValue === undefined ? yield* expect(expression, word.next) : undefined;
        let next = noValue?.next ?? version!.next;
        let standalone: XmlRootCall["standalone"];
        const more = yield* attempt(comma, next);
        if (more !== undefined) {
          const standaloneWord = yield* expect(w.standalone, more.next);
          const yes = yield* attempt(w.yes, standaloneWord.next);
          const not = yes === undefined ? yield* attempt(w.no, standaloneWord.next) : undefined;
          if (yes === undefined && not === undefined) {
            return yield* rejectAt(standaloneWord.next, "YES or NO");
          }
          const value = not && (yield* attempt(w.value, not.next));
          standalone = yes === undefined ? (value === undefined ? "NO" : "NO VALUE") : "YES";
          next = yes?.next ?? value?.next ?? not!.next;
        }
        return yield* finish(
          {
            _tag: "XmlRootCall" as const,
            ...(standalone === undefined ? {} : { standalone }),
            version: version === undefined ? ("NO VALUE" as const) : version.value,
            xml: xml.value,
          },
          "XmlRootCall",
          cursor,
          next,
          [...xml.nodes, ...(version?.nodes ?? [])],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const standalone = value.standalone;
        if (standalone !== undefined && !["NO", "NO VALUE", "YES"].includes(standalone)) {
          return yield* encodeError(`Unknown XMLROOT standalone: ${String(standalone)}`);
        }
        const version =
          value.version === "NO VALUE" ? "NO VALUE" : yield* expression.encode(value.version);
        return `XMLROOT(${yield* expression.encode(value.xml)}, VERSION ${version}${
          standalone === undefined ? "" : `, STANDALONE ${standalone}`
        })`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.xmlroot),
  };

  const XmlParseCall: ExpressionMember<XmlParseCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlparse, cursor);
        const option = yield* documentOption(open.next);
        const operand = yield* expect(expression, option.next);
        const found = yield* firstOf(
          [
            [w.preserve, "PRESERVE"],
            [w.strip, "STRIP"],
          ],
          operand.next,
        );
        const word = found && (yield* expect(w.whitespace, found.next));
        return yield* finish(
          {
            _tag: "XmlParseCall" as const,
            expression: operand.value,
            option: option.value as XmlParseCall["option"],
            ...(found === undefined ? {} : { whitespace: found.value as "PRESERVE" | "STRIP" }),
          },
          "XmlParseCall",
          cursor,
          word?.next ?? operand.next,
          operand.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (!documentOrContent.some(([, option]) => option === value.option)) {
          return yield* encodeError(`Unknown XMLPARSE option: ${String(value.option)}`);
        }
        if (value.whitespace !== undefined && !["PRESERVE", "STRIP"].includes(value.whitespace)) {
          return yield* encodeError(`Unknown XMLPARSE whitespace: ${String(value.whitespace)}`);
        }
        return `XMLPARSE(${value.option} ${yield* expression.encode(value.expression)}${
          value.whitespace === undefined ? "" : ` ${value.whitespace} WHITESPACE`
        })`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.xmlparse),
  };

  const XmlSerializeCall: ExpressionMember<XmlSerializeCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlserialize, cursor);
        const option = yield* documentOption(open.next);
        const operand = yield* expect(expression, option.next);
        const as = yield* expect(w.as, operand.next);
        const type = yield* expect(typeName, as.next);
        if ((type.value as { readonly dimensions?: readonly unknown[] }).dimensions !== undefined) {
          return yield* rejectAt(as.next, "a type without array bounds");
        }
        const no = yield* attempt(w.no, type.next);
        const indent = yield* attempt(w.indent, no?.next ?? type.next);
        if (no !== undefined && indent === undefined) {
          return yield* rejectAt(no.next, "INDENT");
        }
        return yield* finish(
          {
            _tag: "XmlSerializeCall" as const,
            expression: operand.value,
            ...(indent === undefined ? {} : { indent: no === undefined }),
            option: option.value as XmlSerializeCall["option"],
            type: type.value,
          },
          "XmlSerializeCall",
          cursor,
          indent?.next ?? type.next,
          [...operand.nodes, ...type.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (!documentOrContent.some(([, option]) => option === value.option)) {
          return yield* encodeError(`Unknown XMLSERIALIZE option: ${String(value.option)}`);
        }
        if (value.indent !== undefined && !isBoolean(value.indent)) {
          return yield* encodeError("XMLSERIALIZE indent is true or false");
        }
        return `XMLSERIALIZE(${value.option} ${yield* expression.encode(value.expression)} AS ${yield* typeName.encode(value.type)}${
          value.indent === undefined ? "" : value.indent ? " INDENT" : " NO INDENT"
        })`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.xmlserialize),
  };

  const XmlExistsCall: ExpressionMember<XmlExistsCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.xmlexists, cursor);
        const path = yield* expect(atPrimary, open.next);
        const passing = yield* passingValue(atPrimary, path.next);
        return yield* finish(
          { _tag: "XmlExistsCall" as const, passing: passing.value, path: path.value },
          "XmlExistsCall",
          cursor,
          passing.next,
          [...path.nodes, ...passing.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        return `XMLEXISTS(${yield* atPrimary.encode(value.path)} PASSING ${yield* atPrimary.encode(value.passing)})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.xmlexists),
  };

  /** `IS [NOT] DOCUMENT`. */
  const isDocument = make<{ readonly negated: boolean }>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* w.is.decode(cursor);
        const not = yield* attempt(w.not, is.next);
        const document = yield* attempt(w.document, not?.next ?? is.next);
        if (document === undefined) {
          return yield* Effect.fail(parseError(cursor, "IS"));
        }
        return read({ negated: not !== undefined }, document.next);
      }),
    encode: () => encodeError("An operator is written by the member of its node"),
  });
  const IsDocumentExpression: InfixMember<IsDocumentExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, { readonly negated: boolean }>({
      binding: () => precedence.is,
      operator: isDocument,
      postfix: true,
      read: (start, left, found) =>
        Effect.succeed(
          built(
            "IsDocumentExpression",
            {
              _tag: "IsDocumentExpression",
              expression: left.value,
              negated: found.value.negated,
            },
            start,
            found.next,
            left.nodes,
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!isBoolean(value.negated)) {
          return yield* encodeError("Invalid IS DOCUMENT");
        }
        return `${yield* atAboveIs.encode(value.expression)} IS ${value.negated ? "NOT " : ""}DOCUMENT`;
      }),
    precedence: precedence.is,
  };

  return {
    IsDocumentExpression,
    XmlConcatCall,
    XmlElementCall,
    XmlExistsCall,
    XmlForestCall,
    XmlParseCall,
    XmlPiCall,
    XmlRootCall,
    XmlSerializeCall,
  };
};
