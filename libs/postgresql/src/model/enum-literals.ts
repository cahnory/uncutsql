// The string literals of a model that PostgreSQL reads as enum labels (ADR 0028 Decision 3). The
// positions are column defaults, casts to an enum or its array, and the operands compared with a
// column of enum type in CHECK constraints, indexes, view queries and trigger WHEN conditions.
// Every other position is not typed, and function bodies are text.
import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseDomain,
  DatabaseSchema,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { functionItemName } from "../codecs/query/from.ts";
import type {
  CommonTableExpression,
  JsonTable,
  TableFunction,
  WithClause,
  XmlTable,
} from "../codecs/query/types.ts";
import { dataTypeLabel, isEnumDataType } from "./data-type.ts";
import type { DataType, EnumDataType } from "./data-type.ts";
import { throughDomains } from "./domains.ts";
import {
  addedColumns,
  cteQuery,
  fromOperands,
  hasUsing,
  mapChildren,
  orderedCtes,
  selfReferencing,
  starEntries,
  tableBodyCore,
} from "./query-nodes.ts";

/** The enum a literal resolves to. */
interface EnumName {
  readonly name: string;
  readonly schema: string;
}

/** The object, and its column when there is one, that holds a literal. */
export interface EnumLiteralOwner {
  readonly column?: string;
  readonly identity: TableIdentity;
  /** The place as messages write it: `the default of column a of table public.t`. */
  readonly place: string;
  /** The model object: a constraint of a table or column, an index, view, trigger or function. */
  readonly source: unknown;
}

/** Called for each literal that resolves to an enum; returns the label to write there. */
export type VisitEnumLiteral = (label: string, type: EnumName, owner: EnumLiteralOwner) => string;

export type Record_ = Readonly<Record<string, unknown>>;

const arraySpace = /[ \t\n\r\v\f]/;

interface ArrayItem {
  readonly end: number;
  readonly label: string;
  readonly quoted: boolean;
  readonly start: number;
}

/**
 * The elements of an array literal such as `{a,"b c",NULL}`, with their places in the text, as
 * `array_in` reads them. `NULL` elements are left out. `undefined` for a malformed literal.
 */
const arrayItems = (text: string): readonly ArrayItem[] | undefined => {
  let at = 0;
  const skip = () => {
    while (arraySpace.test(text[at] ?? "")) {
      at += 1;
    }
  };
  skip();
  if (text[at] === "[") {
    // Explicit bounds: `[0:1]={a,b}`.
    const equals = text.indexOf("=", at);
    if (equals < 0) {
      return undefined;
    }
    at = equals + 1;
    skip();
  }
  const items: ArrayItem[] = [];
  const element = (): boolean => {
    skip();
    if (text[at] === "{") {
      return braced();
    }
    const start = at;
    if (text[at] === '"') {
      let label = "";
      for (at += 1; at < text.length && text[at] !== '"'; at += 1) {
        at += text[at] === "\\" ? 1 : 0;
        label += text[at] ?? "";
      }
      if (text[at] !== '"') {
        return false;
      }
      at += 1;
      items.push({ end: at, label, quoted: true, start });
      return true;
    }
    let label = "";
    let kept = 0;
    let end = at;
    let escaped = false;
    for (; at < text.length && !',{}"'.includes(text[at]!); at += 1) {
      const escape = text[at] === "\\";
      at += escape ? 1 : 0;
      const character = text[at] ?? "";
      label += character;
      if (escape || !arraySpace.test(character)) {
        escaped ||= escape;
        kept = label.length;
        end = at + 1;
      }
    }
    if (kept === 0) {
      return false;
    }
    label = label.slice(0, kept);
    if (escaped || label.toUpperCase() !== "NULL") {
      items.push({ end, label, quoted: false, start });
    }
    return true;
  };
  const braced = (): boolean => {
    at += 1;
    skip();
    if (text[at] === "}") {
      at += 1;
      return true;
    }
    for (;;) {
      if (!element()) {
        return false;
      }
      skip();
      const next = text[at];
      at += 1;
      if (next === "}") {
        return true;
      }
      if (next !== ",") {
        return false;
      }
    }
  };
  if (text[at] !== "{" || !braced()) {
    return undefined;
  }
  skip();
  return at === text.length ? items : undefined;
};

