/** The checks of `decimal` limits that runtime generators print (ADR 0052 Decision 7). */
import ts from "typescript";

import { constStatement, literalExpression } from "./expressions.ts";
import type { TypeScriptValueType } from "./schema.ts";

const { factory } = ts;

/**
 * Decimal text in plain notation with at most `digits − scale` integral digits after leading zeros
 * and `scale` fractional digits (ADR 0052 Decision 3).
 */
export const decimalPattern = (digits: number, scale: number): RegExp => {
  const zeros = scale - digits;
  // With `scale > digits`, the first `scale − digits` fractional digits must be zeros.
  const fraction = zeros > 0 ? `(?:0{0,${zeros}}|0{${zeros}}\\d{0,${digits}})` : `\\d{0,${scale}}`;
  return new RegExp(`^(?=[+-]?\\.?\\d)[+-]?0*\\d{0,${Math.max(-zeros, 0)}}(?:\\.${fraction})?$`);
};

const id = (name: string) => factory.createIdentifier(name);
const keyword = (kind: ts.KeywordTypeSyntaxKind) => factory.createKeywordTypeNode(kind);
const call = (target: ts.Expression, ...args: ts.Expression[]) =>
  factory.createCallExpression(target, undefined, args);
const method = (target: ts.Expression, name: string, ...args: ts.Expression[]) =>
  call(factory.createPropertyAccessExpression(target, name), ...args);
const binary = (left: ts.Expression, operator: ts.BinaryOperator, right: ts.Expression) =>
  factory.createBinaryExpression(left, operator, right);

const numberParameter = (name: string) =>
  factory.createParameterDeclaration(
    undefined,
    undefined,
    name,
    undefined,
    keyword(ts.SyntaxKind.NumberKeyword),
  );

const arrow = (
  parameters: readonly ts.ParameterDeclaration[],
  type: ts.TypeNode | undefined,
  body: ts.ConciseBody,
) => factory.createArrowFunction(undefined, undefined, parameters, type, undefined, body);

/** `const [mantissa = "", exponent = "0"] = String(v).split("e");` */
const splitExponent = () =>
  factory.createVariableStatement(
    undefined,
    factory.createVariableDeclarationList(
      [
        factory.createVariableDeclaration(
          factory.createArrayBindingPattern(
            [
              ["mantissa", ""],
              ["exponent", "0"],
            ].map(([name = "", fallback = ""]) =>
              factory.createBindingElement(undefined, undefined, name, literalExpression(fallback)),
            ),
          ),
          undefined,
          undefined,
          method(call(id("String"), id("v")), "split", literalExpression("e")),
        ),
      ],
      ts.NodeFlags.Const,
    ),
  );

/**
 * The module-local `const fitsDecimal = (digits, scale) => (v) => boolean`: whether `String(v)`,
 * the text a driver sends, fits. Non-finite numbers pass. Its module must not shadow `Math`,
 * `Number` or `String`.
 */
export const fitsDecimalDeclaration = (): ts.Statement => {
  // `mantissa.split(".")[1]?.length ?? 0`
  const fraction = binary(
    factory.createPropertyAccessChain(
      factory.createElementAccessExpression(
        method(id("mantissa"), "split", literalExpression(".")),
        1,
      ),
      factory.createToken(ts.SyntaxKind.QuestionDotToken),
      "length",
    ),
    ts.SyntaxKind.QuestionQuestionToken,
    literalExpression(0),
  );
  const bounded = binary(
    method(id("Math"), "abs", id("v")),
    ts.SyntaxKind.LessThanToken,
    binary(
      literalExpression(10),
      ts.SyntaxKind.AsteriskAsteriskToken,
      binary(id("digits"), ts.SyntaxKind.MinusToken, id("scale")),
    ),
  );
  const scaled = binary(
    binary(id("fraction"), ts.SyntaxKind.MinusToken, call(id("Number"), id("exponent"))),
    ts.SyntaxKind.LessThanEqualsToken,
    id("scale"),
  );
  const body = factory.createBlock(
    [
      splitExponent(),
      constStatement("fraction", fraction),
      factory.createReturnStatement(
        binary(
          factory.createPrefixUnaryExpression(
            ts.SyntaxKind.ExclamationToken,
            method(id("Number"), "isFinite", id("v")),
          ),
          ts.SyntaxKind.BarBarToken,
          factory.createParenthesizedExpression(
            binary(bounded, ts.SyntaxKind.AmpersandAmpersandToken, scaled),
          ),
        ),
      ),
    ],
    true,
  );
  return constStatement(
    "fitsDecimal",
    arrow(
      [numberParameter("digits"), numberParameter("scale")],
      undefined,
      arrow([numberParameter("v")], keyword(ts.SyntaxKind.BooleanKeyword), body),
    ),
  );
};

/** `fitsDecimal(digits, scale)` */
export const fitsDecimalCall = (digits: number, scale: number): ts.CallExpression =>
  call(id("fitsDecimal"), literalExpression(digits), literalExpression(scale));

/** The primitive a limited value stands on, through a brand or a named brand. */
export const basePrimitive = (
  value: TypeScriptValueType,
  named: ReadonlyMap<string, TypeScriptValueType>,
): string | undefined => {
  switch (value.kind) {
    case "primitive":
      return value.name;
    case "brand":
      return basePrimitive(value.base, named);
    case "named": {
      const target = named.get(value.id);
      return target && basePrimitive(target, named);
    }
    default:
      return undefined;
  }
};
