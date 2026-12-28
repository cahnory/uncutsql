import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseVirtualTable, TypeChangeLiteral } from "@uncutsql/core";

import type { CreateIndex } from "./codecs/create-index/create-index-rule.ts";
import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import { stringLiteral } from "./codecs/string-literal.ts";
import { defaultCodecs } from "./profile-codecs.ts";
import type { ProfileCodecs } from "./profile-codecs.ts";
import type { TableIdentity } from "./schema-identity.ts";
import { foldIdentifier } from "./schema-identity.ts";
import { conversionCast, convertible, lossy } from "./type-change.ts";
import type { conversionDomain } from "./type-change.ts";

type TypeChangeGuard = { readonly constraint: string; readonly scratch: TableIdentity };

export type RebuildConversion = ReturnType<typeof conversionDomain> & {
  readonly failure?: TypeChangeGuard | { readonly literal: TypeChangeLiteral };
  readonly loss?: TypeChangeGuard;
  readonly targetColumn: string;
};

export interface RebuildTableOperation {
  readonly _tag: "RebuildTable";
  readonly after: CreateTable;
  readonly before: CreateTable;
  readonly conversions?: readonly RebuildConversion[];
  /** `before` is a new table as a draft's expand creates it, so it has no rowid to keep. */
  readonly created?: true;
  readonly indexesBefore?: readonly CreateIndex[];
  /**
   * Referenced tables rebuilt in the same closure (`referencedRebuild: "closure"`): the
   * replacement references their temporary names, its own included.
   */
  readonly references?: readonly { readonly table: string; readonly temporaryName: string }[];
  readonly renames?: readonly { readonly source: string; readonly target: string }[];
  /** The table the preflight reads, when expand renames before the rebuild. */
  readonly source?: TableIdentity;
  readonly table: TableIdentity;
  readonly temporaryName: string;
}

/** The replacement definition, referencing the closure's temporary names. */
const replacementOf = (operation: RebuildTableOperation): CreateTable => {
  const targets = new Map(
    (operation.references ?? []).map((item) => [foldIdentifier(item.table), item.temporaryName]),
  );
  if (!targets.size) {
    return operation.after;
  }
  const rename = <T extends { readonly table: string }>(clause: T): T => {
    const target = targets.get(foldIdentifier(clause.table));
    return target === undefined ? clause : { ...clause, table: target };
  };
  return {
    ...operation.after,
    columns: operation.after.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map((constraint) =>
        constraint._tag === "References"
          ? { ...constraint, references: rename(constraint.references) }
          : constraint,
      ),
    })),
    tableConstraints: operation.after.tableConstraints.map((constraint) =>
      constraint._tag === "ForeignKey"
        ? { ...constraint, references: rename(constraint.references) }
        : constraint,
    ),
  };
};

/** `schema.name`, quoted as `codecs` writes names. */
export const qualifiedTable = (
  table: TableIdentity,
  { identifier }: ProfileCodecs = defaultCodecs,
) =>
  Effect.gen(function* () {
    const schema = yield* identifier.encode(table.schema);
    const name = yield* identifier.encode(table.name);
    return `${schema}.${name}`;
  });
export const sqlString = (value: string) => stringLiteral.encode({ _tag: "StringLiteral", value });
export const hasRowid = (table: CreateTable) => !table.options?.includes("WITHOUT ROWID");
export const generated = (column: CreateTable["columns"][number]) =>
  column.constraints.some((item) => item._tag === "Generated");
const rowidAliases = ["rowid", "_rowid_", "oid"];
/** Whether the folded `name` reads the rowid of `table` because no column takes it. */
export const hiddenRowid = (table: CreateTable, name: string) =>
  rowidAliases.includes(name) &&
  !table.columns.some((column) => foldIdentifier(column.name) === name);
const rowidAlias = (table: CreateTable) => rowidAliases.find((name) => hiddenRowid(table, name));

