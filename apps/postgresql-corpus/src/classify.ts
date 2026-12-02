// Stable form keys for rejected statements. The dialect names unsupported clauses in its
// messages; other rejections are classified by leading keywords with the table below.
import type { SplitStatement } from "./split.ts";

/** `environment` forms set up a session or ownership; they are listed apart, never dropped. */
export type FormCategory = "environment" | "schema";

export interface Form {
  readonly category: FormCategory;
  readonly key: string;
}

const unsupportedPattern = /\(([^()]+?) (?:is|are) not supported\)/;

/** The rejections of a type by its name, whose form key is the name or the quoting. */
const typePattern = /\(type ([^()\s]+) is not supported yet\)/;
const quotedTypePattern = /\(the quoted spelling "[^"]*" of a built-in or extension type /;

/**
 * The `<what>` of a dialect `(<what> is|are not supported)` message, normalized, or the type of a
 * type-name rejection. The generic `(other statements are not supported)` names no form, so
 * leading keywords decide instead.
 */
export const unsupportedForm = (message: string): string | undefined => {
  if (quotedTypePattern.test(message)) {
    return "quoted built-in type names";
  }
  const what = typePattern.exec(message)?.[1] ?? unsupportedPattern.exec(message)?.[1];
  return what === undefined || /^other statements$/i.test(what.trim())
    ? undefined
    : what
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^(?:a|an|the) /i, "");
};

/**
 * Significant tokens of a statement: words upper-cased, quoted identifiers as `"…"`, strings
 * as `'…'`, dollar-quoted bodies as `$…$`, and other characters one by one. Comments are skipped.
 */
export const tokens = (text: string): string[] => {
  const result: string[] = [];
  const pattern =
    /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|[Ee]?'(?:[^']|'')*'?|"(?:[^"]|"")*"?|(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)[\s\S]*?(?:\1|$)|[A-Za-z_][A-Za-z0-9_$]*|\d+(?:\.\d+)?|./g;
  for (const match of text.matchAll(pattern)) {
    const token = match[0];
    if (/^\s/.test(token) || token.startsWith("--") || token.startsWith("/*")) {
      continue;
    }
    if (token.startsWith('"')) {
      result.push('"…"');
    } else if (/^[Ee]?'/.test(token)) {
      result.push("'…'");
    } else if (token.startsWith("$") && token.length > 1) {
      result.push("$…$");
    } else {
      result.push(/^[A-Za-z_]/.test(token) ? token.toUpperCase() : token);
    }
  }
  return result;
};

/** Object kinds named after CREATE, ALTER, DROP and COMMENT ON, longest first. */
const objectKinds = [
  "EVENT TRIGGER",
  "FOREIGN DATA WRAPPER",
  "FOREIGN TABLE",
  "MATERIALIZED VIEW",
  "OPERATOR CLASS",
  "OPERATOR FAMILY",
  "TEXT SEARCH CONFIGURATION",
  "TEXT SEARCH DICTIONARY",
  "DEFAULT PRIVILEGES",
  "AGGREGATE",
  "CAST",
  "COLLATION",
  "COLUMN",
  "CONSTRAINT",
  "CONVERSION",
  "DATABASE",
  "DOMAIN",
  "EXTENSION",
  "FUNCTION",
  "INDEX",
  "LANGUAGE",
  "OPERATOR",
  "POLICY",
  "PROCEDURE",
  "PUBLICATION",
  "ROLE",
  "RULE",
  "SCHEMA",
  "SEQUENCE",
  "SERVER",
  "STATISTICS",
  "SUBSCRIPTION",
  "TABLE",
  "TABLESPACE",
  "TRIGGER",
  "TYPE",
  "USER",
  "VIEW",
].map((kind) => kind.split(" "));

/** Modifiers between CREATE and the object kind that do not change the form. */
const createModifiers = new Set([
  "CONSTRAINT",
  "GLOBAL",
  "LOCAL",
  "OR",
  "PROCEDURAL",
  "RECURSIVE",
  "REPLACE",
  "TEMP",
  "TEMPORARY",
  "TRUSTED",
  "UNIQUE",
  "UNLOGGED",
]);

const objectKindAt = (words: readonly string[], index: number): string | undefined => {
  const kind = objectKinds.find((parts) => parts.every((part, i) => words[index + i] === part));
  return kind?.join(" ");
};

/** Index after the (possibly qualified) name starting at `index`. */
const skipName = (words: readonly string[], index: number): number => {
  let i = index + 1;
  while (words[i] === "." && words[i + 1] !== undefined) {
    i += 2;
  }
  return i;
};

const isKeyword = (word: string | undefined): word is string =>
  word !== undefined && /^[A-Z_][A-Z0-9_$]*$/.test(word);

const environment = (key: string): Form => ({ category: "environment", key });
const schemaForm = (key: string): Form => ({ category: "schema", key });

const createForm = (words: readonly string[]): Form => {
  let i = 1;
  // `CREATE CONSTRAINT TRIGGER` stays a trigger; `CREATE UNIQUE INDEX` stays an index.
  while (createModifiers.has(words[i]!) && objectKindAt(words, i) === undefined) {
    i++;
  }
  if (words[i] === "CONSTRAINT" && words[i + 1] === "TRIGGER") {
    i++;
  }
  const kind = objectKindAt(words, i);
  if (kind === undefined) {
    return schemaForm(`other: ${words.slice(0, 2).join(" ")}`);
  }
  if (kind === "TYPE") {
    const as = words.indexOf("AS", i);
    const variant = as === -1 ? undefined : words[as + 1] === "(" ? "(composite)" : words[as + 1];
    return schemaForm(variant === undefined ? "CREATE TYPE" : `CREATE TYPE … AS ${variant}`);
  }
  return schemaForm(`CREATE ${kind}`);
};

