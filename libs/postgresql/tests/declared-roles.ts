import { dialect } from "../src/index.ts";

// A role must be declared (ADR 0074 Decision 3.2). A replay test that is not about roles puts a
// `DECLARE EXTERNAL ROLE` for each role its statements name before them, with `withRoles`.
const word = String.raw`"(?:[^"]|"")+"|[A-Za-z_][\w$]*`;
const lists = [
  new RegExp(String.raw`\bOWNER\s+TO\s+(${word})`, "gi"),
  new RegExp(String.raw`\bAUTHORIZATION\s+(${word})`, "gi"),
  new RegExp(String.raw`\bOWNED\s+BY\s+(${word})(?![\w$"]|\s*\.)((?:\s*,\s*(?:${word}))*)`, "gi"),
  new RegExp(String.raw`\bUSER\s+MAPPING\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?FOR\s+(${word})`, "gi"),
  new RegExp(
    String.raw`\b(?:CREATE|ALTER)\s+POLICY\b[^;]*?\bTO\s+(${word})((?:\s*,\s*(?:${word}))*)`,
    "gi",
  ),
];
const builtinWords = new Set(
  ["current_user", "current_role", "session_user", "user", "public", "none"].map((item) =>
    item.toLowerCase(),
  ),
);

/** The roles `sql` names, as `DECLARE EXTERNAL ROLE` writes them. */
const rolesIn = (sql: string): readonly string[] => {
  const found = new Set<string>();
  for (const pattern of lists) {
    for (const match of sql.matchAll(pattern)) {
      const written = [match[1]!, ...(match[2]?.match(new RegExp(word, "g")) ?? [])];
      for (const item of written) {
        const name = item.startsWith('"')
          ? item.slice(1, -1).replaceAll('""', '"')
          : item.toLowerCase();
        if (!builtinWords.has(name.toLowerCase()) && !name.startsWith("pg_")) {
          found.add(/^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`);
        }
      }
    }
  }
  // A text that declares a role already, such as a model written back, is left as it is.
  for (const match of sql.matchAll(
    new RegExp(String.raw`\bDECLARE\s+EXTERNAL\s+ROLE\s+(${word})`, "gi"),
  )) {
    found.delete(match[1]!);
  }
  // Sorted, as a model written back declares them.
  return [...found].toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
};

/** `sql` after the declarations of the roles it names. */
export const withRoles = (sql: string): string =>
  `${rolesIn(sql)
    .map((role) => `DECLARE EXTERNAL ROLE ${role};`)
    .join(" ")} ${sql}`.trimStart();

/** `dialect.parse` of `sql` after the declarations of the roles it names. */
export const parseWithRoles = (sql: string) => dialect.parse(withRoles(sql));

/** The number of declarations `withRoles` puts before `sql`. */
export const declarationCount = (sql: string): number => rolesIn(sql).length;

/** `sql` without the declarations of externals, which the engine does not know (a model written back). */
export const withoutDeclarations = (sql: string): string =>
  sql.replace(/^DECLARE EXTERNAL (?:ROLE|DATABASE|TABLESPACE) .*;\n?/gm, "");