// Only the exact INTEGER type aliases the rowid. SQLite treats inline
// PRIMARY KEY DESC differently from DESC in a table-level primary key.
export const integerPrimaryKey = (table: CreateTable) =>
  table.columns.find((column) => {
    if (!/^(?:integer|'integer'|"integer"|`integer`|\[integer\])$/i.test(column.typeName ?? "")) {
      return false;
    }
    return (
      column.constraints.some((item) => item._tag === "PrimaryKey" && item.order !== "DESC") ||
      table.tableConstraints.some(
        (item) =>
          item._tag === "PrimaryKey" &&
          item.columns.length === 1 &&
          foldIdentifier(item.columns[0]!.column) === foldIdentifier(column.name),
      )
    );
  })?.name;

/** Return explicit name-based copy columns, including accessible hidden rowids. */
export const rebuildCopy = (
  before: CreateTable,
  after: CreateTable,
  renames: readonly { readonly source: string; readonly target: string }[] = [],
  /** The rows of a new table: a copied integer primary key is the rowid. */
  created = false,
): readonly { source: string; target: string }[] | string => {
  const previous = new Map(before.columns.map((column) => [foldIdentifier(column.name), column]));
  const next = new Map(after.columns.map((column) => [foldIdentifier(column.name), column]));
  const mapping = new Map<string, string>();
  const sources = new Set<string>();
  for (const rename of renames) {
    const source = foldIdentifier(rename.source),
      target = foldIdentifier(rename.target);
    const from = previous.get(source);
    const to = next.get(target);
    if (
      !from ||
      !to ||
      previous.has(target) ||
      next.has(source) ||
      mapping.has(target) ||
      sources.has(source)
    ) {
      return "Invalid or conflicting column rename mapping";
    }
    mapping.set(target, source);
    sources.add(source);
  }
  const columns: { source: string; target: string }[] = [];
  for (const column of after.columns) {
    const old = previous.get(
      mapping.get(foldIdentifier(column.name)) ?? foldIdentifier(column.name),
    );
    if (!old) {
      continue;
    }
    if (!generated(column)) {
      columns.push({ source: old.name, target: column.name });
    } else if (!generated(old)) {
      return `Cannot copy ${JSON.stringify(old.name)} into generated column ${JSON.stringify(column.name)}`;
    }
  }
  if (hasRowid(before) && hasRowid(after)) {
    const oldKey = integerPrimaryKey(before);
    const newKey = integerPrimaryKey(after);
    const keyCopy = columns.find((column) => column.target === newKey);
    if (keyCopy) {
      if (!created && keyCopy.source !== oldKey) {
        return `Cannot preserve both the rowid and column ${JSON.stringify(keyCopy.source)} in integer primary key ${JSON.stringify(newKey)}`;
      }
      return columns;
    }
    // Never the old key by name: that would read as a rename of it into the new one.
    const source = rowidAlias(before);
    const target = newKey ?? rowidAlias(after);
    if (!source || !target) {
      return "Cannot preserve rowids when all rowid aliases are shadowed";
    }
    columns.unshift({ source, target });
  }
  return columns.length
    ? columns
    : "No shared writable columns or rowid are available for copying rows";
};
/** Whether SQLite keeps a `sqlite_sequence` row for the table. */
export const autoincrement = (table: CreateTable) =>
  table.columns.some((column) =>
    column.constraints.some((item) => item._tag === "PrimaryKey" && item.autoIncrement),
  );

/** The phases of a rebuild: check old values, fill the replacement, drop the table, rename. */
export interface RebuildSteps {
  readonly checks: readonly string[];
  readonly copy: readonly string[];
  readonly drop: string;
  readonly rename: string;
}

/**
 * `abortStatement` is the verb of the row-copy insert (a lowering profile field), and `codecs`
 * write the replacement and the names (the profile grammar's).
 */
