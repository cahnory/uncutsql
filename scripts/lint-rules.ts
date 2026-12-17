// verbatimModuleSyntax requires type markers, but permits inline markers in exports.
// oxlint's built-in import/consistent-type-specifier-style only covers imports.
//
// Shipped code fails through Effect's error channel, never by throwing: see "no-throw" below.
//
// Tests resolve the files they read from their own location, so scripts/test-impacted.ts can see
// which tests a changed file concerns: a path relative to the working directory names no file.
//
// An `infer` binding never takes the name of a module-scope declaration or import: see
// "infer-shadows-module" below.

interface ExportSpecifier {
  exportKind: "type" | "value";
}

interface Node {
  type: string;
}

interface ImportDeclaration extends Node {
  source: { value: string };
  specifiers: (Node & { imported?: { name?: string }; local: { name: string } })[];
}

interface Argument extends Node {
  properties?: (Node & { key?: Node & { name?: string } })[];
  quasis?: { value: { cooked: string } }[];
  value?: unknown;
}

interface CallExpression extends Node {
  arguments: (Argument | CallExpression)[];
  callee: Node & {
    name?: string;
    object?: Node & { name?: string };
    property?: Node & { name?: string };
  };
}

interface MemberExpression extends Node {
  object: Node & { name?: string };
  property: Node & { name?: string };
}

interface Declaration extends Node {
  declaration?: Declaration | null;
  declarations?: { id: Node & { name?: string } }[];
  id?: (Node & { name?: string }) | null;
  specifiers?: { local: { name: string } }[];
}

interface InferType extends Node {
  typeParameter: { name: string | { name: string } };
}

interface RuleContext {
  report(descriptor: { message: string; node: Node }): void;
}

const pathModules = new Set([
  "fs",
  "fs/promises",
  "node:fs",
  "node:fs/promises",
  "node:path",
  "path",
]);

/** Functions of pathModules whose first argument is a path read from (or resolved against) disk. */
const diskFunctions = new Set([
  "access",
  "accessSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "createReadStream",
  "existsSync",
  "glob",
  "globSync",
  "lstat",
  "lstatSync",
  "opendir",
  "opendirSync",
  "readdir",
  "readdirSync",
  "readFile",
  "readFileSync",
  "realpath",
  "realpathSync",
  "resolve",
  "stat",
  "statSync",
]);

/** The functions of pathModules the rule knows, `join` only building a path for the others. */
const pathFunctions = new Set([...diskFunctions, "join"]);

/** The name of the pathModules function `node` calls, given the local names imported from them. */
function calledFunction(
  node: CallExpression,
  functions: Map<string, string>,
  namespaces: Set<string>,
) {
  const { callee } = node;
  if (callee.type === "Identifier") {
    return functions.get(callee.name!);
  }
  if (callee.type === "MemberExpression" && namespaces.has(callee.object?.name ?? "")) {
    return callee.property?.name;
  }
  return undefined;
}

/** The leading text of the path `argument` gives, when a literal (possibly joined) gives it. */
function leadingText(
  argument: Argument | CallExpression | undefined,
  functions: Map<string, string>,
  namespaces: Set<string>,
): string | undefined {
  if (argument?.type === "Literal") {
    const { value } = argument as Argument;
    return typeof value === "string" ? value : undefined;
  }
  if (argument?.type === "TemplateLiteral") {
    return (argument as Argument).quasis?.[0]?.value.cooked;
  }
  if (
    argument?.type === "CallExpression" &&
    calledFunction(argument as CallExpression, functions, namespaces) === "join"
  ) {
    return leadingText((argument as CallExpression).arguments[0], functions, namespaces);
  }
  return undefined;
}

/** Whether an argument of `node` is an options object with a `cwd`: the path is relative to it. */
function hasCwd(node: CallExpression) {
  return node.arguments.some(
    (argument) =>
      argument.type === "ObjectExpression" &&
      (argument as Argument).properties?.some((property) => property.key?.name === "cwd"),
  );
}

/** The names a module-scope statement declares or imports. */
function declaredNames(statement: Declaration): string[] {
  if (statement.type === "ImportDeclaration") {
    return (statement.specifiers ?? []).map((specifier) => specifier.local.name);
  }
  if (statement.declaration) {
    return declaredNames(statement.declaration);
  }
  if (statement.declarations) {
    return statement.declarations.flatMap(({ id }) => (id.name ? [id.name] : []));
  }
  return statement.id?.name ? [statement.id.name] : [];
}