/**
 * The action of `ALTER COLUMN`, without the operands that follow it: `TYPE varchar(10)` is
 * `TYPE`, `SET DATA TYPE text` is `SET DATA TYPE`, `SET NOT NULL` keeps its three keywords.
 */
const alterColumnAction = (rest: readonly string[]): string => {
  const [first, second] = rest;
  if (first === "TYPE") {
    return "TYPE";
  }
  if (first === "SET" && second === "DATA") {
    return "SET DATA TYPE";
  }
  if ((first === "SET" || first === "DROP") && second === "NOT") {
    return `${first} NOT NULL`;
  }
  return rest.slice(0, 2).filter(isKeyword).join(" ");
};

/** Statements keyed by their first keyword alone: data changes, `DO` blocks, transaction control. */
const firstKeywordStatements = new Set([
  "BEGIN",
  "COMMIT",
  "DELETE",
  "DO",
  "END",
  "INSERT",
  "ROLLBACK",
  "TRUNCATE",
  "UPDATE",
  "WITH",
]);

const alterTableForm = (words: readonly string[], kind: string, at: number): Form => {
  let i = at;
  for (const optional of ["IF", "EXISTS", "ONLY"]) {
    if (words[i] === optional) {
      i++;
    }
  }
  i = skipName(words, i);
  if (words[i] === "*") {
    i++;
  }
  const prefix = `ALTER ${kind} …`;
  if (words.includes("OWNER") && words[words.indexOf("OWNER") + 1] === "TO") {
    return environment(`${prefix} OWNER TO`);
  }
  const action = words[i];
  if (action === "ALTER") {
    let j = i + 1;
    if (words[j] === "COLUMN") {
      j++;
    }
    j = skipName(words, j);
    return schemaForm(`${prefix} ALTER COLUMN … ${alterColumnAction(words.slice(j))}`.trimEnd());
  }
  if (action === "ADD") {
    const next = words[i + 1];
    const constraint = ["CHECK", "CONSTRAINT", "EXCLUDE", "FOREIGN", "PRIMARY", "UNIQUE"];
    return schemaForm(
      `${prefix} ADD ${next !== undefined && constraint.includes(next) ? next : "COLUMN"}`,
    );
  }
  const rest = words.slice(i, i + 2).filter(isKeyword);
  return schemaForm(`${prefix} ${rest.join(" ")}`.trimEnd());
};

const alterForm = (words: readonly string[]): Form => {
  const kind = objectKindAt(words, 1);
  if (kind === undefined) {
    return schemaForm(`other: ${words.slice(0, 2).join(" ")}`);
  }
  const at = 1 + kind.split(" ").length;
  if (["FOREIGN TABLE", "MATERIALIZED VIEW", "TABLE", "VIEW"].includes(kind)) {
    return alterTableForm(words, kind, at);
  }
  const owner = words.indexOf("OWNER");
  if (owner !== -1 && words[owner + 1] === "TO") {
    return environment(`ALTER ${kind} … OWNER TO`);
  }
  if (kind === "SEQUENCE") {
    const owned = words.indexOf("OWNED");
    if (owned !== -1 && words[owned + 1] === "BY") {
      return schemaForm("ALTER SEQUENCE … OWNED BY");
    }
  }
  if (kind === "DEFAULT PRIVILEGES") {
    return environment("ALTER DEFAULT PRIVILEGES");
  }
  return schemaForm(`ALTER ${kind}`);
};

/**
 * The form of a statement rejected without an unsupported-clause name, from its leading
 * keywords. Unknown statements fall back to `other: <first two keywords>`.
 */
export const keywordForm = (statement: Pick<SplitStatement, "kind" | "text">): Form => {
  if (statement.kind === "meta") {
    return environment("psql meta-command");
  }
  const words = tokens(statement.text);
  const first = words[0];
  switch (first) {
    case "ALTER":
      return alterForm(words);
    case "COMMENT":
      return schemaForm("COMMENT ON");
    case "CREATE":
      return createForm(words);
    case "DROP": {
      const kind = objectKindAt(words, 1);
      return schemaForm(kind === undefined ? "other: DROP" : `DROP ${kind}`);
    }
    case "GRANT":
    case "RESET":
    case "REVOKE":
    case "SET":
      return environment(first);
    case "SELECT": {
      const at = words[1] === "PG_CATALOG" && words[2] === "." ? 3 : 1;
      if (words[at] === "SET_CONFIG") {
        return environment("SELECT pg_catalog.set_config");
      }
      return schemaForm("SELECT");
    }
    default:
      return first !== undefined && firstKeywordStatements.has(first)
        ? schemaForm(first)
        : schemaForm(`other: ${words.slice(0, 2).join(" ")}`.trimEnd());
  }
};

/** The form of a statement that `dialect.parse` rejected with `message`. */
export const classify = (
  statement: Pick<SplitStatement, "kind" | "text">,
  message: string,
): Form => {
  const keyword = keywordForm(statement);
  if (keyword.category === "environment") {
    return keyword;
  }
  const unsupported = unsupportedForm(message);
  return unsupported === undefined ? keyword : schemaForm(unsupported);
};