export const encodeRebuild = (
  operation: RebuildTableOperation,
  abortStatement: "INSERT OR ROLLBACK" | "INSERT" = "INSERT OR ROLLBACK",
  codecs: ProfileCodecs = defaultCodecs,
): Effect.Effect<string, EncodeError> =>
  Effect.map(rebuildSteps(operation, abortStatement, codecs), (steps) =>
    [...steps.checks, ...steps.copy, steps.drop, steps.rename].join("\n"),
  );

const fallbackSql = (literal: TypeChangeLiteral): Effect.Effect<string, EncodeError> => {
  if (literal === null || typeof literal === "number") {
    return Effect.succeed(literal === null ? "NULL" : String(literal));
  }
  if (typeof literal === "string") {
    // SQLite's SQL text cannot contain a NUL, but its TEXT values can.
    return Effect.map(Effect.forEach(literal.split("\0"), sqlString), (parts) =>
      parts.join(" || char(0) || "),
    );
  }
  return Effect.fail(new EncodeError({ message: "Invalid SQLite type change fallback" }));
};

// The statements below are written by the lowering and recognized by the data flow lowering,
// which reads them back from these functions. Names and strings are already written as SQL.

export const dropGuardSelect = (table: string, column?: string) =>
  `SELECT 1 FROM ${table}${column === undefined ? "" : ` WHERE ${column} IS NOT NULL`} LIMIT 1`;

/**
 * The shadow record that counts the rows of a contentless table that SQLite cannot scan (ADR 0077,
 * SQV-07 E): `<table>_<suffix>` holds it, and its first byte is the number of rows.
 */
export const rowCountRecords = {
  fts4: { column: "value", id: 0, suffix: "stat" },
  fts5: { column: "block", id: 1, suffix: "data" },
} as const;

/** The count record a `drop_if_empty` guard reads; `undefined` when SQLite can scan the table. */
export const rowCountRecord = ({ definition, module }: DatabaseVirtualTable) => {
  const { columnsize, content } = definition as { columnsize?: unknown; content?: unknown };
  if (content !== "") {
    return undefined;
  }
  if (module === "fts4") {
    return rowCountRecords.fts4;
  }
  return module === "fts5" && columnsize === false ? rowCountRecords.fts5 : undefined;
};

/** Gives a row when the count record of the shadow table `shadow` says that rows exist. */
export const countRecordSelect = (shadow: string, column: string, id: number) =>
  `SELECT 1 FROM ${shadow} WHERE id = ${id} AND hex(substr(${column}, 1, 1)) NOT IN ('', '00') LIMIT 1`;

interface CopiedColumn {
  readonly source: string;
  readonly target: string;
}

/**
 * Counts the rows of `from` that `to` does not hold as they were: the guard of a copy into an R*Tree,
 * which converts what it cannot hold. `+` keeps an affinity from converting the other side too.
 */
export const copyGuardSelect = (
  from: string,
  to: string,
  id: CopiedColumn,
  columns: readonly CopiedColumn[],
) =>
  `SELECT count(*) FROM ${from} AS o LEFT JOIN ${to} AS n ON n.${id.target} = o.${id.source} WHERE ${columns
    .map(({ source, target }) => `+o.${source} IS NOT +n.${target}`)
    .join(" OR ")}`;

export const typeChangeSelect = (table: string, predicate: string) =>
  `SELECT count(*) FROM ${table} WHERE ${predicate}`;

/** Holds for a convertible value that its conversion would change. */
export const lossPredicate = (
  value: string,
  cast: string,
  domain: ReturnType<typeof conversionDomain>,
) =>
  `CASE WHEN ${value} IS NOT NULL AND (${convertible(value, domain)}) THEN ${lossy(value, cast, domain)} ELSE 0 END`;

export const foreignKeyCheckSelect = (schema: string) =>
  `SELECT count(*) FROM pragma_foreign_key_check(NULL, ${schema})`;

export const viewCheckSelect = (view: string) => `SELECT * FROM ${view} LIMIT 0`;

