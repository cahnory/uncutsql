// `COPY` in replay (ADR 0075 Decision 8, planner decisions C3 to C6 of PGS-05): the statement a
// `COPY … TO` runs, the insert a `COPY … FROM` is, and PostgreSQL 18's refusals of the column
// lists, conditions and options.
import { tableKey } from "@uncutsql/core";
import type { DatabaseTrigger, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CopyFrom, CopyStatement, CopyTo } from "../codecs/copy.ts";
import { subqueryTags } from "../codecs/expression/types.ts";
import type { Statement } from "../codecs/schema.ts";
import type { Insert, QueryStatement } from "../codecs/session-data.ts";
import { encodingName } from "./builtin-catalog.ts";
import { setReturningCall } from "./policies.ts";

/**
 * The statement `COPY (query) TO` runs, `statement` itself otherwise: what every reader of a
 * statement's calls, names, cursors and labels reads.
 */
export const copiedStatement = (statement: Statement): Statement =>
  statement._tag === "CopyTo" && statement.query !== undefined ? statement.query : statement;

/** What `COPY table TO` runs: `SELECT columns FROM ONLY table` (C4). */
export const copiedTable = (
  { name, schema }: Pick<CopyTo, "name" | "schema">,
  /** `undefined` where they are unknown: every column. */
  columns: readonly string[] | undefined,
): QueryStatement => ({
  _tag: "QueryStatement",
  query: {
    _tag: "Query",
    body: {
      _tag: "SelectCore",
      columns: columns?.map((column) => ({
        _tag: "ExpressionColumn",
        expression: { _tag: "ColumnReference", column },
      })) ?? [{ _tag: "AllColumns" }],
      distinct: false,
      from: {
        _tag: "TableReference",
        only: true,
        table: name!,
        ...(schema === undefined ? {} : { schema }),
      },
    },
  },
});

/**
 * The `INSERT` with the columns `COPY … FROM` writes and no source: each listed column gets a value
 * that is not known, the others their default. It is read for its values only: PostgreSQL applies no
 * rewrite rule to `COPY` and always takes the value supplied for an identity column.
 */
export const copyInsert = ({ name, schema }: CopyFrom, columns: readonly string[]): Insert => ({
  _tag: "Insert",
  columns: columns.map((column) => ({ column })),
  name,
  ...(schema === undefined ? {} : { schema }),
});

/** Whether the view `identity` has an `INSTEAD OF INSERT` trigger, which `COPY … FROM` needs. */
export const hasInsteadOfInsert = (
  triggers: ReadonlyMap<string, DatabaseTrigger>,
  identity: TableIdentity,
): boolean =>
  [...triggers.values()].some(({ definition, target }) => {
    const { events, timing } = definition as {
      readonly events: readonly string[];
      readonly timing: string;
    };
    return (
      tableKey(target) === tableKey(identity) &&
      timing === "instead of" &&
      events.includes("insert")
    );
  });

const hasSubquery = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(hasSubquery)
    : isRecord(node) &&
      (subqueryTags.has(node["_tag"] as string) || Object.values(node).some(hasSubquery));

/**
 * Why PostgreSQL refuses the subquery or set-returning call of a `COPY … FROM … WHERE`; aggregate and
 * window calls are refused with those of every statement.
 */
export const copyWhereRefusal = (
  where: unknown,
  declaresFunction: (name: string) => boolean,
): CopyRefusal | undefined => {
  if (hasSubquery(where)) {
    return incompatible("cannot use subquery in COPY FROM WHERE condition");
  }
  return setReturningCall(where, declaresFunction) === undefined
    ? undefined
    : incompatible("set-returning functions are not allowed in COPY FROM WHERE conditions");
};

/** A column of what is copied: of the table, or of the query's result. */
export interface CopiedColumn {
  readonly generated?: boolean;
  readonly name: string;
}

export interface CopyRefusal {
  readonly code: "DuplicateColumn" | "IncompatibleChange" | "UndeclaredColumn";
  readonly message: string;
}

const incompatible = (message: string): CopyRefusal => ({ code: "IncompatibleChange", message });

/** The columns `COPY` takes without a list: those that are not generated. */
export const copiedColumns = (columns: readonly CopiedColumn[]): readonly string[] =>
  columns.filter((column) => column.generated !== true).map((column) => column.name);

/** `CopyGetAttnums`: why PostgreSQL refuses a column list of the relation, if it does. */
export const copyColumnRefusal = (
  written: readonly string[],
  columns: readonly CopiedColumn[],
  relation?: string,
): CopyRefusal | undefined => {
  const seen = new Set<string>();
  for (const name of written) {
    const found = columns.find((column) => column.name === name);
    if (found?.generated === true) {
      return incompatible(`column "${name}" is a generated column`);
    }
    if (found === undefined) {
      const of = relation === undefined ? "" : ` of relation "${relation}"`;
      return { code: "UndeclaredColumn", message: `column "${name}"${of} does not exist` };
    }
    if (seen.has(name)) {
      return { code: "DuplicateColumn", message: `column "${name}" specified more than once` };
    }
    seen.add(name);
  }
  return undefined;
};

const bytes = (value: string): number => new TextEncoder().encode(value).length;
const lineBreak = /[\r\n]/;

