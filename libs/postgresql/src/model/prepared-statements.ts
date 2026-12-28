import { Result } from "effect";

// The statements that run another one: `EXECUTE` (ADR 0075 Decision 6, planner decisions E2, E3,
// E6 and E7 of PGS-04) and `EXPLAIN ANALYZE` (Decision 10.3, planner decision X7 of PGS-07). Which
// statement that is depends only on the statements, so it is read from them: each is replaced by the
// statement it runs before replay reads the document. Each document starts with no prepared
// statement, and no rollback restores or removes one.
import type { DatabaseCast, DatabaseDomain, DatabaseFunction } from "@uncutsql/core";
import { taggedNodes } from "@uncutsql/core/utils";

import type { CreateTableAs } from "../codecs/create-table/types.ts";
import type { Explain } from "../codecs/explain.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { PreparedCall } from "../codecs/prepared.ts";
import type { Query } from "../codecs/query/types.ts";
import type { Statement } from "../codecs/schema.ts";
import type { Preparable, Prepare } from "../codecs/session-data.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { markExplained, statementLocation, withPreparedUses } from "../documents.ts";
import type { PreparedUse } from "../documents.ts";
import { assignable } from "../migration/casts.ts";
import { callPlacementProblem } from "./call-placement.ts";
import { cursorQuery, declarationRefusal } from "./cursors.ts";
import { dataTypeLabel, toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { throughDomains } from "./domains.ts";
import { explainOptionRefusal } from "./explain.ts";
import { setReturningCall } from "./policies.ts";
import type { QueryResultColumn } from "./query-result-types.ts";
import { isDiscardAll } from "./setting-changes.ts";
import { transactionsOf } from "./transactions.ts";

/** A prepared statement of the document being read. */
interface Prepared {
  readonly at: number;
  readonly prepare: Prepare;
}

/** The number of parameters: the declared types, or the highest `$n` if more. */
const parameterCount = ({ statement, types }: Prepare): number =>
  Math.max(
    types?.length ?? 0,
    ...taggedNodes(statement, "ParameterReference").map((node) => node["index"] as number),
  );

const missing = (label: string, name: string): PreparedUse => ({
  name,
  refusal: {
    code: "UndeclaredPreparedStatement",
    message: `${label}: prepared statement "${name}" does not exist`,
  },
});

/**
 * Whether `statement` is an `EXPLAIN` that runs its statement: `ANALYZE` with options PostgreSQL
 * accepts. It has no plan for `REFRESH MATERIALIZED VIEW`, so that runs nothing.
 */
const runsExplained = (statement: Statement): statement is Explain =>
  statement._tag === "Explain" &&
  statement.options?.analyze === true &&
  explainOptionRefusal(statement.options) === undefined &&
  statement.statement._tag !== "RefreshMaterializedView";

/**
 * `statements` with each `EXECUTE`, and each `CREATE TABLE … AS EXECUTE`, of a prepared statement,
 * and each `EXPLAIN ANALYZE`, replaced by the statement it runs. What replay needs of the statements
 * it replaces, and the refusals of the names, are kept beside the array (`preparedUse`). The same
 * array when nothing is replaced.
 */
export const withRunStatements = (statements: readonly Statement[]): readonly Statement[] => {
  const prepared = new Map<string, Prepared>();
  const uses: (PreparedUse | undefined)[] = [];
  const rewritten = [...statements];
  let document: number | undefined;
  let changed = false;
  let used = false;
  // Only `DISCARD ALL` needs the transactions: in a block it is refused.
  const transactions = statements.some(isDiscardAll) ? transactionsOf(statements) : undefined;
  for (const [index, statement] of statements.entries()) {
    const location = statementLocation(statements, index);
    if (location.document !== document) {
      prepared.clear();
      document = location.document;
    }
    let use: PreparedUse | undefined;
    const executed = (found: Prepared, written: PreparedCall["arguments"]): PreparedUse => ({
      call: {
        arguments: written ?? [],
        parameters: parameterCount(found.prepare),
        preparedAt: found.at,
      },
      name: found.prepare.name,
    });
    const explained = runsExplained(statement);
    let run: Statement = statement;
    if (explained) {
      run = statement.statement as Statement;
      // `DECLARE` opens no cursor: its query runs.
      if (run._tag === "DeclareCursor") {
        const refusal = declarationRefusal(run);
        if (refusal !== undefined) {
          use = { declaration: `DECLARE ${run.name}: ${refusal}`, name: run.name };
        }
        run = cursorQuery(run);
      }
      rewritten[index] = run;
      changed = true;
    }
    switch (run._tag) {
      case "Prepare": {
        if (prepared.has(run.name)) {
          use = {
            name: run.name,
            refusal: {
              code: "DuplicatePreparedStatement",
              message: `PREPARE ${run.name}: prepared statement "${run.name}" already exists`,
            },
          };
        } else {
          prepared.set(run.name, { at: location.statement, prepare: run });
        }
        break;
      }
      case "Deallocate": {
        if (!prepared.delete(run.name)) {
          use = missing(`DEALLOCATE ${run.name}`, run.name);
        }
        break;
      }
      case "DeallocateAll": {
        prepared.clear();
        break;
      }
      case "Discard": {
        if (isDiscardAll(run) && !transactions![index]!.open) {
          prepared.clear();
        }
        break;
      }
      case "Execute": {
        const found = prepared.get(run.name);
        if (found === undefined) {
          use = missing(`EXECUTE ${run.name}`, run.name);
        } else {
          rewritten[index] = found.prepare.statement;
          changed = true;
          use = executed(found, run.arguments);
        }
        break;
      }
      // `EXPLAIN` explains the prepared statement, and keeps the `EXECUTE`'s use.
      case "Explain": {
        const inner = run.statement;
        const name =
          inner._tag === "Execute"
            ? inner
            : inner._tag === "CreateTableAs" && inner.query._tag === "ExecutePrepared"
              ? inner.query
              : undefined;
        if (name === undefined) {
          break;
        }
        const found = prepared.get(name.name);
        if (found === undefined) {
          use = missing(`EXECUTE ${name.name}`, name.name);
          break;
        }
        const explained = found.prepare.statement;
        // PostgreSQL finds that `CREATE TABLE … AS` needs a `SELECT` only when it runs it.
        const replaced =
          inner._tag === "Execute"
            ? explained
            : explained._tag === "QueryStatement"
              ? { ...(inner as CreateTableAs), query: explained.query }
              : inner;
        rewritten[index] = { ...run, statement: replaced };
        changed = true;
        use = executed(found, name.arguments);
        break;
      }
      case "CreateTableAs": {
        const { query } = run;
        if (query._tag !== "ExecutePrepared") {
          break;
        }
        const found = prepared.get(query.name);
        if (found === undefined) {
          use = missing(`EXECUTE ${query.name}`, query.name);
        } else if (found.prepare.statement._tag !== "QueryStatement") {
          use = {
            name: query.name,
            refusal: {
              code: "WrongObjectKind",
              message: `EXECUTE ${query.name}: prepared statement is not a SELECT`,
            },
          };
        } else {
          rewritten[index] = { ...run, query: found.prepare.statement.query };
          changed = true;
          use = executed(found, query.arguments);
        }
        break;
      }
    }
    if (explained) {
      markExplained(rewritten[index]!);
    }
    uses.push(use);
    used ||= use !== undefined;
  }
  if (!used && !changed) {
    return statements;
  }
  return withPreparedUses(statements, changed ? rewritten : statements, uses);
};

/** What a `PREPARE` fixes for every `EXECUTE` of its statement. */
export interface PreparedFacts {
  /** The result columns, when the statement has some and they are known. */
  readonly columns: readonly QueryResultColumn[] | undefined;
  /** The declared parameter types: PostgreSQL keeps a type, not its modifiers. */
  readonly types: readonly (DataType | undefined)[];
}

export const preparedParameterTypes = (
  types: readonly TypeName[] | undefined,
): PreparedFacts["types"] =>
  (types ?? []).map((type) => {
    const found = toDataType(type);
    if (Result.isFailure(found)) {
      return undefined;
    }
    const { modifiers: _, ...bare } = found.success as DataType & { modifiers?: unknown };
    return bare as DataType;
  });

/** The query whose columns are the result of `statement`, if it returns any. */
export const preparedColumns = (statement: Preparable): Query | undefined => {
  if (statement._tag === "QueryStatement") {
    return statement.query;
  }
  if (statement.returning === undefined) {
    return undefined;
  }
  // The outputs of `RETURNING`, read over the target. What `*` adds from the relations of
  // `FROM`, `USING` or a `MERGE` source is not compared.
  const { alias, name, schema } = statement;
  return {
    _tag: "Query",
    body: {
      _tag: "SelectCore",
      columns: statement.returning.outputs,
      distinct: false,
      from: {
        _tag: "TableReference",
        table: name,
        ...(schema === undefined ? {} : { schema }),
        ...(alias === undefined ? {} : { alias }),
      },
    },
  };
};

/**
 * Why the result of a prepared statement is no longer the one its `PREPARE` fixed (planner
 * decision E5). Columns that are not known at either place are not compared.
 */
export const resultChanged = (
  before: PreparedFacts["columns"],
  now: PreparedFacts["columns"],
): { readonly code: string; readonly message: string } | undefined => {
  if (before === undefined || now === undefined) {
    return undefined;
  }
  const same =
    before.length === now.length &&
    before.every((column, at) => {
      const other = now[at]!;
      return (
        column.name === other.name &&
        (column.type === "untyped" ||
          other.type === "untyped" ||
          dataTypeLabel(column.type) === dataTypeLabel(other.type))
      );
    });
  return same
    ? undefined
    : { code: "IncompatibleChange", message: "cached plan must not change result type" };
};

/** What the checks of the arguments read where the `EXECUTE` is. */
export interface ArgumentScope {
  readonly aggregates: readonly DatabaseFunction[];
  readonly analyse: (query: Query) => {
    readonly columns: readonly QueryResultColumn[] | undefined;
    readonly problems: readonly { readonly code: string; readonly message: string }[];
  };
  readonly casts: readonly DatabaseCast[] | undefined;
  readonly declaresFunction: (name: string) => boolean;
  readonly domains: readonly DatabaseDomain[] | undefined;
}

/** The query that selects the arguments of an `EXECUTE`, to type them and to run their calls. */
export const argumentsQuery = (args: readonly Expression[]): Query => ({
  _tag: "Query",
  body: {
    _tag: "SelectCore",
    columns: args.map((expression) => ({ _tag: "ExpressionColumn", expression })),
    distinct: false,
  },
});

const refused = (message: string) => ({ code: "IncompatibleChange", message });

/**
 * Why PostgreSQL refuses the values a utility statement takes, which read no row. `place` names
 * one of them in PostgreSQL's words.
 */
export const valuesProblem = (
  args: readonly Expression[],
  place: "CALL argument" | "EXECUTE parameter",
  scope: ArgumentScope,
): { readonly code: string; readonly message: string } | undefined => {
  if (args.length === 0) {
    return undefined;
  }
  const [parameter] = taggedNodes(args, "ParameterReference");
  if (parameter !== undefined) {
    return refused(`there is no parameter $${parameter["index"] as number}`);
  }
  if (taggedNodes(args, "Query").length > 0) {
    return refused(`cannot use subquery in ${place}`);
  }
  const [column] = taggedNodes(args, "ColumnReference");
  if (column !== undefined) {
    return refused(`column "${column["column"] as string}" does not exist`);
  }
  const misplaced = callPlacementProblem(args, scope.aggregates, `${place}s`);
  if (misplaced !== undefined) {
    return refused(misplaced);
  }
  if (setReturningCall(args, scope.declaresFunction) !== undefined) {
    return refused(`set-returning functions are not allowed in ${place}s`);
  }
  return scope.analyse(argumentsQuery(args)).problems[0];
};

/** Why PostgreSQL refuses the arguments of an `EXECUTE` (planner decision E4). */
export const argumentProblem = (
  call: NonNullable<PreparedUse["call"]>,
  name: string,
  types: PreparedFacts["types"],
  scope: ArgumentScope,
): { readonly code: string; readonly message: string } | undefined => {
  const args = call.arguments;
  if (args.length !== call.parameters) {
    return refused(`wrong number of parameters for prepared statement "${name}"`);
  }
  const problem = valuesProblem(args, "EXECUTE parameter", scope);
  if (problem !== undefined || args.length === 0) {
    return problem;
  }
  const { columns } = scope.analyse(argumentsQuery(args));
  for (const [at, argument] of args.entries()) {
    const type = types[at];
    const given = columns?.[at]?.type;
    // A string or `NULL` literal has no type yet: the parameter's reads it.
    if (
      type === undefined ||
      given === undefined ||
      given === "untyped" ||
      argument._tag === "StringLiteral" ||
      argument._tag === "NullLiteral"
    ) {
      continue;
    }
    const source = throughDomains(given, scope.domains);
    const target = throughDomains(type, scope.domains);
    if (!assignable(source, target, scope.casts)) {
      return refused(
        `parameter $${at + 1} of type ${dataTypeLabel(given)} cannot be coerced to the expected type ${dataTypeLabel(type)}`,
      );
    }
  }
  return undefined;
};