/** Effect members that turn a typed failure into a defect, i.e. a throw. */
const defectMembers = new Set(["die", "dieMessage", "orDie", "orDieWith"]);

/** What `Effect.runSync(…)` may run: an effect whose failure is captured as a value. */
const capturedFailure = new Set(["exit", "option", "result"]);

function effectMember(node: Node | undefined, names: Set<string>) {
  const member = node as MemberExpression | undefined;
  return (
    member?.type === "MemberExpression" &&
    member.object.name === "Effect" &&
    names.has(member.property.name ?? "")
  );
}

export default {
  meta: { name: "workspace" },
  rules: {
    /**
     * tsdown's declaration bundler renames a module-scope type whose name another file also
     * declares (`Columns` -> `Columns$1`), and rewrites the references to an `infer Columns` of the
     * same module along with it, but not the binding: the bundled type then reads the module-scope
     * one, an error at best, a wrong type without a word at worst.
     */
    "infer-shadows-module": {
      create(context: RuleContext) {
        const names = new Set<string>();
        return {
          Program(node: Node & { body: Declaration[] }) {
            for (const statement of node.body) {
              for (const name of declaredNames(statement)) {
                names.add(name);
              }
            }
          },
          TSInferType(node: InferType) {
            const { name } = node.typeParameter;
            const text = typeof name === "string" ? name : name.name;
            if (names.has(text)) {
              context.report({
                message: `'infer ${text}' shares its name with a declaration or import of this module: the bundled .d.ts would read that one. Rename the binding.`,
                node,
              });
            }
          },
        };
      },
    },
    /**
     * Failures travel in Effect's error channel as tagged errors. A justified exception (a third
     * party API that only understands throwing, an invariant on static arguments) disables this
     * rule on its line and gives the reason: `// oxlint-disable-next-line workspace/no-throw -- …`.
     */
    "no-throw": {
      create(context: RuleContext) {
        return {
          CallExpression(node: CallExpression) {
            if (!effectMember(node.callee, new Set(["runSync"]))) {
              return;
            }
            const [argument] = node.arguments;
            const captured =
              argument?.type === "CallExpression" &&
              effectMember((argument as CallExpression).callee, capturedFailure);
            if (!captured) {
              context.report({
                message:
                  "Effect.runSync throws on failure: run Effect.result(…), Effect.option(…) or Effect.exit(…) and handle the failure.",
                node,
              });
            }
          },
          MemberExpression(node: MemberExpression) {
            if (effectMember(node, defectMembers)) {
              context.report({
                message: `Effect.${node.property.name} turns a failure into a defect: fail with a tagged error instead.`,
                node,
              });
            } else if (
              node.object.name === "Schema" &&
              (node.property.name ?? "").endsWith("Sync")
            ) {
              context.report({
                message: `Schema.${node.property.name} throws: use its Effect or Result variant.`,
                node,
              });
            }
          },
          ThrowStatement(node: Node) {
            context.report({
              message:
                "Do not throw: fail with a tagged error through Effect (Effect.fail, yield*).",
              node,
            });
          },
        };
      },
    },
    "separate-type-exports": {
      create(context: RuleContext) {
        return {
          ExportSpecifier(node: ExportSpecifier & Node) {
            if (node.exportKind === "type") {
              context.report({
                message: "Move this type to a separate export type declaration.",
                node,
              });
            }
          },
        };
      },
    },
    "test-paths-from-file": {
      create(context: RuleContext) {
        const functions = new Map<string, string>();
        const namespaces = new Set<string>();
        return {
          CallExpression(node: CallExpression) {
            const called = calledFunction(node, functions, namespaces);
            if (!diskFunctions.has(called ?? "") || hasCwd(node)) {
              return;
            }
            const path = leadingText(node.arguments[0], functions, namespaces);
            // An empty leading text is a template starting with an expression: nothing to tell.
            if (path && !path.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(path)) {
              context.report({
                message:
                  "Resolve this path from the file: join(import.meta.dirname, …) or new URL(…, import.meta.url).",
                node,
              });
            }
          },
          ImportDeclaration(node: ImportDeclaration) {
            if (!pathModules.has(node.source.value)) {
              return;
            }
            for (const specifier of node.specifiers) {
              if (specifier.type !== "ImportSpecifier") {
                namespaces.add(specifier.local.name);
              } else if (pathFunctions.has(specifier.imported?.name ?? "")) {
                functions.set(specifier.local.name, specifier.imported!.name!);
              }
            }
          },
        };
      },
    },
  },
};