/** Carries the AUTOINCREMENT sequence of table `old` to its replacement `fresh`. */
export const sequenceStatements = (sequence: string, old: string, fresh: string) =>
  [
    `UPDATE ${sequence} SET seq = max(seq, coalesce((SELECT seq FROM ${sequence} WHERE name = ${old} COLLATE NOCASE), 0)) WHERE name = ${fresh}`,
    `INSERT INTO ${sequence} (name, seq) SELECT ${fresh}, seq FROM ${sequence} WHERE name = ${old} COLLATE NOCASE AND NOT EXISTS (SELECT 1 FROM ${sequence} WHERE name = ${fresh})`,
  ] as const;

export const rebuildSteps = (
  operation: RebuildTableOperation,
  abortStatement: "INSERT OR ROLLBACK" | "INSERT",
  codecs: ProfileCodecs = defaultCodecs,
): Effect.Effect<RebuildSteps, EncodeError> =>
  Effect.gen(function* () {
    const { identifier } = codecs;
    const copy = rebuildCopy(
      operation.before,
      operation.after,
      operation.renames,
      operation.created,
    );
    if (typeof copy === "string") {
      return yield* Effect.fail(new EncodeError({ message: copy }));
    }
    const table = yield* qualifiedTable(operation.table, codecs);
    const replacement = yield* qualifiedTable(
      { ...operation.table, name: operation.temporaryName },
      codecs,
    );
    const definition = yield* codecs.createTable.encode({
      ...replacementOf(operation),
      ifNotExists: false,
      name: operation.temporaryName,
      schema: operation.table.schema,
      temporary: false,
    });
    const targets = yield* Effect.forEach(copy, (column) => identifier.encode(column.target));
    const conversions = new Map(
      operation.conversions?.map((conversion) => [conversion.targetColumn, conversion]),
    );
    const checks: string[] = [];
    const lossChecks: string[] = [];
    const guard = ({ constraint, scratch }: TypeChangeGuard, predicate: string) =>
      Effect.gen(function* () {
        const name = yield* qualifiedTable(scratch, codecs);
        const label = yield* identifier.encode(constraint);
        return [
          `CREATE TABLE ${name} (violations INTEGER CONSTRAINT ${label} CHECK (violations = 0));`,
          `${abortStatement} INTO ${name} ${typeChangeSelect(table, predicate)};`,
          `DROP TABLE ${name};`,
        ];
      });
    const sources = yield* Effect.forEach(copy, (column) =>
      Effect.gen(function* () {
        const value = yield* identifier.encode(column.source);
        const conversion = conversions.get(foldIdentifier(column.target));
        if (!conversion) {
          return value;
        }
        const cast = conversionCast(value, conversion.target);
        const { failure, loss } = conversion;
        if (!failure && !loss) {
          return cast;
        }
        const predicate = convertible(value, conversion);
        if (failure && "constraint" in failure) {
          checks.push(...(yield* guard(failure, `NOT (${predicate})`)));
        }
        if (loss) {
          lossChecks.push(...(yield* guard(loss, lossPredicate(value, cast, conversion))));
        }
        if (failure && "literal" in failure) {
          return `CASE WHEN ${predicate} THEN ${cast} ELSE ${yield* fallbackSql(failure.literal)} END`;
        }
        return cast;
      }),
    );
    const statements = [
      definition,
      `${abortStatement} INTO ${replacement} (${targets.join(", ")}) SELECT ${sources.join(", ")} FROM ${table};`,
    ];
    if (autoincrement(operation.before) && autoincrement(operation.after)) {
      const sequence = yield* qualifiedTable(
        { ...operation.table, name: "sqlite_sequence" },
        codecs,
      );
      const old = yield* sqlString(operation.after.name);
      const fresh = yield* sqlString(operation.temporaryName);
      statements.push(...sequenceStatements(sequence, old, fresh).map((item) => `${item};`));
    }
    return {
      checks: [...checks, ...lossChecks],
      copy: statements,
      drop: `DROP TABLE ${table};`,
      rename: `ALTER TABLE ${replacement} RENAME TO ${yield* identifier.encode(operation.after.name)};`,
    };
  });