/** The refusals of `ProcessCopyOptions`, in its order. */
const processOptions = ({ options = {}, ...statement }: CopyStatement): string | undefined => {
  const from = statement._tag === "CopyFrom";
  const binary = options.format === "binary";
  const csv = options.format === "csv";
  const inMode = (name: string) => `cannot specify ${name} in BINARY mode`;
  const requiresCsv = (name: string) => `COPY ${name} requires CSV mode`;
  const wrongWay = (name: string) =>
    `COPY ${name} cannot be used with COPY ${from ? "FROM" : "TO"}`;
  const inSpecification = (who: string, where: string) =>
    `${who} character must not appear in the ${where} specification`;
  if (options.header === "match" && !from) {
    return 'cannot use "match" with HEADER in COPY TO';
  }
  if (options.onError !== undefined && !from) {
    return wrongWay("ON_ERROR");
  }
  if (options.encoding !== undefined && encodingName(options.encoding) === undefined) {
    return 'argument to option "encoding" must be a valid encoding name';
  }
  if (binary) {
    for (const [name, value] of [
      ["DELIMITER", options.delimiter],
      ["NULL", options.null],
      ["DEFAULT", options.default],
    ] as const) {
      if (value !== undefined) {
        return inMode(name);
      }
    }
  }
  const delimiter = options.delimiter ?? (csv ? "," : "\t");
  const nullText = options.null ?? (csv ? "" : "\\N");
  const quote = options.quote ?? '"';
  const defaultText = options.default;
  if (bytes(delimiter) !== 1) {
    return "COPY delimiter must be a single one-byte character";
  }
  if (lineBreak.test(delimiter)) {
    return "COPY delimiter cannot be newline or carriage return";
  }
  if (lineBreak.test(nullText)) {
    return "COPY null representation cannot use newline or carriage return";
  }
  if (defaultText !== undefined && lineBreak.test(defaultText)) {
    return "COPY default representation cannot use newline or carriage return";
  }
  if (!csv && "\\.abcdefghijklmnopqrstuvwxyz0123456789".includes(delimiter)) {
    return `COPY delimiter cannot be "${delimiter}"`;
  }
  if (binary && (options.header ?? false) !== false) {
    return inMode("HEADER");
  }
  if (!csv && options.quote !== undefined) {
    return requiresCsv("QUOTE");
  }
  if (csv && bytes(quote) !== 1) {
    return "COPY quote must be a single one-byte character";
  }
  if (csv && delimiter === quote) {
    return "COPY delimiter and quote must be different";
  }
  if (!csv && options.escape !== undefined) {
    return requiresCsv("ESCAPE");
  }
  if (csv && bytes(options.escape ?? quote) !== 1) {
    return "COPY escape must be a single one-byte character";
  }
  for (const [name, value, direction] of [
    ["FORCE_QUOTE", options.forceQuote, false],
    ["FORCE_NOT_NULL", options.forceNotNull, true],
    ["FORCE_NULL", options.forceNull, true],
  ] as const) {
    if (value !== undefined && !csv) {
      return requiresCsv(name);
    }
    if (value !== undefined && from !== direction) {
      return wrongWay(name);
    }
  }
  if (nullText.includes(delimiter)) {
    return inSpecification("COPY delimiter", "NULL");
  }
  if (csv && nullText.includes(quote)) {
    return inSpecification("CSV quote", "NULL");
  }
  if (options.freeze === true && !from) {
    return wrongWay("FREEZE");
  }
  if (defaultText !== undefined) {
    if (!from) {
      return wrongWay("DEFAULT");
    }
    if (defaultText.includes(delimiter)) {
      return inSpecification("COPY delimiter", "DEFAULT");
    }
    if (csv && defaultText.includes(quote)) {
      return inSpecification("CSV quote", "DEFAULT");
    }
    if (defaultText === nullText) {
      return "NULL specification and DEFAULT specification cannot be the same";
    }
  }
  if (binary && options.onError === "ignore") {
    return "only ON_ERROR STOP is allowed in BINARY mode";
  }
  return options.rejectLimit !== undefined && options.onError !== "ignore"
    ? "COPY REJECT_LIMIT requires ON_ERROR to be set to IGNORE"
    : undefined;
};

/**
 * Why PostgreSQL refuses the options of `statement`: `ProcessCopyOptions`, then the `FORCE_*`
 * columns of `columns`, which are not checked where they are unknown (`undefined`). `relation` is
 * the name of the table, absent for a query.
 */
export const copyOptionRefusal = (
  statement: CopyStatement,
  columns: readonly CopiedColumn[] | undefined,
  relation?: string,
): CopyRefusal | undefined => {
  const refused = processOptions(statement);
  if (refused !== undefined) {
    return incompatible(refused);
  }
  if (columns === undefined) {
    return undefined;
  }
  const copied = statement.columns ?? copiedColumns(columns);
  const { forceNotNull, forceNull, forceQuote } = statement.options ?? {};
  for (const [option, written] of [
    ["FORCE_QUOTE", forceQuote],
    ["FORCE_NOT_NULL", forceNotNull],
    ["FORCE_NULL", forceNull],
  ] as const) {
    if (written === undefined || written === "*") {
      continue;
    }
    const unknown = copyColumnRefusal(written, columns, relation);
    if (unknown !== undefined) {
      return unknown;
    }
    const other = written.find((name) => !copied.includes(name));
    if (other !== undefined) {
      return incompatible(`${option} column "${other}" not referenced by COPY`);
    }
  }
  return undefined;
};