const writtenElement = ({ quoted }: ArrayItem, label: string): string =>
  !quoted && /^[^ \t\n\r\v\f{}",\\]+$/.test(label) && label.toUpperCase() !== "NULL"
    ? label
    : `"${label.replace(/["\\]/g, "\\$&")}"`;

/** The array literal with `map` applied to each label; a malformed one is left as written. */
const mapArrayLiteral = (text: string, map: (label: string) => string): string =>
  (arrayItems(text) ?? []).toReversed().reduce((result, item) => {
    const label = map(item.label);
    return label === item.label
      ? result
      : result.slice(0, item.start) + writtenElement(item, label) + result.slice(item.end);
  }, text);

/** The columns of a relation in order, each with its type when it is known. */
export type Columns = readonly (readonly [name: string, type: DataType | undefined])[];

/** A relation that an expression reads columns from. `columns` is absent when not all are known. */
interface Entry {
  readonly columns: Columns | undefined;
  readonly name: string;
  /** The row type of a table or view, which its name stands for as a whole row. */
  readonly row?: DataType;
  /** The schema a qualified reference can name; absent for an alias, a CTE, `old` and `new`. */
  readonly schema?: string;
}

/**
 * How the output columns of a query are read. The enum walk (`enumRules`) names the columns that
 * are labelled or are a column, and types casts and columns; query result typing replaces it.
 */
export interface OutputRules {
  /** The compound, `VALUES` or other body that is not a SELECT core; `undefined`: not known. */
  readonly body?: (body: Record_, environment: Environment) => Columns | undefined;
  /** The name and type of an expression column; `undefined`: the columns are not known. */
  readonly column: (
    item: Record_,
    environment: Environment,
  ) => readonly [name: string, type: DataType | undefined] | undefined;
  /** The columns of a field expansion `(expr).*`; `undefined`: the columns are not known. */
  readonly expansion?: (item: Record_, environment: Environment) => Columns | undefined;
  /** The columns of a `JSON_TABLE` in `FROM`, before its column aliases; `undefined`: not known. */
  readonly jsonTable?: (item: JsonTable, environment: Environment) => Columns | undefined;
  /** The columns of a query that a relation, a CTE or a derived table reads, once complete. */
  readonly settle?: (columns: Columns) => Columns;
  /** The columns a function in `FROM` returns, before its column aliases; `undefined`: not known. */
  readonly tableFunction?: (item: TableFunction, environment: Environment) => Columns | undefined;
  /** The columns of an `XMLTABLE` in `FROM`, before its column aliases; `undefined`: not known. */
  readonly xmlTable?: (item: XmlTable, environment: Environment) => Columns | undefined;
}

export interface Environment {
  readonly ctes: ReadonlyMap<string, Columns | undefined>;
  /** The relations in scope, innermost first; absent where comparisons are not typed. */
  readonly levels?: readonly (readonly Entry[])[];
  /** The types of `$1`, `$2`, …; a parameter past the list, or `undefined` in it, is untyped. */
  readonly parameters?: readonly (DataType | undefined)[];
  /** The columns of a table or view of the model, by schema and name. */
  readonly relation: (schema: string, name: string) => Columns | undefined;
  /** Absent: {@link enumRules}. */
  readonly rules?: OutputRules;
}

const enumType = (type: unknown): EnumDataType | undefined =>
  isRecord(type) && isEnumDataType(type) && type.dimensions === undefined ? type : undefined;

const scalarEnum = (type: unknown): EnumName | undefined => {
  const found = enumType(type);
  return found && { name: found.name, schema: found.schema };
};

const tableColumns = (
  columns: readonly { readonly dataType: unknown; readonly name: string }[],
  domains?: readonly DatabaseDomain[],
): Columns =>
  columns.map((column) => [
    column.name,
    isRecord(column.dataType)
      ? throughDomains(column.dataType as unknown as DataType, domains)
      : undefined,
  ]);

/** The system columns of a table and their types. */
const systemColumns: Readonly<Record<string, string>> = {
  cmax: "cid",
  cmin: "cid",
  ctid: "tid",
  tableoid: "oid",
  xmax: "xid",
  xmin: "xid",
};

/** The type of the column that `expression` names, when it names one that is typed. */
export const columnType = (expression: unknown, environment: Environment): DataType | undefined => {
  if (!isRecord(expression) || expression["_tag"] !== "ColumnReference") {
    return undefined;
  }
  const { column, schema, table } = expression;
  for (const level of environment.levels ?? []) {
    const entries =
      table === undefined
        ? level
        : level.filter(
            (entry) => entry.name === table && (schema === undefined || entry.schema === schema),
          );
    if (entries.length === 0) {
      continue;
    }
    // An unknown column list could hold the name, which would then hide the outer levels.
    if (entries.some((entry) => entry.columns === undefined)) {
      return undefined;
    }
    const found = entries.flatMap((entry) => entry.columns!.filter(([name]) => name === column));
    if (found.length === 0) {
      const [only] = entries;
      if (typeof column === "string" && entries.length === 1 && only !== undefined) {
        // The system columns of a table, and the whole row a table name stands for.
        if (Object.hasOwn(systemColumns, column)) {
          return { name: systemColumns[column]! } as DataType;
        }
      }
      const row =
        table === undefined ? entries.find((entry) => entry.name === column)?.row : undefined;
      if (row !== undefined) {
        return row;
      }
      if (table === undefined) {
        continue;
      }
      return undefined;
    }
    // Several columns of one name are the merged column of a `USING` join, or ambiguous.
    const [first] = found;
    return found.every(
      ([, type]) => type !== undefined && dataTypeLabel(type) === dataTypeLabel(first![1]!),
    )
      ? first![1]
      : undefined;
  }
  return undefined;
};

/** The enum of the column that `expression` names, when it names a column of scalar enum type. */
const columnEnum = (expression: unknown, environment: Environment): EnumName | undefined =>
  scalarEnum(columnType(expression, environment));

const settled = (columns: Columns | undefined, environment: Environment) =>
  columns && (environment.rules?.settle?.(columns) ?? columns);

const fromEntries = (item: unknown, environment: Environment): readonly Entry[] => {
  if (!isRecord(item)) {
    return [];
  }
  const { alias, columnAliases, schema, table } = item as {
    alias?: string;
    columnAliases?: readonly string[];
    schema?: string;
    table: string;
  };
  const operands = fromOperands(item);
  if (operands !== undefined) {
    // A later item may read the earlier ones (`LATERAL`).
    const entries = operands.reduce<readonly Entry[]>(
      (before, operand) => [
        ...before,
        ...fromEntries(
          operand,
          before.length === 0
            ? environment
            : { ...environment, levels: [before, ...(environment.levels ?? [])] },
        ),
      ],
      [],
    );
    const { usingAlias } = item as { usingAlias?: string };
    const merged =
      item["_tag"] === "Join" && (alias !== undefined || usingAlias !== undefined)
        ? joinColumns(item, environment)
        : undefined;
    // An aliased join is one relation with the columns of its items.
    if (alias !== undefined) {
      return [
        {
          columns: renamed(
            item["_tag"] === "Join"
              ? merged
              : entries.some((entry) => entry.columns === undefined)
                ? undefined
                : entries.flatMap((entry) => entry.columns!),
            columnAliases,
          ),
          name: alias,
        },
      ];
    }
    // `USING (…) AS j` names the merged columns only.
    return usingAlias === undefined
      ? entries
      : [
          ...entries,
          {
            columns: merged?.filter(([name]) => (item["using"] as string[]).includes(name)),
            name: usingAlias,
          },
        ];
  }
  if (item["_tag"] === "DerivedTable") {
    return [
      {
        columns: renamed(
          settled(outputColumns(item["query"] as Record_, environment), environment),
          columnAliases,
        ),
        name: alias ?? "",
      },
    ];
  }
  if (item["_tag"] === "JsonTable") {
    const found = item as unknown as JsonTable;
    return [
      {
        columns: renamed(environment.rules?.jsonTable?.(found, environment), columnAliases),
        name: functionItemName(found),
      },
    ];
  }
  if (item["_tag"] === "XmlTable") {
    const found = item as unknown as XmlTable;
    return [
      {
        columns: renamed(environment.rules?.xmlTable?.(found, environment), columnAliases),
        name: functionItemName(found),
      },
    ];
  }
  if (item["_tag"] === "TableFunction") {
    const found = item as unknown as TableFunction;
    return [
      {
        columns: renamed(environment.rules?.tableFunction?.(found, environment), columnAliases),
        name: functionItemName(found),
      },
    ];
  }
  const columns =
    schema === undefined ? environment.ctes.get(table) : environment.relation(schema, table);
  return [
    {
      columns: renamed(columns, columnAliases),
      name: alias ?? table,
      ...(schema !== undefined && columns !== undefined && columnAliases === undefined
        ? { row: { kind: "composite", name: table, schema } as DataType }
        : {}),
      ...(alias === undefined && schema !== undefined ? { schema } : {}),
    },
  ];
};

/**
 * The columns of a join: those of a `USING` or `NATURAL` join merged first (the left one's type,
 * untyped when the two differ), then the others of the left item and of the right item.
 */
const joinColumns = (join: Record_, environment: Environment): Columns | undefined => {
  const [left, right] = [join["left"], join["right"]].map((operand) => {
    const entries = fromEntries(operand, environment);
    return entries.some((entry) => entry.columns === undefined)
      ? undefined
      : entries.flatMap((entry) => entry.columns!);
  });
  if (left === undefined || right === undefined) {
    return undefined;
  }
  const names =
    (join["using"] as readonly string[] | undefined) ??
    (join["natural"] === true
      ? left.map(([name]) => name).filter((name) => right.some(([other]) => other === name))
      : []);
  const merged: (readonly [string, DataType | undefined])[] = [];
  for (const name of names) {
    const [one, other] = [left, right].map((columns) => columns.find(([item]) => item === name));
    if (one === undefined || other === undefined) {
      return undefined;
    }
    const same =
      one[1] !== undefined &&
      other[1] !== undefined &&
      dataTypeLabel(one[1]) === dataTypeLabel(other[1]);
    merged.push([name, same ? one[1] : undefined]);
  }
  return [
    ...merged,
    ...left.filter(([name]) => !names.includes(name)),
    ...right.filter(([name]) => !names.includes(name)),
  ];
};

const renamed = (columns: Columns | undefined, names: unknown): Columns | undefined =>
  columns?.map(([name, type], at) => [(names as string[] | undefined)?.[at] ?? name, type]);

/**
 * The columns of a CTE. A recursive one has those of its non-recursive term, then those `SEARCH`
 * and `CYCLE` add, of which only a mark of constants can be an enum.
 */
const cteColumns = (
  clause: WithClause,
  cte: CommonTableExpression,
  environment: Environment,
): Columns | undefined => {
  const query = cteQuery(cte.query) as unknown as Record_;
  const body = query["body"] as Record_;
  const term =
    selfReferencing(clause, cte) && body["_tag"] === "CompoundSelect"
      ? { _tag: "Query", body: body["left"] }
      : query;
  const own = renamed(settled(outputColumns(term, environment), environment), cte.columns);
  const mark = cte.cycle?.mark?.to as { readonly type?: unknown } | undefined;
  return (
    own && [
      ...own,
      ...addedColumns(cte).map(
        (name) => [name, name === cte.cycle?.set ? enumType(mark?.type) : undefined] as const,
      ),
    ]
  );
};

/** The environment of a query's body: its CTEs, each after those it reads. */
const withCtes = (clause: WithClause, environment: Environment): Environment =>
  orderedCtes(clause).reduce<Environment>(
    (inner, cte) => ({
      ...inner,
      ctes: new Map([...inner.ctes, [cte.name, cteColumns(clause, cte, inner)]]),
    }),
    environment,
  );

const coreEnvironment = (core: Record_, environment: Environment): Environment => ({
  ...environment,
  levels: [fromEntries(core["from"], environment), ...(environment.levels ?? [])],
});

/**
 * The output columns of a query, or `undefined` when they are not all known: a compound query, a
 * `*` over an unknown relation or a `USING` join, or an unlabelled expression other than a column.
 */
export const outputColumns = (query: Record_, environment: Environment): Columns | undefined => {
  const body = query["body"] as Record_;
  const core: Record_ = body["_tag"] === "TableBody" ? tableBodyCore(body) : body;
  const scoped = withCtes(query, environment);
  const rules = environment.rules ?? enumRules;
  if (core["_tag"] !== "SelectCore") {
    return rules.body?.(core, scoped);
  }
  const inner = coreEnvironment(core, scoped);
  const columns: (readonly [string, DataType | undefined])[] = [];
  for (const item of core["columns"] as readonly Record_[]) {
    if (item["_tag"] === "AllColumns") {
      const entries = starEntries(item, inner.levels!);
      if (
        entries.length === 0 ||
        entries.some((entry) => entry.columns === undefined) ||
        (item["table"] === undefined && hasUsing(core["from"]))
      ) {
        return undefined;
      }
      columns.push(...entries.flatMap((entry) => entry.columns!));
      continue;
    }
    if (item["_tag"] === "FieldExpansion") {
      const expanded = rules.expansion?.(item, inner);
      if (expanded === undefined) {
        return undefined;
      }
      columns.push(...expanded);
      continue;
    }
    const column = rules.column(item, inner);
    if (column === undefined) {
      return undefined;
    }
    columns.push(column);
  }
  return columns;
};

/** The enum walk reads a column that is labelled or is a column; a cast or column has its type. */
const enumRules: OutputRules = {
  column: (item, environment) => {
    const expression = item["expression"] as Record_;
    const isColumn = expression["_tag"] === "ColumnReference";
    const name = item["label"] ?? (isColumn ? expression["column"] : undefined);
    return typeof name === "string"
      ? [
          name,
          expression["_tag"] === "CastExpression"
            ? enumType(expression["type"])
            : columnType(expression, environment),
        ]
      : undefined;
  },
};

const comparisons: ReadonlySet<unknown> = new Set(["<", "<=", "<>", "=", ">", ">="]);

/** The walk of one object's expressions. */
const walker = (visit: VisitEnumLiteral, owner: EnumLiteralOwner) => {
  /** `node`, which PostgreSQL reads as a value of `type`, or of its array when `array`. */
  const typed = (
    node: unknown,
    type: EnumName,
    array: boolean,
    environment: Environment,
  ): unknown => {
    if (isRecord(node) && node["_tag"] === "StringLiteral") {
      const text = node["value"] as string;
      const map = (label: string) => visit(label, type, owner);
      const result = array ? mapArrayLiteral(text, map) : map(text);
      return result === text ? node : { ...node, value: result };
    }
    if (array && isRecord(node) && node["_tag"] === "ArrayExpression") {
      // The elements of a nested `ARRAY[…]` are arrays; a string element is one label.
      return mapChildren(node, (elements, key) =>
        key === "elements"
          ? mapChildren(elements, (element) =>
              typed(
                element,
                type,
                isRecord(element) && element["_tag"] === "ArrayExpression",
                environment,
              ),
            )
          : elements,
      );
    }
    return walk(node, environment);
  };
  const walk = (node: unknown, environment: Environment): unknown => {
    const plain = (item: unknown) => walk(item, environment);
    if (!isRecord(node)) {
      return mapChildren(node, plain);
    }
    switch (node["_tag"]) {
      case "CastExpression": {
        const type = node["type"] as DataType;
        if (isEnumDataType(type)) {
          return mapChildren(node, (item, key) =>
            key === "expression"
              ? typed(item, type, type.dimensions !== undefined, environment)
              : item,
          );
        }
        break;
      }
      case "BinaryExpression": {
        if (comparisons.has(node["operator"]) && node["explicit"] === undefined) {
          const left = columnEnum(node["left"], environment);
          const right = columnEnum(node["right"], environment);
          return mapChildren(node, (item, key) => {
            const type = key === "left" ? right : key === "right" ? left : undefined;
            return type === undefined ? plain(item) : typed(item, type, false, environment);
          });
        }
        break;
      }
      case "InExpression": {
        const type = columnEnum(node["expression"], environment);
        if (type !== undefined) {
          return mapChildren(node, (item, key) =>
            key === "list"
              ? mapChildren(item, (element) => typed(element, type, false, environment))
              : plain(item),
          );
        }
        break;
      }
      case "QuantifiedComparison": {
        const type = columnEnum(node["expression"], environment);
        const array = node["array"] as Record_;
        if (
          type !== undefined &&
          node["operator"] === "=" &&
          node["quantifier"] !== "ALL" &&
          array["_tag"] === "ArrayExpression"
        ) {
          return mapChildren(node, (item, key) =>
            key === "array" ? typed(item, type, true, environment) : plain(item),
          );
        }
        break;
      }
      case "Query": {
        const inner = withCtes(node, environment);
        const body = node["body"] as Record_;
        // `ORDER BY` of a SELECT reads its FROM; that of a compound reads only output names.
        const order =
          body["_tag"] === "SelectCore" || body["_tag"] === "TableBody"
            ? coreEnvironment(body["_tag"] === "TableBody" ? tableBodyCore(body) : body, inner)
            : { ctes: inner.ctes, relation: inner.relation };
        return mapChildren(node, (item, key) => {
          if (key === "with") {
            // With RECURSIVE every CTE sees all of them, else those before it.
            let before = node["recursive"] === true ? inner : environment;
            return mapChildren(item, (cte) => {
              const result = walk(cte, before);
              if (node["recursive"] !== true) {
                before = withCtes({ with: [cte as CommonTableExpression] }, before);
              }
              return result;
            });
          }
          return walk(item, key === "orderBy" ? order : inner);
        });
      }
      case "SelectCore": {
        const inner = coreEnvironment(node, environment);
        return mapChildren(node, (item) => walk(item, inner));
      }
    }
    return mapChildren(node, plain);
  };
  return { typed, walk };
};

/** The tables of a model, external ones included, by key. */
const modelTables = (database: DatabaseSchema) =>
  new Map(
    [...(database.externals?.tables ?? []), ...database.tables].map((table) => [
      tableKey(table.identity),
      table,
    ]),
  );

/**
 * The columns of the tables and views of a model, by schema and name. A view has the output
 * columns of its query, read by `rules`, renamed by its column list.
 */
export const modelRelation = (
  database: DatabaseSchema,
  rules?: OutputRules,
): ((schema: string, name: string) => Columns | undefined) => {
  const tables = modelTables(database);
  const views = new Map<string, DatabaseView>(
    (database.views ?? []).map((view) => [tableKey(view.identity), view]),
  );
  const outputs = new Map<string, Columns | undefined>();
  const relation = (schema: string, name: string): Columns | undefined => {
    const key = tableKey({ name, schema });
    const table = tables.get(key);
    if (table !== undefined) {
      return tableColumns(table.columns ?? [], database.domains);
    }
    const view = views.get(key);
    if (view === undefined || outputs.has(key)) {
      return outputs.get(key);
    }
    // Set first, so that views that read each other end as unknown.
    outputs.set(key, undefined);
    const environment: Environment = { ctes: new Map(), relation, ...(rules ? { rules } : {}) };
    const columns = renamed(
      settled(outputColumns(view.query as unknown as Record_, environment), environment),
      view.columns,
    );
    outputs.set(key, columns);
    return columns;
  };
  return relation;
};

/**
 * The model with `visit` applied to every string literal that PostgreSQL reads as a label of an
 * enum, and each element of an array literal of an enum array. An object whose literals `visit`
 * returns unchanged is the same object. External objects are not read.
 */
export const mapEnumLiterals = (
  database: DatabaseSchema,
  visit: VisitEnumLiteral,
): DatabaseSchema => {
  const tables = modelTables(database);
  const relation = modelRelation(database);
  const untyped: Environment = { ctes: new Map(), relation };
  const over = (...entries: Entry[]): Environment => ({ ...untyped, levels: [entries] });
  const walked = <T>(node: T, owner: EnumLiteralOwner, environment: Environment): T =>
    walker(visit, owner).walk(node, environment) as T;

  const mappedTables = database.tables.map((table) => {
    const { identity } = table;
    const label = `table ${identity.schema}.${identity.name}`;
    const environment = over({
      columns: tableColumns(table.columns ?? [], database.domains),
      name: identity.name,
      schema: identity.schema!,
    });
    const constraint = (
      item: Constraint,
      column?: { readonly dataType: unknown; readonly name: string },
    ): Constraint => {
      const of = column === undefined ? label : `column ${column.name} of ${label}`;
      const place =
        item.kind === "Default"
          ? `the default of ${of}`
          : item.kind === "Check"
            ? `a CHECK constraint of ${of}`
            : `an expression of ${of}`;
      const owner = {
        identity,
        place,
        source: item,
        ...(column === undefined ? {} : { column: column.name }),
      };
      const type = column?.dataType;
      return mapChildren(item, (properties, key) =>
        key === "properties"
          ? mapChildren(properties, (expression, name) => {
              if (name !== "expression") {
                return expression;
              }
              if (item.kind === "Default" && isRecord(type) && isEnumDataType(type)) {
                return walker(visit, owner).typed(
                  expression,
                  type,
                  type.dimensions !== undefined,
                  untyped,
                );
              }
              return walked(expression, owner, item.kind === "Check" ? environment : untyped);
            })
          : properties,
      ) as Constraint;
    };
    return mapChildren(table, (item, key) => {
      if (key === "columns") {
        return mapChildren(item, (value) => {
          const column = value as NonNullable<typeof table.columns>[number];
          return mapChildren(column, (constraints, name) =>
            name === "constraints"
              ? mapChildren(constraints, (one) => constraint(one as Constraint, column))
              : constraints,
          );
        });
      }
      if (key === "constraints") {
        return mapChildren(item, (one) => constraint(one as Constraint));
      }
      if (key === "indexes") {
        return mapChildren(item, (index) => {
          const { name } = index as { readonly name: string };
          const owner = {
            identity: { name, schema: identity.schema! },
            place: `index ${identity.schema}.${name}`,
            source: index,
          };
          return mapChildren(index, (part, field) =>
            field === "terms" || field === "where" ? walked(part, owner, environment) : part,
          );
        });
      }
      return item;
    }) as typeof table;
  });

  return mapChildren(database, (item, key) => {
    switch (key) {
      case "tables":
        return mapChildren(item, (table) => mappedTables[database.tables.indexOf(table as never)]);
      case "views":
        return mapChildren(item, (value) => {
          const view = value as DatabaseView;
          const owner = {
            identity: view.identity,
            place: `view ${view.identity.schema}.${view.name}`,
            source: view,
          };
          return mapChildren(view, (query, field) =>
            field === "query" ? walked(query as SchemaValue, owner, untyped) : query,
          );
        });
      case "triggers":
        return mapChildren(item, (value) => {
          const trigger = value as NonNullable<DatabaseSchema["triggers"]>[number];
          const { name, schema } = trigger.target;
          const table = tables.get(tableKey(trigger.target));
          const columns =
            table === undefined ? undefined : tableColumns(table.columns ?? [], database.domains);
          const environment = over({ columns, name: "old" }, { columns, name: "new" });
          const owner = {
            identity: trigger.target,
            place: `the WHEN condition of trigger ${trigger.name} on ${schema}.${name}`,
            source: trigger,
          };
          return mapChildren(trigger, (definition, field) =>
            field === "definition"
              ? mapChildren(definition, (when, part) =>
                  part === "when" ? walked(when, owner, environment) : when,
                )
              : definition,
          );
        });
      case "policies":
        return mapChildren(item, (value) => {
          const policy = value as NonNullable<DatabaseSchema["policies"]>[number];
          const table = tables.get(tableKey(policy.target));
          const environment = over({
            columns:
              table === undefined ? undefined : tableColumns(table.columns ?? [], database.domains),
            name: policy.target.name,
            schema: policy.target.schema!,
          });
          const owner = {
            identity: policy.target,
            place: `policy ${policy.name} on ${policy.target.schema}.${policy.target.name}`,
            source: policy,
          };
          return mapChildren(policy, (definition, field) =>
            field === "definition"
              ? mapChildren(definition, (part, name) =>
                  name === "using" || name === "check" ? walked(part, owner, environment) : part,
                )
              : definition,
          );
        });
      case "statistics":
        return mapChildren(item, (value) => {
          const statistics = value as NonNullable<DatabaseSchema["statistics"]>[number];
          const table = tables.get(tableKey(statistics.target));
          const environment = over({
            columns:
              table === undefined ? undefined : tableColumns(table.columns ?? [], database.domains),
            name: statistics.target.name,
            schema: statistics.target.schema!,
          });
          const owner = {
            identity: statistics.target,
            place: `statistics object ${statistics.identity.schema}.${statistics.name}`,
            source: statistics,
          };
          return mapChildren(statistics, (definition, field) =>
            field === "definition"
              ? mapChildren(definition, (part, name) =>
                  name === "expressions" ? walked(part, owner, environment) : part,
                )
              : definition,
          );
        });
      case "functions":
        return mapChildren(item, (value) => {
          const fn = value as NonNullable<DatabaseSchema["functions"]>[number];
          const owner = {
            identity: fn.identity,
            place: `function ${fn.identity.schema}.${fn.name}`,
            source: fn,
          };
          return mapChildren(fn, (definition, field) =>
            field === "definition" ? walked(definition, owner, untyped) : definition,
          );
        });
      default:
        return item;
    }
  }) as DatabaseSchema;
};

/** An `UnknownEnumValue` problem for each literal of a model that is not a label of its enum. */
export const unknownEnumValues = (
  database: DatabaseSchema,
): readonly {
  readonly column?: string;
  readonly identity: TableIdentity;
  readonly message: string;
}[] => {
  const labels = new Map(
    [...(database.enums ?? []), ...(database.externals?.enums ?? [])].map((item) => [
      tableKey(item.identity),
      new Set(item.values),
    ]),
  );
  const found: { column?: string; identity: TableIdentity; message: string }[] = [];
  mapEnumLiterals(database, (label, type, { column, identity, place }) => {
    // An undeclared type is reported where it is named.
    if (labels.get(tableKey(type))?.has(label) === false) {
      found.push({
        identity,
        message: `Invalid input value for enum ${type.schema}.${type.name} in ${place}: ${JSON.stringify(label)} is not a label of the type`,
        ...(column === undefined ? {} : { column }),
      });
    }
    return label;
  });
  return found;
};

/** The columns of the tables of the model, by schema and name. */
const relationsOf = (
  tables: readonly {
    readonly columns?: readonly { readonly dataType: unknown; readonly name: string }[];
    readonly identity: TableIdentity;
  }[],
) => {
  const byKey = new Map(tables.map((table) => [tableKey(table.identity), table]));
  return (schema: string, name: string): Columns | undefined => {
    const table = byKey.get(tableKey({ name, schema }));
    return table === undefined ? undefined : tableColumns(table.columns ?? []);
  };
};

/**
 * Calls `visit` for each string literal of an `INSERT … SELECT` query that PostgreSQL reads as an
 * enum label: the positions of {@link mapEnumLiterals}, and a bare literal in the select list at
 * the position of a target column of enum type. `target` names the columns of the written table,
 * in the order the query supplies them.
 */
export const visitInsertEnumLiterals = (
  query: unknown,
  tables: Parameters<typeof relationsOf>[0],
  target: readonly { readonly dataType: unknown }[],
  visit: VisitEnumLiteral,
  owner: EnumLiteralOwner,
): void => {
  const environment: Environment = { ctes: new Map(), relation: relationsOf(tables) };
  const { typed, walk } = walker(visit, owner);
  walk(query, environment);
  const body = isRecord(query) ? query["body"] : undefined;
  const items =
    isRecord(body) && body["_tag"] === "SelectCore" ? (body["columns"] as readonly Record_[]) : [];
  // A `*` shifts the positions: only a list of expressions maps onto the target columns.
  if (!items.some((item) => item["_tag"] === "AllColumns" || item["_tag"] === "FieldExpansion")) {
    for (const [at, item] of items.entries()) {
      const type = scalarEnum(target[at]?.dataType);
      if (type !== undefined && isRecord(item["expression"])) {
        typed(item["expression"], type, false, environment);
      }
    }
  }
};

/**
 * Calls `visit` for each string literal of the parts of an `INSERT … VALUES`, `UPDATE`, `DELETE`
 * or `ON CONFLICT` that PostgreSQL reads as an enum label: a value written to a column of enum
 * type, and the positions of {@link mapEnumLiterals} in the other parts. `target` is the written
 * table, `from` its `FROM` or `USING` item, `assigned` the values written to columns, `read` the
 * other nodes (conditions, values that are not typed), all read with the target, the `FROM` item
 * and, when `excluded`, the proposed row in scope.
 */
export const visitDataEnumLiterals = (
  parts: {
    readonly assigned: readonly (readonly [value: unknown, dataType: unknown])[];
    readonly excluded?: true;
    readonly from?: unknown;
    readonly read: readonly unknown[];
    /** `RETURNING`, which also reads the old and new rows of the target. */
    readonly returning?: {
      readonly newAlias?: string;
      readonly oldAlias?: string;
      readonly outputs: unknown;
    };
    readonly target: {
      readonly alias?: string;
      readonly columns?: readonly { readonly dataType: unknown; readonly name: string }[];
      readonly identity: TableIdentity;
    };
  },
  tables: Parameters<typeof relationsOf>[0],
  visit: VisitEnumLiteral,
  owner: EnumLiteralOwner,
): void => {
  const { alias, columns, identity } = parts.target;
  const base: Environment = { ctes: new Map(), relation: relationsOf(tables) };
  const own = tableColumns(columns ?? []);
  const environment: Environment = {
    ...base,
    levels: [
      [
        {
          columns: own,
          name: alias ?? identity.name,
          ...(alias === undefined && identity.schema !== undefined
            ? { schema: identity.schema }
            : {}),
        },
        ...fromEntries(parts.from, base),
        ...(parts.excluded === true ? [{ columns: own, name: "excluded" }] : []),
      ],
    ],
  };
  const { typed, walk } = walker(visit, owner);
  for (const [value, dataType] of parts.assigned) {
    const type = scalarEnum(dataType);
    if (type === undefined) {
      walk(value, environment);
    } else {
      typed(value, type, false, environment);
    }
  }
  walk(parts.from, environment);
  walk(parts.read, environment);
  const { returning } = parts;
  if (returning !== undefined) {
    const rows = [returning.oldAlias ?? "old", returning.newAlias ?? "new"].map((name) => ({
      columns: own,
      name,
    }));
    walk(returning.outputs, {
      ...environment,
      levels: [[...environment.levels![0]!, ...rows]],
    });
  }
};
