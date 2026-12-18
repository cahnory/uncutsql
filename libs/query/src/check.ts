// The checker: resolves paths, types expressions and reports what is wrong, with the messages the
// types show. It is the runtime twin of `types/`: a definition built dynamically is only checked
// here. The compiler reuses its resolution (`Checker.resolve`, `Checker.typeOf`).
import { arithmetics, comparisons, isNonZero, nullSafeComparisons, textTests } from "./ast.ts";
import type {
  Conflict,
  Create,
  CreateRow,
  Delete,
  Expr,
  GraphIssue,
  Location,
  Mutation,
  Nested,
  NestedCreate,
  NestedLink,
  NodeExpr,
  Query,
  ScalarFn,
  Update,
} from "./ast.ts";
import type {
  GraphColumn,
  GraphColumnType,
  GraphRead,
  GraphRelation,
  GraphSchema,
  GraphTable,
  SqlDialect,
} from "./schema.ts";

export type Scalar = "binary" | "boolean" | "json" | "number" | "string" | "unknown";

/** The type of one value: its scalar, whether it may be NULL, and the column it comes from. */
export interface ValueType {
  readonly column?: GraphColumnType;
  readonly nullable: boolean;
  /** The representation of the column the value comes from, when a profile gives one. */
  readonly read?: GraphRead;
  /** A number that may not be whole (real, decimal): each dialect writes it its own way as text. */
  readonly real?: true;
  /** `null` for the literal null: it has no type of its own. */
  readonly scalar: Scalar | null;
  /** An integer that may go beyond 2^53 (a wide column, its sum): it travels as text. */
  readonly wide?: true;
}

/**
 * A scope is a row the paths start from: a node of a query, a row being written, the root.
 * - `creating`: the row being created; its own columns cannot be read in its values.
 * - `write`: what a path may reach: everything (`read`), the columns of the current and parent rows
 *   only (`values`, `set`), the columns of the deleted row (`returning`), or of the row written to
 *   a table without a key, which cannot be read back (`written`).
 */
export interface Scope {
  readonly columns: Readonly<Record<string, GraphColumn | ValueType>>;
  readonly creating?: true;
  readonly derived?: true;
  /**
   * A grouped node: its rows are groups. A path that a key names is that key's value, `.` is the
   * group's rows, any other path is the set of its rows' values (read in `rows`).
   */
  readonly group?: { readonly keys: readonly string[]; readonly rows: Scope };
  readonly id: string;
  readonly keys: GraphTable["keys"];
  /**
   * A derived row: the relations of its rows it does not keep, with the columns it does not copy
   * (see `Checker.keptOf`).
   */
  readonly lost?: Readonly<Record<string, readonly string[]>>;
  readonly parent: Scope | null;
  /** `~new` is the row proposed to an upsert (`EXCLUDED`). */
  readonly proposed?: Scope;
  readonly relations: GraphTable["relations"];
  readonly root: Scope | null;
  readonly select: Readonly<Record<string, Expr>> | null;
  readonly table: string | null;
  readonly write: "conflict" | "read" | "returning" | "set" | "setRead" | "values" | "written";
}

export type Hop =
  | { readonly kind: "new"; readonly scope: Scope }
  | {
      readonly inner: Scope;
      readonly kind: "node";
      readonly node: NodeExpr;
      readonly scope: Scope;
    }
  | {
      readonly kind: "relation";
      readonly relation: GraphRelation;
      readonly table: string;
    }
  | { readonly kind: "table"; readonly table: string };

export type End =
  | {
      readonly column: GraphColumn;
      readonly kind: "column";
      readonly name: string;
    }
  /** A key of a grouped node: the value it groups by. */
  | { readonly index: number; readonly kind: "key" }
  | { readonly expr: Expr; readonly kind: "field"; readonly scope: Scope }
  | { readonly kind: "field"; readonly name: string }
  | { readonly kind: "rows" };

export interface Value {
  readonly kind: "value";
  readonly many: boolean;
  /** Set when the value is a param: its type comes from the position it is written in. */
  readonly param?: string;
  readonly type: ValueType;
}

export interface Rows {
  readonly kind: "rows";
  readonly many: boolean;
  readonly nullable: boolean;
  readonly scope: Scope;
}

export interface Fail {
  readonly hint?: {
    readonly prefix: string;
    readonly scope: Scope;
    readonly trail: readonly string[];
  };
  readonly kind: "fail";
  readonly message: string;
}

export type Result = Fail | Rows | Value;

export interface Resolution {
  /** The scope the walk starts from, after `..` and `/`. */
  readonly anchor: Scope;
  readonly end: End;
  readonly hops: readonly Hop[];
  readonly result: Result;
}

const noRow = { columns: {}, keys: [], relations: {} } satisfies Pick<
  Scope,
  "columns" | "keys" | "relations"
>;

type Expectation =
  | "boolean"
  | "distinct"
  | "field"
  | "known"
  | "number"
  | "numbers"
  | "ordered"
  | "rows"
  | "set"
  | "string"
  | "value"
  | "values";

const expected: Record<Expectation, string> = {
  boolean: "a boolean",
  distinct: "a set of values that compare (json cannot)",
  field: "a value, a set of values or a node",
  known:
    "a boolean that is never unknown (NOT unknown stays unknown, the NULL rows would be dropped): compare with isDistinct/isNotDistinct or test isNull",
  number: "a number",
  numbers: "a set of numbers",
  ordered: "a single value that can be sorted (json cannot)",
  rows: "rows",
  set: "a set of rows or values",
  string: "a string",
  value: "a single value",
  values: "a set of values",
};

const scalarOf = (type: GraphColumnType): Scalar => {
  switch (type) {
    case "integer":
    case "real":
      return "number";
    case "boolean":
      return "boolean";
    case "json":
      return "json";
    case "binary":
      return "binary";
    default:
      return "string";
  }
};

const typeName = (type: ValueType) =>
  type.scalar === null ? "null" : `${type.scalar}${type.nullable ? " | null" : ""}`;

const describe = (result: Result) =>
  result.kind === "value"
    ? result.many
      ? `a set of ${typeName(result.type)} (the path crosses a 'many' relation)`
      : `a single ${typeName(result.type)}`
    : result.kind === "rows"
      ? result.many
        ? "a set of rows"
        : "a row"
      : "an invalid expression";

const fits = (result: Result, expectation: Expectation): boolean => {
  switch (expectation) {
    case "field":
      return result.kind === "value";
    case "value":
      return result.kind === "value" && !result.many;
    case "boolean":
      return (
        result.kind === "value" &&
        !result.many &&
        (result.type.scalar === "boolean" ||
          result.type.scalar === "unknown" ||
          result.type.scalar === null)
      );
    case "known":
      return (
        result.kind === "value" &&
        !result.many &&
        (result.type.scalar === "boolean" || result.type.scalar === "unknown") &&
        !result.type.nullable
      );
    case "number":
      return (
        result.kind === "value" &&
        !result.many &&
        (result.type.scalar === "number" || result.type.scalar === "unknown")
      );
    case "string":
      return (
        result.kind === "value" &&
        !result.many &&
        (result.type.scalar === "string" || result.type.scalar === "unknown")
      );
    case "ordered":
      return result.kind === "value" && !result.many && result.type.scalar !== "json";
    case "values":
      return result.kind === "value" && result.many;
    case "distinct":
      return result.kind === "value" && result.many && result.type.scalar !== "json";
    case "numbers":
      return (
        result.kind === "value" &&
        result.many &&
        (result.type.scalar === "number" || result.type.scalar === "unknown")
      );
    case "set":
      return (result.kind === "rows" || result.kind === "value") && result.many;
    case "rows":
      return result.kind === "rows";
  }
};

const mismatch = (result: Result, expectation: Expectation) =>
  `got ${describe(result)}, expected ${expected[expectation]}`;

const single = (type: ValueType): Value => ({
  kind: "value",
  many: false,
  type,
});
/**
 * Each dialect writes a real or a decimal its own way (`1.0` or `1`): across several targets, the
 * application formats it.
 */
const REAL_IN_TEXT =
  "concat takes no real or decimal number across several targets: each dialect writes it its own way";

const isReal = (result: Result): boolean => result.kind === "value" && result.type.real === true;

/** A lock holds the rows a query reads back: a node only counted or tested gives none. */
const NODE_LOCK = "lock takes the rows of a node selected as a field, not of one counted or tested";
/** onMissing fails the whole run: a missing row inside a row's fields would fail all the others. */
const NODE_ON_MISSING =
  "onMissing takes a node selected at the query's root, not one inside a row, counted or tested";

const boolean = (nullable: boolean): Value => single({ nullable, scalar: "boolean" });
const fail = (message: string, hint?: Fail["hint"]): Fail =>
  hint === undefined ? { kind: "fail", message } : { hint, kind: "fail", message };

const isIn = <T extends string>(list: readonly T[], key: string): key is T =>
  (list as readonly string[]).includes(key);

const split = (path: string) => path.split("/");
const rootOf = (scope: Scope): Scope => scope.root ?? scope;
const join = (trail: readonly string[]) => trail.join(" → ");
const aliasId = (scope: Scope, alias: string) => `${scope.id}/$${alias}`;
const quoteKeys = (keys: readonly (readonly string[])[]) =>
  keys.map((key) => JSON.stringify(key.join(", "))).join(" | ");

/** The param types a definition needs, merged across the positions each param is written in. */
export interface ParamType {
  readonly column?: GraphColumnType;
  /** A row count (`limit`, `offset`): SQLite reads a negative one as no limit, PostgreSQL refuses it. */
  readonly count?: true;
  /** A list of values (`in`): an array whose elements fit the rest of the type. */
  readonly list?: true;
  readonly nullable: boolean;
  /** The representation of the column the param is written to or compared with. */
  readonly read?: GraphRead;
  readonly scalar: Scalar;
}

/** The position of a `limit` or an `offset` param. */
const countParam: ParamType = {
  column: "integer",
  count: true,
  nullable: false,
  scalar: "number",
};

/** The id of the source of a create with `from`. */
export const FROM_ID = "/~from";

/** A node whose rows are cut (`limit`, `offset`): its rows depend on its order. */
export const isCut = (node: NodeExpr): boolean =>
  node.limit !== undefined || node.offset !== undefined;

export class Checker {
  readonly issues: GraphIssue[] = [];
  readonly params = new Map<string, ParamType>();
  private readonly paramConflicts = new Set<string>();

  readonly schema: GraphSchema;
  /** Several targets: what each dialect writes its own way is refused (see REAL_IN_TEXT). */
  private readonly portable: boolean;

  constructor(schema: GraphSchema, targets: readonly SqlDialect[] = [schema.dialect]) {
    this.schema = schema;
    this.portable = targets.length > 1;
  }

  private table(name: string | null): GraphTable | undefined {
    return name === null ? undefined : this.schema.tables[name];
  }

  private tableRow(name: string | null): Pick<Scope, "columns" | "keys" | "relations"> {
    const { columns, keys, relations } = this.table(name) ?? noRow;
    return { columns, keys, relations };
  }

  private issue(location: Location, message: string) {
    this.issues.push({
      location,
      message: message.startsWith("✗") ? message : `✗ ${message}`,
    });
  }

  // -------------------------------------------------------------------------
  // Path walk: one segment at a time, carrying cardinality and nullability.

  resolve(path: string, scope: Scope, trail: readonly string[]): Resolution {
    let anchor = scope;
    let segments = split(path);
    let prefix = "";
    if (path.startsWith("/")) {
      anchor = rootOf(scope);
      segments = segments.slice(1);
      prefix = "/";
      if (scope.write !== "read") {
        return this.stop(anchor, `'${path}': ${this.noRead(scope)}`);
      }
    }
    // `.` and `..` only at the start: `..` after going down is refused, a `.` anywhere is skipped.
    let index = 0;
    for (; index < segments.length; index += 1) {
      const head = segments[index]!;
      if (head === ".") {
        prefix += "./";
        continue;
      }
      if (head === "..") {
        if (anchor.parent === null) {
          return this.stop(anchor, `'${path}': nothing above the query root`);
        }
        if (anchor.parent.table === null && anchor.parent.write === "values") {
          return this.stop(anchor, `'${path}': ${BEFORE}`);
        }
        anchor = anchor.parent;
        prefix += "../";
        continue;
      }
      break;
    }
    if (anchor.group !== undefined && !path.startsWith("/")) {
      const rest = segments.slice(index).filter((segment) => segment !== ".");
      if (rest[0]?.startsWith("$") !== true) {
        return this.resolveInGroup(path, anchor, anchor.group, rest.join("/"), trail);
      }
    }
    const hops: Hop[] = [];
    let current = anchor;
    let many = false;
    let nullable = false;
    const rest = segments.slice(index);
    for (let position = 0; position < rest.length; position += 1) {
      const head = rest[position]!;
      const last = position === rest.length - 1;
      if (head === ".") {
        prefix += "./";
        continue;
      }
      if (head === "..") {
        return this.stop(anchor, `'${path}': '..' is only allowed at the start of a path`);
      }
      if (head === "~new") {
        if (position !== 0 || current.proposed === undefined) {
          return this.stop(
            anchor,
            `'${path}': '~new' is the row proposed to an upsert, it only starts a path in onConflict (set, where)`,
          );
        }
        current = current.proposed;
        hops.push({ kind: "new", scope: current });
        prefix += "~new/";
        continue;
      }
      if (head.startsWith("$")) {
        if (current.write !== "read") {
          return this.stop(anchor, `'${path}': ${this.noRead(current)}`);
        }
        const alias = head.slice(1);
        const field = current.select?.[alias];
        if (
          field === undefined ||
          current.select === null ||
          !Object.hasOwn(current.select, alias)
        ) {
          return this.stop(anchor, `'${path}': unknown segment '${head}'`, {
            prefix,
            scope: current,
            trail,
          });
        }
        const id = aliasId(current, alias);
        if (trail.includes(id)) {
          return this.stop(anchor, `'${path}': cycle ${join([...trail, id])}`, {
            prefix,
            scope: current,
            trail,
          });
        }
        if (field.kind === "node") {
          if (typeof field.from !== "string" && hops.length > 0) {
            return this.stop(
              anchor,
              `'${path}': '${head}' reads a source, it can only start a path in v1`,
            );
          }
          if (field.groupBy !== undefined) {
            return this.stop(anchor, `'${path}': '${head}' is a grouped node: ${GROUP_SELECTED}`);
          }
          if (isCut(field) && hops.length > 0) {
            // Its rows would depend on the row before it: that needs LATERAL, left out of v1.
            return this.stop(
              anchor,
              `'${path}': '${head}' has a limit or an offset, it can only start a path in v1`,
            );
          }
          const rows = this.nodeOf(field, current, id, [...trail, id]);
          if (rows.kind === "fail") {
            return this.stop(anchor, `'${path}' → ${rows.message}`, {
              prefix,
              scope: current,
              trail,
            });
          }
          if (rows.kind !== "rows") {
            return this.stop(anchor, `'${path}': '${head}' is not rows`);
          }
          if (hops.length > 0 && rows.scope.derived === true) {
            // The node reaches a source through an alias (`wrap: { from: "$recent" }`): same refusal.
            return this.stop(
              anchor,
              `'${path}': '${head}' reads a source, it can only start a path in v1`,
            );
          }
          hops.push({
            inner: rows.scope,
            kind: "node",
            node: field,
            scope: current,
          });
          many ||= rows.many;
          nullable ||= rows.nullable;
          current = rows.scope;
          prefix += `${head}/`;
          continue;
        }
        if (!last) {
          return this.stop(anchor, `'${path}': '${head}' is a value, the path cannot go further`);
        }
        const result = this.typeOf(field, current, [...trail, id]);
        if (result.kind === "fail") {
          return this.stop(anchor, `'${path}' → ${result.message}`, {
            prefix,
            scope: current,
            trail,
          });
        }
        if (result.kind !== "value" || result.many) {
          return this.stop(anchor, `'${path}': '${head}' is not a single value`);
        }
        return {
          anchor,
          end: { expr: field, kind: "field", scope: current },
          hops,
          result: {
            kind: "value",
            many,
            type: {
              ...result.type,
              nullable: result.type.nullable || nullable,
            },
          },
        };
      }
      if (current.table === null && current.derived !== true) {
        // At the root: a table.
        const target = this.schema.tables[head];
        if (target === undefined || current.write !== "read") {
          return this.stop(
            anchor,
            current.write === "read"
              ? `'${path}': unknown segment '${head}'${prefix === "" ? literalHint : ""}`
              : `'${path}': ${this.noRead(current)}`,
            { prefix, scope: current, trail },
          );
        }
        hops.push({ kind: "table", table: head });
        current = {
          ...this.tableRow(head),
          id: `/${head}`,
          parent: current,
          root: rootOf(current),
          select: null,
          table: head,
          write: "read",
        };
        many = true;
        prefix += `${head}/`;
        continue;
      }
      const column = current.columns[head];
      if (column !== undefined && Object.hasOwn(current.columns, head)) {
        if (!last) {
          return this.stop(anchor, `'${path}': '${head}' is a column, the path cannot go further`);
        }
        if (
          current.creating === true &&
          hops.length === 0 &&
          current === anchor &&
          anchor === scope
        ) {
          return this.stop(
            anchor,
            `'${path}': the row being created cannot be read in its own values, use '..' for the parent row or a param`,
          );
        }
        if ("scalar" in column) {
          return {
            anchor,
            end: { kind: "field", name: head },
            hops,
            result: {
              kind: "value",
              many,
              type: { ...column, nullable: column.nullable || nullable },
            },
          };
        }
        return {
          anchor,
          end: { column, kind: "column", name: head },
          hops,
          result: {
            kind: "value",
            many,
            type: {
              column: column.type,
              nullable: column.nullable || nullable,
              scalar: scalarOf(column.type),
              ...(column.type === "real" || column.type === "decimal"
                ? { real: true as const }
                : {}),
              ...(column.wide === true ? { wide: true as const } : {}),
              ...(column.read === undefined ? {} : { read: column.read }),
            },
          },
        };
      }
      const relation = current.relations[head];
      if (relation !== undefined && Object.hasOwn(current.relations, head)) {
        const one = current.write === "values" || current.write === "conflict";
        if (one && relation.cardinality === "many") {
          return this.stop(anchor, `'${path}': ${this.noRead(current)}`);
        }
        if (current.write !== "read" && current.write !== "setRead" && !one) {
          return this.stop(anchor, `'${path}': ${this.noRead(current)}`);
        }
        hops.push({ kind: "relation", relation, table: relation.table });
        current = {
          ...this.tableRow(relation.table),
          id: `${current.id}/${head}`,
          parent: current,
          root: rootOf(current),
          select: null,
          table: relation.table,
          write: "read",
        };
        many ||= relation.cardinality === "many";
        nullable ||= relation.nullable;
        prefix += `${head}/`;
        continue;
      }
      const missing = Object.hasOwn(current.lost ?? {}, head) ? current.lost![head]! : [];
      return this.stop(
        anchor,
        missing.length > 0
          ? `'${path}': unknown segment '${head}': the source does not copy ${missing.map((name) => `'${name}'`).join(", ")}`
          : `'${path}': unknown segment '${head}'${prefix === "" ? literalHint : ""}`,
        { prefix, scope: current, trail },
      );
    }
    return {
      anchor,
      end: { kind: "rows" },
      hops,
      result: { kind: "rows", many, nullable, scope: current },
    };
  }

  /** A path read from a group (see `Scope.group`). */
  private resolveInGroup(
    path: string,
    anchor: Scope,
    group: NonNullable<Scope["group"]>,
    rest: string,
    trail: readonly string[],
  ): Resolution {
    if (rest === "") {
      return {
        anchor,
        end: { kind: "rows" },
        hops: [],
        result: {
          kind: "rows",
          many: true,
          nullable: false,
          scope: group.rows,
        },
      };
    }
    const inner = this.resolve(rest, group.rows, trail);
    if (inner.result.kind === "fail") {
      return { ...inner, anchor };
    }
    const index = group.keys.indexOf(rest);
    if (index >= 0) {
      return {
        anchor,
        end: { index, kind: "key" },
        hops: [],
        result: inner.result,
      };
    }
    if (inner.result.kind !== "value" || inner.result.many) {
      return this.stop(anchor, `'${path}': ${GROUP_VALUES}`);
    }
    return { ...inner, result: { ...inner.result, many: true } };
  }

  private noRead(scope: Scope) {
    switch (scope.write) {
      case "values":
        return VALUES_ONE;
      case "conflict":
        return "onConflict reads other rows through the 'one' relations of the row only";
      case "set":
        return "set cannot read other rows in v1, pass it as a param";
      case "setRead":
        return "set reads other rows through the row's relations only";
      case "written":
        return `'${scope.table ?? ""}' has no key: the select of a create or an update reads the columns of the written row only`;
      default:
        return "the select of a delete reads the columns of the deleted row only";
    }
  }

  private stop(anchor: Scope, message: string, hint?: Fail["hint"]): Resolution {
    return {
      anchor,
      end: { kind: "rows" },
      hops: [],
      result: fail(message, hint),
    };
  }

  /** Valid next segments after `prefix`: schema names, and aliases that do not close a cycle. */
  suggestions(hint: NonNullable<Fail["hint"]>): string[] {
    const { prefix, scope, trail } = hint;
    const names =
      scope.table === null && scope.derived !== true
        ? scope.write === "read"
          ? Object.keys(this.schema.tables)
          : []
        : [
            ...Object.keys(scope.columns),
            ...(scope.write === "read" || scope.write === "setRead"
              ? Object.keys(scope.relations)
              : scope.write === "values" || scope.write === "conflict"
                ? Object.keys(scope.relations).filter(
                    (name) => scope.relations[name]!.cardinality === "one",
                  )
                : []),
          ];
    const aliases =
      scope.select === null || scope.write !== "read"
        ? []
        : Object.keys(scope.select)
            .filter((alias) => this.resolve(`$${alias}`, scope, trail).result.kind !== "fail")
            .map((alias) => `$${alias}`);
    return [...names, ...aliases].map((name) => `${prefix}${name}`);
  }

  // A node's `from` is resolved in the scope around it. A filtered `one` node becomes nullable:
  // the `where` can reject the only row.
  nodeScope(node: NodeExpr, scope: Scope, id: string, trail: readonly string[]): Result {
    const eachId = node.groupBy === undefined ? id : `${id}/~rows`;
    const resolved =
      typeof node.from === "string"
        ? this.resolve(node.from, scope, trail).result
        : this.nodeScope(node.from, scope, `${eachId}/~source`, trail);
    if (resolved.kind === "fail") {
      return resolved;
    }
    if (resolved.kind !== "rows") {
      return fail(`'${node.from}': 'from' must lead to rows, not to a value`);
    }
    const result =
      typeof node.from === "string" ? resolved : this.sourceScope(node.from, resolved, trail);
    const { columns, derived, keys, lost, relations, table } = result.scope;
    const each: Scope = {
      columns,
      ...(derived === undefined ? {} : { derived }),
      id: eachId,
      keys,
      ...(lost === undefined ? {} : { lost }),
      parent: scope,
      relations,
      root: rootOf(scope),
      select: node.groupBy === undefined ? node.select : null,
      table,
      write: "read",
    };
    if (node.groupBy !== undefined) {
      return {
        kind: "rows",
        many: true,
        nullable: false,
        scope: {
          ...each,
          group: { keys: groupKeys(node), rows: each },
          id,
          select: node.select,
        },
      };
    }
    // A where that fixes a whole key leaves at most one row: the node is a nullable `one`.
    const many = result.many && !(node.where !== undefined && this.fixesKey(node.where, keys));
    return {
      kind: "rows",
      many,
      // `onMissing: "fail"` fails the run rather than give no row.
      nullable:
        many || node.onMissing !== undefined
          ? false
          : node.where !== undefined
            ? true
            : result.nullable,
      scope: each,
    };
  }

  private sourceScope(node: NodeExpr, rows: Rows, trail: readonly string[]): Rows {
    const columns = Object.fromEntries(
      Object.entries(node.select ?? {}).flatMap(([name, field]) => {
        const result = this.typeOf(field, rows.scope, [...trail, aliasId(rows.scope, name)]);
        return result.kind === "value" && !result.many ? [[name, result.type]] : [];
      }),
    );
    const kept = this.keptOf(node, rows.scope.group?.rows ?? rows.scope);
    return {
      kind: "rows",
      many: true,
      nullable: false,
      scope: { ...rows.scope, ...kept, columns, derived: true, table: null },
    };
  }

  /**
   * The ONE rule of what a derived row keeps (ADR 0063 Decision 3). A field copies a column when it
   * is a plain path (no `/`, no `..`, no `$alias`) naming a column of `scope`, the own scope of the
   * source: its table, or the derived row of a source it reads. That makes the rule compose: a
   * source of a source keeps what the inner row kept.
   */
  private copied(field: Expr, scope: Scope): string | undefined {
    if (field.kind !== "ref") {
      return undefined;
    }
    const name = field.path.replace(/^(\.\/)+/, "");
    return name !== "" &&
      !name.includes("/") &&
      !name.startsWith(".") &&
      !name.startsWith("$") &&
      Object.hasOwn(scope.columns, name)
      ? name
      : undefined;
  }

  /**
   * The keys and relations a source keeps, in the names of its fields, and the columns each other
   * relation misses.
   * - Keys: a non-grouped source keeps each key it copies whole; a grouped one has for key the
   *   fields copying all its group keys, when each is a plain column path. A key with a column
   *   copied by several fields is not kept: it would have several names.
   * - Relations: a `one` relation whose columns on the row are all copied, by any field (the first
   *   one joins it); a `many` relation when its columns are a key the source keeps.
   */
  private keptOf(node: NodeExpr, scope: Scope): Pick<Scope, "keys" | "lost" | "relations"> {
    const names = new Map<string, string>();
    const twice = new Set<string>();
    for (const [name, field] of Object.entries(node.select ?? {})) {
      const column = this.copied(field, scope);
      if (column !== undefined) {
        if (names.has(column)) {
          twice.add(column);
        } else {
          names.set(column, name);
        }
      }
    }
    const once = (column: string | undefined) =>
      column !== undefined && names.has(column) && !twice.has(column);
    const rename = (columns: readonly string[]) => columns.map((column) => names.get(column)!);
    const keptKeys = scope.keys.filter((key) => key.every(once));
    const groups = (node.groupBy ?? []).map((item) => this.copied(item, scope));
    const keys =
      node.groupBy === undefined
        ? keptKeys.map(rename)
        : groups.length > 0 && groups.every(once)
          ? [rename(groups as string[])]
          : [];
    const relations: Record<string, GraphRelation> = {};
    const lost: Record<string, readonly string[]> = {};
    for (const [name, relation] of Object.entries(scope.relations)) {
      const locals = relation.on.map(([local]) => local);
      const referenced = (key: readonly string[]) =>
        key.length === locals.length && key.every((column) => locals.includes(column));
      if (
        locals.every((column) => names.has(column)) &&
        (relation.cardinality === "one" || keptKeys.some(referenced))
      ) {
        relations[name] = {
          ...relation,
          on: relation.on.map(([local, remote]) => [names.get(local)!, remote]),
        };
      } else {
        lost[name] = locals.filter((column) => !names.has(column));
      }
    }
    // A relation the row inherits as lost (a source of a source) stays lost.
    for (const [name, missing] of Object.entries(scope.lost ?? {})) {
      lost[name] = missing;
    }
    return { keys, lost, relations };
  }

  /**
   * Whether `where` fixes every column of a key of `table`: `eq` (alone or under `and`) between a
   * column of the row and a fixed value (a literal, a param, a `../` path). `isNotDistinct` does
   * not count: a unique key may hold several NULLs.
   */
  fixesKey(where: Expr, keys: Scope["keys"]): boolean {
    const pinned = new Set<string>();
    const fixed = (expr: Expr) =>
      expr.kind === "param" ||
      (expr.kind === "value" && expr.value !== null) ||
      (expr.kind === "ref" && expr.path.startsWith("../"));
    const column = (expr: Expr) => {
      if (expr.kind !== "ref") {
        return undefined;
      }
      const name = expr.path.replace(/^\.\//, "");
      return name.includes("/") || name.startsWith("$") || name.startsWith(".") ? undefined : name;
    };
    const collect = (expr: Expr): void => {
      if (expr.kind !== "call") {
        return;
      }
      if (expr.fn === "and") {
        return expr.args.forEach(collect);
      }
      if (expr.fn === "eq" && expr.args.length === 2) {
        const [a, b] = expr.args as [Expr, Expr];
        for (const [side, other] of [
          [a, b],
          [b, a],
        ] as const) {
          const name = column(side);
          if (name !== undefined && fixed(other)) {
            pinned.add(name);
          }
        }
      }
    };
    collect(where);
    return keys.some((key) => key.every((name) => pinned.has(name)));
  }

  // Referencing a node depends on its rows: its `from`, its `where`, and its order when it is cut.
  nodeOf(node: NodeExpr, scope: Scope, id: string, trail: readonly string[]): Result {
    const rows = this.nodeScope(node, scope, id, trail);
    if (rows.kind !== "rows") {
      return rows;
    }
    const depends = [
      ...(node.where === undefined ? [] : [node.where]),
      ...(isCut(node) ? (node.orderBy ?? []).map((item) => item.expr) : []),
    ];
    return this.firstFail(depends, rows.scope, trail) ?? rows;
  }

  // -------------------------------------------------------------------------
  // Expression typing. SQL logic has three values: a comparison with a NULL operand is unknown,
  // returned as NULL, so it is typed `boolean | null` as soon as an operand may be NULL.

  typeOf(expr: Expr, scope: Scope, trail: readonly string[]): Result {
    switch (expr.kind) {
      case "ref":
        return this.resolve(expr.path, scope, trail).result;
      case "value":
        return single({
          nullable: expr.value === null,
          ...(typeof expr.value === "number" && !Number.isInteger(expr.value)
            ? { real: true as const }
            : {}),
          scalar:
            expr.value === null
              ? null
              : typeof expr.value === "string"
                ? "string"
                : typeof expr.value === "number"
                  ? "number"
                  : "boolean",
        });
      case "param":
        return {
          kind: "value",
          many: false,
          param: expr.name,
          type: { nullable: false, scalar: "unknown" },
        };
      case "node":
        return this.nodeOf(expr, scope, `${scope.id}/~inline`, trail);
      case "list": {
        // A set of values: the first known scalar types it, NULL if any item may be NULL.
        const failed = this.firstFail(expr.items, scope, trail);
        if (failed !== undefined) {
          return failed;
        }
        const known = expr.items
          .map((item) => this.typeOf(item, scope, trail))
          .find(
            (result): result is Value =>
              result.kind === "value" &&
              result.type.scalar !== null &&
              result.type.scalar !== "unknown",
          );
        return {
          kind: "value",
          many: true,
          type: {
            nullable: this.anyNull(expr.items, scope, trail),
            scalar: known?.type.scalar ?? "unknown",
          },
        };
      }
      case "aggregate": {
        const arg = this.typeOf(expr.arg, scope, trail);
        if (arg.kind === "fail") {
          return arg;
        }
        if (expr.fn === "exists") {
          return boolean(false);
        }
        if (expr.fn === "count" || expr.fn === "countDistinct") {
          return single({ nullable: false, scalar: "number" });
        }
        if (expr.fn === "avg" || expr.fn === "avgDistinct") {
          // Not whole, and each database rounds it its own way: an approximate number.
          return single({ nullable: true, real: true, scalar: "number" });
        }
        if (expr.fn === "sum" || expr.fn === "sumDistinct") {
          // A sum of integers may go beyond what each one holds.
          const integers = arg.kind === "value" && arg.type.column === "integer";
          return single({
            nullable: true,
            scalar: "number",
            ...(integers ? { wide: true } : {}),
            ...(isReal(arg) ? { real: true } : {}),
          });
        }
        return arg.kind === "value"
          ? single({ ...arg.type, nullable: true })
          : fail("min/max takes a set of values");
      }
      case "call":
        return this.typeOfCall(expr.fn, expr.args, scope, trail);
    }
  }

  private firstFail(
    args: readonly Expr[],
    scope: Scope,
    trail: readonly string[],
  ): Fail | undefined {
    for (const arg of args) {
      const result = this.typeOf(arg, scope, trail);
      if (result.kind === "fail") {
        return result;
      }
    }
    return undefined;
  }

  private anyReal(args: readonly Expr[], scope: Scope, trail: readonly string[]) {
    return args.some((arg) => isReal(this.typeOf(arg, scope, trail)));
  }

  private anyNull(args: readonly Expr[], scope: Scope, trail: readonly string[]) {
    return args.some((arg) => {
      const result = this.typeOf(arg, scope, trail);
      return result.kind === "value" && (result.type.nullable || result.type.scalar === null);
    });
  }

  private typeOfCall(
    fn: ScalarFn,
    args: readonly Expr[],
    scope: Scope,
    trail: readonly string[],
  ): Result {
    const failed = this.firstFail(args, scope, trail);
    if (failed !== undefined) {
      return failed;
    }
    if (fn === "isNull" || isIn(nullSafeComparisons, fn)) {
      return boolean(false);
    }
    if (
      isIn(comparisons, fn) ||
      isIn(textTests, fn) ||
      fn === "in" ||
      fn === "and" ||
      fn === "or" ||
      fn === "not"
    ) {
      return boolean(this.anyNull(args, scope, trail));
    }
    if (fn === "concat") {
      return single({
        nullable: this.anyNull(args, scope, trail),
        scalar: "string",
      });
    }
    if (isIn(arithmetics, fn)) {
      // A division by zero gives NULL: a divisor other than a literal may be zero.
      const byZero = fn === "div" && args.slice(1).some((arg) => !isNonZero(arg));
      const real = this.anyReal(args, scope, trail);
      // An integer result is as wide as its widest operand: it travels as text, never rounded.
      const wide =
        !real &&
        args.some((arg) => {
          const result = this.typeOf(arg, scope, trail);
          return result.kind === "value" && result.type.wide === true;
        });
      return single({
        nullable: byZero || this.anyNull(args, scope, trail),
        ...(real ? { real: true } : {}),
        ...(wide ? { wide: true } : {}),
        scalar: "number",
      });
    }
    const types = args.map((arg) => this.typeOf(arg, scope, trail));
    const first = types.find(
      (result): result is Value =>
        result.kind === "value" && result.type.scalar !== null && result.type.scalar !== "unknown",
    );
    if (fn === "required") {
      const [only] = types;
      return only?.kind === "value"
        ? single({ ...only.type, nullable: false })
        : fail("required takes one value");
    }
    // coalesce: NULL only when every operand may be NULL.
    return single({
      ...(first?.type.column === undefined ? {} : { column: first.type.column }),
      ...(types.some((result) => result.kind === "value" && result.type.wide === true)
        ? { wide: true as const }
        : {}),
      nullable: types.every(
        (result) => result.kind !== "value" || result.type.nullable || result.type.scalar === null,
      ),
      ...(types.some(isReal) ? { real: true as const } : {}),
      scalar: first?.type.scalar ?? "unknown",
    });
  }

  // -------------------------------------------------------------------------
  // Validation: reports each wrong leaf, at its location.

  private param(name: string, type: ParamType, at: Location) {
    const known = this.params.get(name);
    if (known === undefined) {
      this.params.set(name, type);
      return;
    }
    if (known.scalar !== type.scalar) {
      if (!this.paramConflicts.has(name)) {
        this.paramConflicts.add(name);
        const [first, second] = [known.scalar, type.scalar].sort();
        this.issue(at, `param '${name}' is used as ${first} and as ${second}`);
      }
      return;
    }
    if ((known.list === true) !== (type.list === true)) {
      if (!this.paramConflicts.has(name)) {
        this.paramConflicts.add(name);
        this.issue(at, `param '${name}' is used as a list and as a single value`);
      }
      return;
    }
    // A value that fits every position: NULL only if every position takes it.
    this.params.set(name, {
      ...(known.count === true || type.count === true ? { count: true as const } : {}),
      ...(known.list === true ? { list: true as const } : {}),
      ...((known.read ?? type.read) === undefined ? {} : { read: (known.read ?? type.read)! }),
      ...(known.column === "integer" || type.column === undefined
        ? known.column === undefined
          ? {}
          : { column: known.column }
        : { column: type.column }),
      nullable: known.nullable && type.nullable,
      scalar: known.scalar,
    });
  }

  /** Validates `expr` where `expectation` is wanted; `position` types a param written there. */
  validate(
    expr: Expr,
    scope: Scope,
    expectation: Expectation,
    trail: readonly string[],
    at: Location,
    position?: ParamType,
  ): void {
    switch (expr.kind) {
      case "ref":
        return this.validatePath(expr.path, scope, expectation, trail, at);
      case "param": {
        const type =
          position ??
          (expectation === "boolean" || expectation === "known"
            ? { nullable: false, scalar: "boolean" as const }
            : expectation === "number"
              ? { nullable: false, scalar: "number" as const }
              : expectation === "string"
                ? { nullable: false, scalar: "string" as const }
                : undefined);
        if (type === undefined || type.scalar === "unknown") {
          this.issue(
            [...at, "param"],
            `cannot infer the type of '${expr.name}': write it where a column or an operand gives it a type`,
          );
          return;
        }
        return this.param(expr.name, type, [...at, "param"]);
      }
      case "value": {
        const result = this.typeOf(expr, scope, trail);
        if (!fits(result, expectation)) {
          this.issue(at, mismatch(result, expectation));
        }
        return;
      }
      case "node":
        return this.validateNode(expr, scope, expectation, trail, at, `${scope.id}/~inline`);
      case "aggregate": {
        // As the types do: an operator that does not fit is reported whole, its operands are not.
        const result = this.typeOf(expr, scope, trail);
        if (result.kind !== "fail" && !fits(result, expectation)) {
          this.issue(at, mismatch(result, expectation));
          return;
        }
        const of =
          expr.fn === "count"
            ? "set"
            : expr.fn === "exists"
              ? "rows"
              : expr.fn === "countDistinct"
                ? "distinct"
                : expr.fn === "sum" ||
                    expr.fn === "avg" ||
                    expr.fn === "sumDistinct" ||
                    expr.fn === "avgDistinct"
                  ? "numbers"
                  : "values";
        return this.validate(expr.arg, scope, of, trail, [...at, expr.fn]);
      }
      case "list":
        this.issue(at, "a list of values only goes in { in: [value, [...]] }");
        return;
      case "call":
        return this.validateCall(expr.fn, expr.args, scope, expectation, trail, at, position);
    }
  }

  private validatePath(
    path: string,
    scope: Scope,
    expectation: Expectation,
    trail: readonly string[],
    at: Location,
  ) {
    const { result } = this.resolve(path, scope, trail);
    if (result.kind === "fail") {
      const suggestions = result.hint === undefined ? [] : this.suggestions(result.hint);
      this.issue(
        at,
        suggestions.length === 0
          ? result.message
          : `${result.message} (valid: ${suggestions.map((name) => `'${name}'`).join(", ")})`,
      );
      return;
    }
    if (
      expectation === "field" &&
      scope.group !== undefined &&
      result.kind === "value" &&
      result.many
    ) {
      this.issue(at, `'${path}': ${GROUP_FIELD}`);
      return;
    }
    if (!fits(result, expectation)) {
      this.issue(at, `'${path}': ${mismatch(result, expectation)}`);
    }
  }

  validateNode(
    node: NodeExpr,
    scope: Scope,
    expectation: Expectation,
    trail: readonly string[],
    at: Location,
    id: string,
    source = false,
  ): void {
    if (expectation !== "field" && expectation !== "rows" && expectation !== "set") {
      this.issue(at, `got a node, expected ${expected[expectation]}`);
      return;
    }
    const nodeTrail = trail.includes(id) ? trail : [...trail, id];
    const rows = this.nodeScope(node, scope, id, nodeTrail);
    const sourceLock =
      source ||
      typeof node.from !== "string" ||
      (rows.kind === "rows" && rows.scope.derived === true);
    if (node.lock !== undefined) {
      if (sourceLock) {
        this.issue([...at, "lock"], SOURCE_LOCK);
      } else if (expectation !== "field") {
        this.issue([...at, "lock"], NODE_LOCK);
      }
    }
    if (node.onMissing !== undefined) {
      if (source) {
        this.issue(
          [...at, "onMissing"],
          "onMissing takes a node selected at the query's root, not a source",
        );
      } else if (expectation !== "field" || scope.table !== null || scope.parent !== null) {
        this.issue([...at, "onMissing"], NODE_ON_MISSING);
      }
    }
    if (source && node.select === null) {
      this.issue(at, "a source needs a select: its fields are the columns read from it");
    }
    const from = node.from;
    if (typeof from !== "string") {
      const eachId = node.groupBy === undefined ? id : `${id}/~rows`;
      this.validateNode(
        from,
        scope,
        "field",
        nodeTrail,
        [...at, "from"],
        `${eachId}/~source`,
        true,
      );
    } else if (
      scope.group !== undefined &&
      from.split("/").every((part) => part === "." || part === "")
    ) {
      this.issue([...at, "from"], `'${from}': ${GROUP_ROWS}`);
    }
    if (rows.kind !== "rows") {
      if (typeof from === "string") {
        this.validatePath(from, scope, "rows", nodeTrail, [...at, "from"]);
      }
      return;
    }
    if (expectation === "set" && !rows.many) {
      this.issue(at, mismatch(rows, expectation));
      return;
    }
    this.checkGroup(node, rows.scope, expectation, nodeTrail, at, sourceLock);
    this.validateFields(node.select, rows.scope, [...at, "select"], source);
    if (node.where !== undefined) {
      // `where` keeps rows, before they are grouped.
      const each = rows.scope.group?.rows ?? rows.scope;
      this.validate(node.where, each, "boolean", nodeTrail, [...at, "where"]);
    }
    node.orderBy?.forEach((item, index) =>
      this.validate(item.expr, rows.scope, "ordered", nodeTrail, [
        ...at,
        "orderBy",
        index,
        item.direction,
      ]),
    );
    for (const key of ["limit", "offset"] as const) {
      const bound = node[key];
      if (bound !== undefined && typeof bound !== "number") {
        this.param(bound.param, countParam, [...at, key, "param"]);
      }
    }
    if (node.offset !== undefined) {
      this.checkOffset(node, rows.scope, [...at, "offset"]);
    }
    if (node.after !== undefined) {
      this.checkAfter(node, node.after, rows.scope, nodeTrail, [...at, "after"]);
    }
  }

  /**
   * `after`: the sort keys of the last row read, one per orderBy item, a literal or a param typed
   * by its item. The order must cover a key: a row that ties with the cursor would be skipped or
   * read twice.
   */
  private checkAfter(
    node: NodeExpr,
    after: readonly Expr[],
    scope: Scope,
    trail: readonly string[],
    at: Location,
  ) {
    if (scope.derived === true && scope.keys.length === 0 && node.groupBy === undefined) {
      this.issue(at, "the source has no key: after needs one to page in a stable order");
      return;
    }
    if (node.offset !== undefined) {
      this.issue(at, AFTER_OFFSET);
      return;
    }
    const keyed = scope.table !== null || scope.derived === true;
    const owner = scope.derived === true ? "the source" : `'${scope.table}'`;
    if (node.groupBy !== undefined && keyed && !this.coversKey(node, scope.keys)) {
      this.issue(
        at,
        `after needs an orderBy that covers the groupBy (${groupKeysText(node)}): a group that ties with the cursor would be skipped or read twice`,
      );
      return;
    }
    if (keyed && !this.coversKey(node, scope.keys)) {
      this.issue(
        at,
        scope.keys.length === 0
          ? `${owner} has no key: after needs one to page in a stable order`
          : `after needs an orderBy that covers a key of ${owner} (${quoteKeys(scope.keys)}): a row that ties with the cursor would be skipped or read twice`,
      );
      return;
    }
    const items = node.orderBy ?? [];
    if (after.length !== items.length) {
      this.issue(
        at,
        `after takes one value per orderBy item (${items.length}), got ${after.length}`,
      );
      return;
    }
    after.forEach((value, index) => {
      const key = this.typeOf(items[index]!.expr, scope, trail);
      if (key.kind !== "value") {
        return;
      }
      const location = [...at, index];
      if (value.kind === "param") {
        this.param(
          value.name,
          {
            ...(key.type.column === undefined ? {} : { column: key.type.column }),
            ...(key.type.read === undefined ? {} : { read: key.type.read }),
            nullable: key.type.nullable,
            scalar: key.type.scalar ?? "unknown",
          },
          [...location, "param"],
        );
        return;
      }
      if (value.kind !== "value") {
        this.issue(location, AFTER_ITEM);
        return;
      }
      if (value.value === null) {
        if (!key.type.nullable) {
          this.issue(location, AFTER_NULL);
        }
        return;
      }
      const given = this.typeOf(value, scope, trail);
      if (
        given.kind === "value" &&
        key.type.scalar !== null &&
        key.type.scalar !== "unknown" &&
        given.type.scalar !== key.type.scalar
      ) {
        this.issue(location, `cannot compare ${key.type.scalar} with ${given.type.scalar}`);
      }
    });
  }

  /**
   * Whether the orderBy sorts on every column of a key, written as columns (`"id"`, `"./id"`); of
   * a grouped node, on every path of its groupBy.
   */
  private coversKey(node: NodeExpr, keys: Scope["keys"]): boolean {
    const columns = new Set(
      (node.orderBy ?? []).flatMap(({ expr }) =>
        expr.kind === "ref" ? [expr.path.replace(/^\.\//, "")] : [],
      ),
    );
    return node.groupBy === undefined
      ? keys.some((key) => key.every((name) => columns.has(name)))
      : groupKeys(node).every((name) => columns.has(name));
  }

  /** The rules of a grouped node, and `having` only with one. */
  private checkGroup(
    node: NodeExpr,
    scope: Scope,
    expectation: Expectation,
    trail: readonly string[],
    at: Location,
    sourceLock: boolean,
  ) {
    if (node.groupBy === undefined) {
      if (node.having !== undefined) {
        this.issue([...at, "having"], "having keeps groups: it needs a groupBy");
      }
      return;
    }
    if (expectation !== "field") {
      this.issue([...at, "groupBy"], `a grouped node is selected as a field: ${GROUP_SELECTED}`);
    }
    if (node.lock !== undefined && !sourceLock) {
      this.issue([...at, "lock"], "a grouped node locks no row: its rows are groups");
    }
    const rows = scope.group?.rows ?? scope;
    node.groupBy.forEach((item, index) => {
      if (item.kind !== "ref") {
        this.issue([...at, "groupBy", index], GROUP_PATHS);
        return;
      }
      this.validate(item, rows, "ordered", trail, [...at, "groupBy", index]);
    });
    if (node.having !== undefined) {
      this.validate(node.having, scope, "boolean", trail, [...at, "having"]);
    }
  }

  // Rows with equal sort keys have no order between them: a page boundary could split them anywhere.
  private checkOffset(node: NodeExpr, scope: Scope, at: Location) {
    if (scope.derived === true && scope.keys.length === 0 && node.groupBy === undefined) {
      this.issue(at, "the source has no key: offset needs one to page in a stable order");
      return;
    }
    if (scope.table === null && scope.derived !== true) {
      return;
    }
    if (node.groupBy !== undefined) {
      if (!this.coversKey(node, scope.keys)) {
        this.issue(
          at,
          `offset needs an orderBy that covers the groupBy (${groupKeysText(node)}): groups with equal sort keys would move between pages`,
        );
      }
      return;
    }
    if (scope.keys.length === 0) {
      this.issue(at, `'${scope.table}' has no key: offset needs one to page in a stable order`);
      return;
    }
    // Only the columns sorted on directly count: `"id"` or `"./id"`, not an expression or an alias.
    if (!this.coversKey(node, scope.keys)) {
      this.issue(
        at,
        `offset needs an orderBy that covers a key of ${scope.derived === true ? "the source" : `'${scope.table}'`} (${quoteKeys(scope.keys)}): rows with equal sort keys would move between pages`,
      );
    }
  }

  validateFields(
    select: Readonly<Record<string, Expr>> | null,
    scope: Scope,
    at: Location,
    source = false,
  ): void {
    for (const [alias, field] of Object.entries(select ?? {})) {
      const id = aliasId(scope, alias);
      if (source) {
        const type = this.typeOf(field, scope, [id]);
        if (field.kind === "node" || type.kind === "rows" || (type.kind === "value" && type.many)) {
          const label = field.kind === "ref" ? field.path : alias;
          this.issue(
            [...at, alias],
            `'${label}' gives a set: a field of a source is a value (take the relation as the source)`,
          );
          continue;
        }
      }
      if (field.kind === "node") {
        this.validateNode(field, scope, "field", [id], [...at, alias], id);
      } else {
        this.validate(field, scope, "field", [id], [...at, alias]);
      }
    }
  }

  private validateCall(
    fn: ScalarFn,
    args: readonly Expr[],
    scope: Scope,
    expectation: Expectation,
    trail: readonly string[],
    at: Location,
    position?: ParamType,
  ) {
    const own = [...at, fn];
    const result = this.typeOfCall(fn, args, scope, trail);
    if (result.kind !== "fail" && !fits(result, expectation)) {
      this.issue(at, mismatch(result, expectation));
      return;
    }
    if (isIn(comparisons, fn) || isIn(nullSafeComparisons, fn)) {
      return this.validateComparison(fn, args, scope, trail, own);
    }
    if (fn === "in") {
      return this.validateIn(args, scope, trail, own);
    }
    if (isIn(textTests, fn)) {
      if (args.length !== 2) {
        return this.issue(own, `${fn} takes exactly two operands`);
      }
      return args.forEach((arg, index) =>
        this.validate(arg, scope, "string", trail, [...own, index]),
      );
    }
    switch (fn) {
      case "and":
      case "or":
        return args.forEach((arg, index) =>
          this.validate(arg, scope, "boolean", trail, [...own, index]),
        );
      case "not":
        if (args.length !== 1) {
          return this.issue(own, "not takes exactly one operand");
        }
        return this.validate(args[0]!, scope, "known", trail, [...own, 0]);
      case "isNull":
        if (args.length !== 1) {
          return this.issue(own, "isNull takes exactly one operand");
        }
        return this.validate(args[0]!, scope, "value", trail, [...own, 0]);
      case "concat":
        return args.forEach((arg, index) => {
          const before = this.issues.length;
          this.validate(arg, scope, "value", trail, [...own, index], {
            nullable: false,
            scalar: "string",
          });
          if (
            this.portable &&
            this.issues.length === before &&
            isReal(this.typeOf(arg, scope, trail))
          ) {
            this.issue([...own, index], REAL_IN_TEXT);
          }
        });
      case "add":
      case "sub":
      case "mul":
      case "div":
        if (args.length < 2) {
          return this.issue(own, `${fn} takes at least two operands`);
        }
        return args.forEach((arg, index) =>
          this.validate(arg, scope, "number", trail, [...own, index]),
        );
      case "required":
        if (args.length !== 1) {
          return this.issue(own, "required takes exactly one operand");
        }
        return this.validate(
          args[0]!,
          scope,
          "value",
          trail,
          [...own, 0],
          position && { ...position, nullable: false },
        );
      case "coalesce": {
        if (args.length < 2) {
          return this.issue(own, "coalesce takes at least two operands");
        }
        const known = args
          .map((arg) => this.typeOf(arg, scope, trail))
          .find(
            (type): type is Value =>
              type.kind === "value" && type.type.scalar !== null && type.type.scalar !== "unknown",
          );
        const operand: ParamType | undefined = known
          ? {
              ...(known.type.column === undefined ? {} : { column: known.type.column }),
              ...(known.type.read === undefined ? {} : { read: known.type.read }),
              nullable: false,
              scalar: known.type.scalar as Scalar,
            }
          : position;
        args.forEach((arg, index) => {
          this.validate(
            arg,
            scope,
            "value",
            trail,
            [...own, index],
            operand && {
              ...operand,
              nullable: index === args.length - 1 && (position?.nullable ?? false),
            },
          );
          const type = this.typeOf(arg, scope, trail);
          if (
            known &&
            type.kind === "value" &&
            type.type.scalar !== null &&
            type.type.scalar !== "unknown" &&
            type.type.scalar !== known.type.scalar
          ) {
            this.issue(
              [...own, index],
              `cannot mix ${known.type.scalar} and ${type.type.scalar} in coalesce`,
            );
          }
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * `in`: a value and a list (`[...]`), a list param, or a set of values (a path across a `many`
   * relation). The value types the param of the other side, as in a comparison.
   */
  private validateIn(args: readonly Expr[], scope: Scope, trail: readonly string[], at: Location) {
    if (args.length !== 2) {
      return this.issue(
        at,
        "in takes exactly two operands: a value and a list, a param or a set of values",
      );
    }
    const [left, right] = args as [Expr, Expr];
    const positionOf = (result: Result): ParamType | undefined =>
      result.kind === "value" &&
      result.param === undefined &&
      result.type.scalar !== null &&
      result.type.scalar !== "unknown"
        ? {
            ...(result.type.column === undefined ? {} : { column: result.type.column }),
            ...(result.type.read === undefined ? {} : { read: result.type.read }),
            nullable: false,
            scalar: result.type.scalar,
          }
        : undefined;
    const compared = (a: Result, b: Result, location: Location): boolean => {
      if (
        a.kind === "value" &&
        b.kind === "value" &&
        a.type.scalar !== null &&
        b.type.scalar !== null &&
        a.type.scalar !== "unknown" &&
        b.type.scalar !== "unknown" &&
        a.type.scalar !== b.type.scalar
      ) {
        this.issue(location, `cannot compare ${a.type.scalar} with ${b.type.scalar}`);
        return false;
      }
      return true;
    };
    const leftType = this.typeOf(left, scope, trail);
    if (right.kind === "param") {
      if (left.kind === "param") {
        this.issue([...at, 0], `cannot infer the type of '${left.name}': both operands are params`);
        return;
      }
      this.validate(left, scope, "value", trail, [...at, 0]);
      const position = positionOf(leftType);
      if (position === undefined) {
        this.issue(
          [...at, 1, "param"],
          `cannot infer the type of '${right.name}': write it where a column or an operand gives it a type`,
        );
        return;
      }
      return this.param(right.name, { ...position, list: true }, [...at, 1, "param"]);
    }
    if (right.kind === "list") {
      const rightType = this.typeOf(right, scope, trail);
      this.validate(
        left,
        scope,
        "value",
        trail,
        [...at, 0],
        positionOf({ ...rightType, many: false } as Result),
      );
      right.items.forEach((item, index) => {
        const location = [...at, 1, index];
        if (item.kind === "value" && item.value === null) {
          this.issue(
            location,
            "comparing with null never matches in SQL, use { isNull: [...] } or { isNotDistinct: [...] }",
          );
          return;
        }
        if (compared(leftType, this.typeOf(item, scope, trail), location)) {
          this.validate(item, scope, "value", trail, location, positionOf(leftType));
        }
      });
      return;
    }
    const rightType = this.typeOf(right, scope, trail);
    this.validate(
      left,
      scope,
      "value",
      trail,
      [...at, 0],
      rightType.kind === "value" ? positionOf({ ...rightType, many: false }) : undefined,
    );
    const before = this.issues.length;
    this.validate(right, scope, "values", trail, [...at, 1]);
    if (this.issues.length === before) {
      compared(leftType, rightType, [...at, 1]);
    }
  }

  private validateComparison(
    fn: ScalarFn,
    args: readonly Expr[],
    scope: Scope,
    trail: readonly string[],
    at: Location,
  ) {
    if (args.length !== 2) {
      return this.issue(at, `${fn} takes exactly two operands`);
    }
    const [a, b] = args as [Expr, Expr];
    const nullSafe = isIn(nullSafeComparisons, fn);
    const ta = this.typeOf(a, scope, trail);
    const tb = this.typeOf(b, scope, trail);
    if (a.kind === "param" && b.kind === "param") {
      this.issue([...at, 0], `cannot infer the type of '${a.name}': both operands are params`);
      return;
    }
    const operand = (expr: Expr, self: Result, other: Result, index: number) => {
      const location = [...at, index];
      if (expr.kind === "value" && expr.value === null) {
        if (!nullSafe) {
          this.issue(
            location,
            "comparing with null never matches in SQL, use { isNull: [...] } or { isNotDistinct: [...] }",
          );
        }
        return;
      }
      if (fn === "neq" && self.kind === "value" && self.type.nullable && self.param === undefined) {
        this.issue(
          location,
          "neq on a nullable operand is unknown for NULL, those rows never match: use { isDistinct: [...] }",
        );
        return;
      }
      const position =
        other.kind === "value" &&
        other.param === undefined &&
        other.type.scalar !== null &&
        other.type.scalar !== "unknown"
          ? {
              ...(other.type.column === undefined ? {} : { column: other.type.column }),
              ...(other.type.read === undefined ? {} : { read: other.type.read }),
              nullable: nullSafe && other.type.nullable,
              scalar: other.type.scalar,
            }
          : undefined;
      this.validate(expr, scope, "value", trail, location, position);
    };
    operand(a, ta, tb, 0);
    if (
      ta.kind === "value" &&
      tb.kind === "value" &&
      !ta.many &&
      !tb.many &&
      ta.type.scalar !== null &&
      tb.type.scalar !== null &&
      ta.type.scalar !== "unknown" &&
      tb.type.scalar !== "unknown" &&
      ta.type.scalar !== tb.type.scalar
    ) {
      this.issue(
        [...at, 1],
        `cannot compare ${typeName({ ...ta.type, nullable: false })} with ${typeName({ ...tb.type, nullable: false })}`,
      );
      return;
    }
    operand(b, tb, ta, 1);
  }

  // -------------------------------------------------------------------------
  // Definitions

  /** The root of a query: no row, its select holds the query's nodes, the tables hang from it. */
  queryScope(query: Query): Scope {
    return {
      ...noRow,
      id: "",
      parent: null,
      root: null,
      select: query,
      table: null,
      write: "read",
    };
  }

  checkQuery(query: Query): void {
    this.validateFields(query, this.queryScope(query), []);
  }

  /** The root of a mutation: no row, the tables are reached with `/`. */
  mutationRoot(): Scope {
    return {
      ...noRow,
      id: "",
      parent: null,
      root: null,
      select: null,
      table: null,
      write: "read",
    };
  }

  /** The row a mutation writes, or reads after writing. */
  rowScope(
    table: string,
    select: Readonly<Record<string, Expr>> | null,
    write: Scope["write"],
  ): Scope {
    const root = this.mutationRoot();
    return {
      ...this.tableRow(table),
      id: "",
      parent: null,
      root,
      select,
      table,
      write,
    };
  }

  /**
   * The rows of the relation `name` of the rows of `parent`, updated or deleted through it: `..`
   * reads the row they belong to, `../..` the one above it (their statement joins them).
   */
  relatedScope(parent: Scope, name: string, table: string, write: Scope["write"]): Scope {
    const { creating: _, ...rest } = parent;
    return {
      ...this.tableRow(table),
      id: `${parent.id}/${name}`,
      parent: rest,
      root: parent.root ?? this.mutationRoot(),
      select: null,
      table,
      write,
    };
  }

  /**
   * A row being created: its own columns cannot be read in its values, its parent's can (`..`),
   * which is the row created just before it.
   */
  creatingScope(table: string, parent: Scope | null, id: string): Scope {
    const readable = (scope: Scope): Scope => {
      const { creating: _, ...rest } = scope;
      return rest;
    };
    return {
      ...this.tableRow(table),
      creating: true,
      id,
      parent: parent === null ? null : readable(parent),
      root: parent?.root ?? this.mutationRoot(),
      select: null,
      table,
      write: "values",
    };
  }

  /**
   * A row created through the relation `name` of the row of `scope`: `..` reads that row, except
   * when the relation's row is created first (the row holds its foreign key), where `..` is refused.
   */
  nestedScope(scope: Scope, name: string, relation: GraphRelation): Scope {
    const parent: Scope =
      relation.foreignKey === "local"
        ? {
            ...noRow,
            id: `${scope.id}/${name}/..`,
            parent: null,
            root: scope.root,
            select: null,
            table: null,
            write: "values",
          }
        : scope;
    return this.creatingScope(relation.table, parent, `${scope.id}/${name}`);
  }

  /** The existing row of an upsert's `set`, with `~new` the row proposed. */
  conflictScope(table: string): Scope {
    const existing = this.rowScope(table, null, "conflict");
    return { ...existing, proposed: { ...existing, id: "/~new" } };
  }

  checkMutation(mutation: Mutation): void {
    const table = this.schema.tables[mutation.table];
    const verb = mutation.kind;
    if (table === undefined) {
      this.issue(
        [verb],
        `unknown table '${mutation.table}' (valid: ${Object.keys(this.schema.tables)
          .map((name) => `'${name}'`)
          .join(", ")})`,
      );
      return;
    }
    switch (mutation.kind) {
      case "create":
        return this.checkCreate(mutation, table);
      case "update":
        return this.checkUpdate(mutation, table);
      case "delete":
        return this.checkDelete(mutation, table);
    }
  }

  /**
   * The scope the `select` of a write reads: the deleted row's columns, the written row's columns
   * when the table has no key to read it back by, or the whole read grammar.
   */
  selectScope(mutation: Mutation): Scope {
    const keyless = (this.schema.tables[mutation.table]?.keys.length ?? 0) === 0;
    return this.rowScope(
      mutation.table,
      mutation.select ?? {},
      mutation.kind === "delete" ? "returning" : keyless ? "written" : "read",
    );
  }

  /**
   * Whether a `select` reads only the columns of the written row: `RETURNING` gives it then, without
   * reading the row back.
   */
  readsWrittenRow(select: Readonly<Record<string, Expr>>, table: string): boolean {
    const checker = new Checker(this.schema);
    checker.validateFields(select, checker.rowScope(table, select, "written"), []);
    return checker.issues.length === 0;
  }

  private checkSelectAfterWrite(mutation: Mutation) {
    if (mutation.select !== undefined) {
      this.validateFields(mutation.select, this.selectScope(mutation), ["select"]);
    }
  }

  /** A value written into a column: its type, its nullability, a param typed by the column. */
  private validateWrite(expr: Expr, scope: Scope, name: string, column: GraphColumn, at: Location) {
    const position: ParamType = {
      column: column.type,
      nullable: column.nullable,
      ...(column.read === undefined ? {} : { read: column.read }),
      scalar: scalarOf(column.type),
    };
    if (expr.kind === "value" && expr.value === null) {
      if (!column.nullable) {
        this.issue(at, `'${name}' is NOT NULL`);
      }
      return;
    }
    const before = this.issues.length;
    this.validate(expr, scope, "value", [], at, position);
    if (this.issues.length > before) {
      return;
    }
    const result = this.typeOf(expr, scope, []);
    if (result.kind !== "value" || result.param !== undefined) {
      return;
    }
    const written = result.type;
    if (
      written.scalar !== null &&
      written.scalar !== "unknown" &&
      written.scalar !== position.scalar
    ) {
      this.issue(at, `cannot write a ${written.scalar} into '${name}' (${position.scalar})`);
      return;
    }
    if (written.real === true && column.type === "integer") {
      this.issue(at, notWhole(name));
      return;
    }
    if (written.nullable && !column.nullable) {
      this.issue(
        at,
        `${expr.kind === "ref" ? `'${expr.path}': ` : ""}got a single ${typeName(written)}, '${name}' is NOT NULL: use { coalesce: [...] } or { required: [...] }`,
      );
    }
  }

  /**
   * The node a create with `from` reads its rows from, and where it is written. A path, or a node
   * with a `select` (a derived row: its fields are the columns), is the `from` of a node without
   * rows of its own; a node without `select` is read as it is (its rows are those of its table).
   */
  fromNode(from: string | NodeExpr): {
    readonly at: Location;
    readonly node: NodeExpr;
  } {
    return typeof from === "string" || from.select !== null
      ? { at: [], node: { from, kind: "node", select: null } }
      : { at: ["from"], node: from };
  }

  /**
   * The row a create with `from` under a relation is written under: it exists when the source is
   * read, so `..` reads it and the source reads the tables from `/`.
   */
  fromParent(scope: Scope): Scope {
    const { creating: _, ...rest } = scope;
    return { ...rest, write: "read" };
  }

  /** The row of the source of a create with `from`, which its `values` read. */
  fromScope(from: string | NodeExpr, parent: Scope = this.mutationRoot()): Scope | undefined {
    const rows = this.nodeScope(this.fromNode(from).node, parent, FROM_ID, []);
    return rows.kind === "rows" ? { ...rows.scope, write: "values" } : undefined;
  }

  /** A create with `from`: one row written for each row of the source (`INSERT ... SELECT`). */
  private checkCreateFrom(mutation: Create, from: string | NodeExpr, table: GraphTable) {
    this.checkFromSource(from, this.mutationRoot(), []);
    const scope = this.fromScope(from);
    const row = mutation.values;
    if (Array.isArray(row)) {
      this.issue(["values"], LIST_FROM);
    } else if (scope !== undefined) {
      const written = row as CreateRow;
      for (const name of Object.keys(written.children)) {
        this.issue(["values", name], NESTED_FROM);
      }
      this.checkRow(written, mutation.table, table, scope, ["values"], new Set(), true, true);
    }
    if (mutation.onConflict !== undefined) {
      this.checkFromConflict(mutation.onConflict, scope, mutation.table, table, ["onConflict"]);
    }
    this.checkSelectAfterWrite(mutation);
  }

  /** The `from` of a create with `from`, at the root (`prefix` empty) or under a relation. */
  private checkFromSource(from: string | NodeExpr, parent: Scope, prefix: Location) {
    const { at, node } = this.fromNode(from);
    const where: Location = [...prefix, ...at];
    if (typeof from !== "string" && from.select === null) {
      // A source without select writes no row missing from it and locks none: those keys are refused here.
      const { lock, onMissing, ...checked } = from;
      this.validateNode(checked, parent, "field", [], where, FROM_ID);
      if (onMissing !== undefined) {
        this.issue([...where, "onMissing"], FROM_ONMISSING);
      }
      if (lock !== undefined) {
        this.issue([...where, "lock"], FROM_LOCK);
      }
    } else {
      this.validateNode(node, parent, "field", [], where, FROM_ID);
    }
  }

  /** The `onConflict` of a create with `from`: `set` is "nothing", and a keyless source has no `on`. */
  private checkFromConflict(
    onConflict: Conflict,
    scope: Scope | undefined,
    tableName: string,
    table: GraphTable,
    at: Location,
  ) {
    if (onConflict.set !== "nothing") {
      this.issue([...at, "set"], CONFLICT_FROM);
    }
    const keyless = scope !== undefined && scope.keys.length === 0;
    if (keyless) {
      this.issue([...at, "on"], CONFLICT_KEYLESS);
    }
    this.checkConflict(
      onConflict.set === "nothing" ? onConflict : { on: onConflict.on, set: "nothing" },
      tableName,
      table,
      at,
      !keyless,
    );
  }

  private checkCreate(mutation: Create, table: GraphTable) {
    if (mutation.from !== undefined) {
      return this.checkCreateFrom(mutation, mutation.from, table);
    }
    const rows = Array.isArray(mutation.values) ? mutation.values : [mutation.values as CreateRow];
    const at: Location = ["values"];
    rows.forEach((row, index) => {
      const scope = this.creatingScope(mutation.table, null, "");
      this.checkRow(
        row,
        mutation.table,
        table,
        scope,
        Array.isArray(mutation.values) ? [...at, index] : at,
        new Set(),
        !Array.isArray(mutation.values),
      );
    });
    if (mutation.onConflict !== undefined) {
      this.checkConflict(mutation.onConflict, mutation.table, table, ["onConflict"]);
    }
    this.checkSelectAfterWrite(mutation);
  }

  private checkConflict(
    conflict: Conflict,
    tableName: string,
    table: GraphTable,
    at: Location,
    /** False when `on` is already refused (a keyless source): no second issue there. */
    checkOn = true,
  ) {
    const matches = table.keys.some(
      (key) => key.length === conflict.on.length && key.every((name) => conflict.on.includes(name)),
    );
    if (checkOn && !matches) {
      this.issue(
        [...at, "on"],
        `'${conflict.on.join(", ")}' is not a key of '${tableName}': on needs one (${quoteKeys(table.keys)})`,
      );
    }
    const scope = this.conflictScope(tableName);
    if (conflict.set !== "nothing") {
      for (const [name, expr] of Object.entries(conflict.set)) {
        this.checkSetColumn(name, expr, tableName, table, scope, [...at, "set", name]);
      }
    }
    if (conflict.where !== undefined) {
      if (conflict.set === "nothing") {
        this.issue([...at, "where"], WHERE_NOTHING);
      } else {
        this.validate(conflict.where, scope, "boolean", [], [...at, "where"]);
      }
    }
  }

  private checkRow(
    row: CreateRow,
    tableName: string,
    table: GraphTable,
    scope: Scope,
    at: Location,
    filled: ReadonlySet<string>,
    /** It is the only row written: `connect` has one row to give the key of. */
    single = false,
    /** Its values read the rows of a source (a create with `from`), not the row written. */
    sourced = false,
  ) {
    const fills = fillsOf(row, table);
    for (const [name, expr] of Object.entries(row.columns)) {
      const column = table.columns[name];
      if (column === undefined || !Object.hasOwn(table.columns, name)) {
        const relation = table.relations[name];
        if (relation !== undefined && relation.cardinality === "one") {
          this.issue([...at, name], oneRelation(name, relation));
        } else if (relation !== undefined) {
          this.issue([...at, name], relationRows(name, relation));
        } else {
          this.issue([...at, name], `unknown column '${name}' of '${tableName}'`);
        }
        continue;
      }
      if (filled.has(name)) {
        this.issue([...at, name], `'${name}' is filled from the parent row`);
        continue;
      }
      if (fills.has(name)) {
        this.issue([...at, name], `'${name}' is filled from the row of '${fills.get(name)!}'`);
        continue;
      }
      if (column.insert === "forbidden") {
        this.issue([...at, name], `'${name}' is generated, it cannot be written`);
        continue;
      }
      const unreached = sourced
        ? undefined
        : unreachedRelation(
            expr,
            table,
            (local) => Object.hasOwn(row.columns, local) || filled.has(local) || fills.has(local),
          );
      if (unreached !== undefined) {
        this.issue([...at, name], unreached);
        continue;
      }
      this.validateWrite(expr, scope, name, column, [...at, name]);
    }
    for (const [name, column] of Object.entries(table.columns)) {
      if (
        column.insert === "required" &&
        !Object.hasOwn(row.columns, name) &&
        !Object.hasOwn(row.children, name) &&
        !filled.has(name) &&
        !fills.has(name)
      ) {
        this.issue([...at, name], `'${name}' is NOT NULL without default`);
      }
    }
    for (const [name, nested] of Object.entries(sourced ? {} : row.children)) {
      this.checkNested(name, nested, tableName, table, scope, at, single);
    }
  }

  /** What is written through the relation `name` of a row being created or updated. */
  private checkNested(
    name: string,
    written: Nested,
    tableName: string,
    table: GraphTable,
    scope: Scope,
    at: Location,
    single: boolean,
  ) {
    const relation = table.relations[name];
    if (relation === undefined || !Object.hasOwn(table.relations, name)) {
      this.issue(
        [...at, name],
        table.columns[name] === undefined
          ? `unknown relation '${name}' of '${tableName}'`
          : `'${name}' is a column: it takes one value, not ${written.create?.single === false ? "a list" : "a row"}`,
      );
      return;
    }
    if (written.bare === true) {
      this.issue([...at, name], relationRows(name, relation));
      return;
    }
    const target = this.schema.tables[relation.table]!;
    this.checkLinks(name, written, relation, target, scope, at, single);
    if (written.delete?.where !== undefined) {
      this.validate(
        written.delete.where,
        this.relatedScope(scope, name, relation.table, "read"),
        "boolean",
        [],
        [...at, name, "delete", "where"],
      );
    }
    if (written.update !== undefined) {
      const update = written.update;
      const updateAt: Location = [...at, name, "update"];
      const setScope = this.relatedScope(scope, name, relation.table, "set");
      // Its rows are matched to the row they belong to by that key, as written.
      if (Object.keys(update.children).length > 0) {
        for (const [, remote] of relation.on) {
          if (Object.hasOwn(update.set, remote)) {
            this.issue([...updateAt, "set", remote], movedKey(remote, name));
          }
        }
      }
      this.checkSet(
        update.set,
        update.children,
        relation.table,
        target,
        this.relatedScope(scope, name, relation.table, "setRead"),
        [...updateAt, "set"],
        setScope,
        false,
        true,
      );
      if (update.where !== undefined) {
        this.validate(
          update.where,
          this.relatedScope(scope, name, relation.table, "read"),
          "boolean",
          [],
          [...updateAt, "where"],
        );
      }
    }
    const nested = written.create;
    if (nested === undefined) {
      return;
    }
    const base: Location = [...at, name, "create"];
    if (nested.from !== undefined) {
      this.checkNestedFrom(name, nested, nested.from, relation, target, scope, base, single);
      return;
    }
    if (relation.cardinality === "one" && !nested.single) {
      this.issue(base, `'${name}' is a 'one' relation: it takes one row, not a list`);
      return;
    }
    if (relation.cardinality === "many" && nested.single) {
      this.issue(base, `'${name}' is a 'many' relation: it takes a list of rows`);
      return;
    }
    const first = relation.foreignKey === "local";
    if (nested.onConflict !== undefined) {
      const conflictAt: Location = [...at, name, "onConflict"];
      this.checkConflict(nested.onConflict, relation.table, target, conflictAt);
      // The row of a relation created first gives its key: when the conflict leaves the existing
      // row as it is, that row is read back by the conflict's key, which its values must give.
      const row = nested.rows[0];
      const on = nested.onConflict.on;
      if (
        first &&
        row !== undefined &&
        (nested.onConflict.set === "nothing" || nested.onConflict.where !== undefined) &&
        target.keys.some((key) => key.length === on.length && key.every((n) => on.includes(n)))
      ) {
        const missing = nested.onConflict.on.filter(
          (column) => !Object.hasOwn(row.columns, column) && !fillsOf(row, target).has(column),
        );
        if (missing.length > 0) {
          this.issue([...conflictAt, "on"], takenBy(name, missing));
        }
      }
    }
    const childFilled = first
      ? new Set<string>()
      : new Set(relation.on.map(([, remote]) => remote));
    nested.rows.forEach((child, index) => {
      const childScope = this.nestedScope(scope, name, relation);
      this.checkRow(
        child,
        relation.table,
        target,
        childScope,
        nested.single ? base : [...base, index],
        childFilled,
      );
    });
  }

  /**
   * A create with `from` under a `many` relation of a row: one row written for each row of the
   * source, the relation filling its foreign key. The row has one parent row, as `connect` does.
   */
  private checkNestedFrom(
    name: string,
    nested: NestedCreate,
    from: string | NodeExpr,
    relation: GraphRelation,
    target: GraphTable,
    scope: Scope,
    base: Location,
    single: boolean,
  ) {
    if (relation.cardinality === "one") {
      this.issue(base, `'${name}' is a 'one' relation: it takes one row, not a list`);
      return;
    }
    if (!single) {
      this.issue(base, FROM_ONE_ROW);
    }
    const parent = this.fromParent(scope);
    this.checkFromSource(from, parent, base);
    const rows = this.fromScope(from, parent);
    const row = nested.rows[0];
    const valuesAt: Location = [...base, "values"];
    if (!nested.single || row === undefined) {
      this.issue(valuesAt, LIST_FROM);
    } else if (rows !== undefined) {
      for (const child of Object.keys(row.children)) {
        this.issue([...valuesAt, child], NESTED_FROM);
      }
      this.checkRow(
        row,
        relation.table,
        target,
        rows,
        valuesAt,
        new Set(relation.on.map(([, remote]) => remote)),
        true,
        true,
      );
    }
    const { onConflict } = nested;
    if (onConflict !== undefined) {
      const conflictAt: Location = [...base.slice(0, -1), "onConflict"];
      this.checkFromConflict(onConflict, rows, relation.table, target, conflictAt);
    }
  }

  private checkSetColumn(
    name: string,
    expr: Expr,
    tableName: string,
    table: GraphTable,
    scope: Scope,
    at: Location,
    /** The columns of a `set` written last (see `LAST`), or none. */
    last?: Readonly<Record<string, Expr>>,
  ) {
    const column = table.columns[name];
    if (column === undefined || !Object.hasOwn(table.columns, name)) {
      this.issue(
        at,
        table.relations[name] === undefined
          ? `unknown column '${name}' of '${tableName}'`
          : `'${name}' is a relation: an update writes columns`,
      );
      return;
    }
    if (!column.update) {
      this.issue(at, `'${name}' is generated, it cannot be written`);
      return;
    }
    const late = last === undefined ? undefined : lastIssue(name, expr, tableName, table, last);
    if (late !== undefined) {
      this.issue(at, late);
      return;
    }
    this.validateWrite(expr, scope, name, column, at);
  }

  /** The scope of an update's own columns: they read through the row's relations. */
  updateScope(mutation: Update): Scope {
    return this.rowScope(mutation.table, null, "setRead");
  }

  private checkUpdate(mutation: Update, table: GraphTable) {
    const scope = this.updateScope(mutation);
    this.checkSet(
      mutation.set,
      mutation.children,
      mutation.table,
      table,
      scope,
      ["set"],
      this.rowScope(mutation.table, null, "set"),
      mutation.where !== undefined && this.fixesKey(mutation.where, scope.keys),
      writesThrough(mutation.children, table),
      true,
    );
    this.checkWhere(mutation);
    this.checkLimit(mutation, table);
    this.checkSelectAfterWrite(mutation);
  }

  /** The `set` of an update, at the root or through a relation: columns, then relations. */
  private checkSet(
    set: Readonly<Record<string, Expr>>,
    children: Readonly<Record<string, Nested>>,
    tableName: string,
    table: GraphTable,
    scope: Scope,
    at: Location,
    /** What the rows written through its relations read with `..`. */
    childScope: Scope = scope,
    /** It writes one row at most: `connect` has one row to give the key of. */
    single = false,
    /** The mutation writes through relations: what its columns read through one is written last. */
    late = false,
    /** The root update: its `one` relations whose foreign key it holds take connect or create. */
    root = false,
  ) {
    const fills = root ? fillsOf({ children, columns: set }, table) : new Map<string, string>();
    for (const [name, expr] of Object.entries(set)) {
      const relation = Object.hasOwn(table.relations, name) ? table.relations[name] : undefined;
      if (fills.has(name) && Object.hasOwn(table.columns, name)) {
        this.issue([...at, name], `'${name}' is filled from the row of '${fills.get(name)!}'`);
        continue;
      }
      if (relation === undefined || Object.hasOwn(table.columns, name)) {
        this.checkSetColumn(
          name,
          expr,
          tableName,
          table,
          scope,
          [...at, name],
          // The foreign keys its relations fill are written by the row's own statement too.
          late ? { ...filledBy(fills), ...set } : undefined,
        );
      } else {
        this.issue([...at, name], updateRelation(name, relation));
      }
    }
    // An update may write through its relations only: its rows are then read, not updated.
    if (Object.keys(set).length === 0 && Object.keys(children).length === 0) {
      this.issue(at, "an update writes at least one column or relation");
      return;
    }
    for (const [name, nested] of Object.entries(children)) {
      const relation = Object.hasOwn(table.relations, name) ? table.relations[name] : undefined;
      if (relation?.foreignKey === "local" && !(root && takesItsRow(nested))) {
        this.issue([...at, name], updateRelation(name, relation));
      } else {
        this.checkNested(name, nested, tableName, table, childScope, at, single);
      }
    }
  }

  /** `connect` and `disconnect` of the relation `name`: foreign keys of a `many` relation's rows. */
  private checkLinks(
    name: string,
    written: Nested,
    relation: GraphRelation,
    target: GraphTable,
    scope: Scope,
    at: Location,
    single: boolean,
  ) {
    for (const verb of ["disconnect", "connect"] as const) {
      const link = written[verb];
      if (link === undefined) {
        continue;
      }
      const linkAt: Location = [...at, name, verb];
      if (verb === "connect" && relation.cardinality === "one" && relation.foreignKey === "local") {
        this.checkConnectOne(name, written, link, relation, target, scope, linkAt);
        continue;
      }
      if (relation.cardinality !== "many") {
        this.issue(linkAt, `'${name}' is a 'one' relation: ${verb} takes a 'many' relation`);
        continue;
      }
      if (link.onMissing !== undefined) {
        this.issue([...linkAt, "onMissing"], ONE_MISSING);
      }
      if (verb === "disconnect") {
        const notNull = relation.on
          .map(([, remote]) => remote)
          .find((column) => target.columns[column]?.nullable !== true);
        if (notNull !== undefined) {
          this.issue(
            linkAt,
            `'${name}' cannot be disconnected: '${notNull}' is NOT NULL, delete its rows instead`,
          );
        }
      } else {
        const keyed = relation.on
          .map(([, remote]) => remote)
          .find((column) => target.keys.some((key) => key.includes(column)));
        if (keyed !== undefined) {
          this.issue(linkAt, keyedConnect(name, keyed, relation.table));
        } else if (!single) {
          this.issue(
            linkAt,
            "connect takes one row to connect to: an update whose where fixes a key, or a create of one row",
          );
        }
      }
      if (link.where === undefined) {
        if (verb === "connect") {
          this.issue(
            linkAt,
            `connect needs a where: the rows of '${relation.table}' to connect (where: true for all)`,
          );
        }
        continue;
      }
      this.validate(
        link.where,
        this.relatedScope(scope, name, relation.table, "read"),
        "boolean",
        [],
        [...linkAt, "where"],
      );
    }
  }

  /**
   * `connect` of a `one` relation whose foreign key the row holds: the row of its table that `where`
   * keeps, by a key; `onMissing` when there is none: fail, or create it.
   */
  private checkConnectOne(
    name: string,
    written: Nested,
    link: NestedLink,
    relation: GraphRelation,
    target: GraphTable,
    scope: Scope,
    at: Location,
  ) {
    if (written.create !== undefined) {
      this.issue(at, connectOrCreate(name));
      return;
    }
    if (link.where === undefined) {
      this.issue(at, `connect needs a where: the row of '${relation.table}' to connect, by a key`);
    } else {
      const before = this.issues.length;
      this.validate(
        link.where,
        this.rowScope(relation.table, null, "read"),
        "boolean",
        [],
        [...at, "where"],
      );
      if (this.issues.length === before && !this.fixesKey(link.where, target.keys)) {
        this.issue([...at, "where"], oneConnect(relation.table, target.keys));
      }
    }
    if (link.onMissing !== undefined && link.onMissing !== "fail") {
      const row = link.onMissing.rows[0];
      if (!link.onMissing.single || row === undefined) {
        this.issue(
          [...at, "onMissing", "create"],
          `'${name}' is a 'one' relation: it takes one row, not a list`,
        );
        return;
      }
      this.checkRow(
        row,
        relation.table,
        target,
        this.nestedScope(scope, name, relation),
        [...at, "onMissing", "create"],
        new Set(),
      );
    }
  }

  private checkDelete(mutation: Delete, table: GraphTable) {
    this.checkWhere(mutation);
    this.checkLimit(mutation, table);
    this.checkSelectAfterWrite(mutation);
  }

  /**
   * `orderBy` and `limit` of an update or a delete: the first rows in an order that covers a key,
   * so the rows written are the same on every database and at every run.
   */
  private checkLimit(mutation: Delete | Update, table: GraphTable) {
    const read = this.rowScope(mutation.table, null, "read");
    mutation.orderBy?.forEach((item, index) =>
      this.validate(item.expr, read, "ordered", [], ["orderBy", index, item.direction]),
    );
    if (mutation.limit === undefined) {
      if (mutation.orderBy !== undefined) {
        this.issue(["orderBy"], "orderBy orders the rows a limit keeps: it needs a limit");
      }
      return;
    }
    if (typeof mutation.limit !== "number") {
      this.param(mutation.limit.param, countParam, ["limit", "param"]);
    }
    if (table.keys.length === 0) {
      this.issue(
        ["limit"],
        `'${mutation.table}' has no key: limit needs one to write rows in a stable order`,
      );
      return;
    }
    const sorted = new Set(
      (mutation.orderBy ?? []).flatMap(({ expr }) =>
        expr.kind === "ref" ? [expr.path.replace(/^\.\//, "")] : [],
      ),
    );
    if (!table.keys.some((key) => key.every((name) => sorted.has(name)))) {
      this.issue(
        ["limit"],
        `limit needs an orderBy that covers a key of '${mutation.table}' (${quoteKeys(table.keys)}): rows with equal sort keys would make the rows written depend on the database`,
      );
    }
  }

  private checkWhere(mutation: Delete | Update) {
    if (mutation.where === undefined) {
      this.issue(
        ["where"],
        `${mutation.kind} without where changes every row of '${mutation.table}': write where: true if that is the intent`,
      );
      return;
    }
    this.validate(
      mutation.where,
      this.rowScope(mutation.table, null, "read"),
      "boolean",
      [],
      ["where"],
    );
  }
}

const AFTER_OFFSET = "after and offset both skip rows: write one of them";
const AFTER_ITEM = "an after item is a literal or a param: the sort key of the last row read";
const AFTER_NULL = "the sort key is never NULL: its after value cannot be null";

/**
 * A relation in the `set` of an update: the rows that take the updated row's key are created
 * through it; the row a `one` relation refers to is not, its foreign key is written instead.
 */
const updateRelation = (name: string, relation: GraphRelation) =>
  relation.foreignKey === "local"
    ? `'${name}' gives its key to the updated row: write its foreign key ${relation.on.map(([local]) => `'${local}'`).join(", ")}`
    : relationRows(name, relation);

/** A foreign key written by an update of related rows that also writes through their relations. */
const movedKey = (column: string, name: string) =>
  `'${column}' ties the rows of '${name}' to their row: an update that writes through their relations cannot write it (connect or disconnect them instead)`;

/** A `one` relation given a value: it takes its foreign key's columns, or the row to create. */
const oneRelation = (name: string, relation: GraphRelation) =>
  relation.foreignKey === "local"
    ? `'${name}' is a 'one' relation: write its foreign key ${relation.on.map(([local]) => `'${local}'`).join(", ")}, or its row as { create: {...} }`
    : `'${name}' is a 'one' relation: write its row as { create: {...} }`;

/** A relation given rows or a value, where it takes `{ create }`. */
const relationRows = (name: string, relation: GraphRelation) =>
  relation.cardinality === "one"
    ? oneRelation(name, relation)
    : `'${name}' is a 'many' relation: write its rows as { create: [...] }`;

/** The paths a grouped node groups by, as written without a leading `./`. */
const groupKeys = (node: NodeExpr): string[] =>
  (node.groupBy ?? []).flatMap((item) =>
    item.kind === "ref" ? [item.path.replace(/^(\.\/)+/, "")] : [],
  );

const groupKeysText = (node: NodeExpr) =>
  groupKeys(node)
    .map((key) => `'${key}'`)
    .join(", ");

const GROUP_SELECTED = "its groups are selected, not counted, tested or walked through";
const SOURCE_LOCK = "lock takes the rows of a table, not of a source";
const GROUP_FIELD =
  "a group holds several values of it: aggregate it ({ max: ... }) or add it to the groupBy";
const GROUP_ROWS =
  "a node does not read a group's rows: count them ({ count: \".\" }), or read them from the root with '..' for the keys";
const GROUP_PATHS = "groupBy lists paths: columns, or columns through 'one' relations";
const GROUP_VALUES =
  "a group reads the columns of its rows and of their 'one' relations: count its rows with { count: \".\" }";

/** `where` decides whether the existing row is updated: with `"nothing"`, it never is. */
const WHERE_NOTHING =
  'onConflict.where decides whether the existing row is updated: it needs a set, not "nothing"';

/** A create with `from` under a relation: its parent row is fixed, like the row `connect` reads. */
const FROM_ONE_ROW =
  "a create with from takes one row to write under: an update whose where fixes a key, or a create of one row";
/** A create with `from` writes the rows of its source: `values` is the row written for each. */
const LIST_FROM = "a create with from writes one row per row of its source: values is one object";

/** A source with duplicates would make a `DO UPDATE` meet the same key twice. */
const CONFLICT_FROM =
  'onConflict of a create with from is set: "nothing": a row of the source may meet the same key twice';

/** Without a total order on the source, which duplicate row is written depends on the database. */
const CONFLICT_KEYLESS =
  "onConflict needs a source with a key: which of its duplicate rows is written would depend on the database";

/** The rows created through the created rows' relations would need the key of each. */
const NESTED_FROM =
  "a create with from writes no nested rows: each would need the key of each created row (write them in another mutation)";

/** A node without select as `from` is a source, not the query's root: a source with no row writes none. */
const FROM_ONMISSING =
  "onMissing takes a node selected at the query's root, not the source of a create";

/** Only a node selected as a field locks rows: a source of a create reads none. */
const FROM_LOCK = "a create with from locks no row: lock the rows in a query first";

/** A number that may not be whole (avg, a real or a decimal) written into an integer column. */
const notWhole = (name: string) =>
  `'${name}' is an integer: a number that may not be whole would be rounded or refused, each database its own way`;

/** The row of a `one` relation whose key the row holds is created before that row. */
const BEFORE =
  "the row of a 'one' relation is created before the row it belongs to, '..' cannot read that row";

const literalHint = ' (a string is a path; a string literal is written { value: "..." })';

/** `onMissing` of a `connect`: the row of a `one` relation to create when none matches. */
const ONE_MISSING =
  "onMissing takes the connect of a 'one' relation whose foreign key the row holds";

/**
 * `connect` of a `many` relation whose foreign key is in a key of its rows (a link table): it would
 * take the rows from the row they belong to, not add new ones.
 */
const keyedConnect = (name: string, column: string, table: string) =>
  `'${name}' cannot be connected: '${column}' is in a key of '${table}', connecting would take its rows from their row: create them instead (onConflict with set "nothing" keeps those already there)`;

const connectOrCreate = (name: string) =>
  `'${name}' connects a row or creates one, not both: create it when none matches with connect: { where, onMissing: { create: {...} } }`;

const oneConnect = (table: string, keys: readonly (readonly string[])[]) =>
  `connect takes one row of '${table}': its where fixes a key (${quoteKeys(keys)})`;

/** The existing row of a relation created first is read back by its onConflict key. */
const takenBy = (name: string, missing: readonly string[]) =>
  `the existing row of '${name}' is read back by ${missing.map((column) => `'${column}'`).join(", ")}: give it in values`;

/** What `values` reads of other rows (see unreachedRelation). */
const VALUES_ONE = "values reads other rows through the 'one' relations of the row only";

// ---------------------------------------------------------------------------
// What a written row reads and fills, decided from the syntax of its values (the types decide it
// the same way, in typing/write.ts).

/**
 * In a mutation that writes through relations, a column of an update read through a relation is
 * written last, by the row's key, after every write through relations (see `lastIssue`).
 */
const LAST = "reads through a relation, so it is written last, after the writes through relations";

/** The columns a `one` relation's row fills: that row is created first, they take its key. */
const fillsOf = (row: CreateRow, table: GraphTable): Map<string, string> => {
  const fills = new Map<string, string>();
  for (const [name, written] of Object.entries(row.children)) {
    const relation = Object.hasOwn(table.relations, name) ? table.relations[name] : undefined;
    if (
      relation?.cardinality === "one" &&
      relation.foreignKey === "local" &&
      (written.create !== undefined || written.connect !== undefined) &&
      written.bare !== true
    ) {
      for (const [local] of relation.on) {
        fills.set(local, name);
      }
    }
  }
  return fills;
};

/**
 * What a `one` relation whose foreign key an update's row holds takes: the row to fill that key
 * from, created or connected; not an update or a delete of that row.
 */
const takesItsRow = (nested: Nested) =>
  nested.bare !== true &&
  nested.update === undefined &&
  nested.delete === undefined &&
  nested.disconnect === undefined;

/**
 * Whether rows are written through relations after the row: the relations whose foreign key the
 * row holds are written before it, and fill that key.
 */
const writesThrough = (children: Readonly<Record<string, Nested>>, table: GraphTable) =>
  Object.keys(children).some((name) => table.relations[name]?.foreignKey !== "local");

/** The columns `fills` fills, as columns a `set` writes with no relation read. */
const filledBy = (fills: ReadonlyMap<string, string>): Record<string, Expr> =>
  Object.fromEntries([...fills.keys()].map((column) => [column, { kind: "value", value: null }]));

/**
 * Why a value of a row being created cannot read through one of the row's relations: the relation
 * is reached through its foreign key, which the row must be given (in its values, from its parent,
 * or from the row of a relation created first). Decided from the syntax: the first segment of each
 * path that starts at the row (the types decide it the same way, see UnreachedRelation).
 */
const unreachedRelation = (
  expr: Expr,
  table: GraphTable,
  given: (column: string) => boolean,
): string | undefined => {
  for (const path of pathsIn(expr)) {
    const head = path.replace(/^(\.\/)+/, "").split("/")[0]!;
    if (head.startsWith("..") || head.startsWith("~") || !Object.hasOwn(table.relations, head)) {
      continue;
    }
    const relation = table.relations[head]!;
    const missing = relation.on.map(([local]) => local).filter((local) => !given(local));
    if (relation.cardinality === "one" && missing.length > 0) {
      return `'${path}' reaches '${head}' through ${missing.map((local) => `'${local}'`).join(", ")}: give it in values`;
    }
  }
  return undefined;
};

/** A path that goes through a relation: a `/` past the `.` and `..` it starts with. */
const relationPath = (path: string) => path.replace(/^(\.\.?\/)+/, "").includes("/");

/**
 * Whether a column's value reads through a relation, from its syntax: a path through one, an
 * aggregate, a node (the types decide it the same way, see ReadsRelation).
 */
export const readsRelation = (expr: Expr): boolean => {
  switch (expr.kind) {
    case "ref":
      return relationPath(expr.path);
    case "aggregate":
    case "node":
      return true;
    case "call":
      return expr.args.some(readsRelation);
    case "list":
      return expr.items.some(readsRelation);
    default:
      return false;
  }
};

/** The paths written anywhere in a value, a node's included (its `from`, its where, ...). */
const pathsIn = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(pathsIn);
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const record = value as Readonly<Record<string, unknown>>;
  if (record["kind"] === "ref" && typeof record["path"] === "string") {
    return [record["path"]];
  }
  if (record["kind"] === "value" || record["kind"] === "param") {
    return [];
  }
  return [
    ...(record["kind"] === "node" && typeof record["from"] === "string" ? [record["from"]] : []),
    ...Object.values(record).flatMap(pathsIn),
  ];
};

/** The columns of the row a value reads, outside its nodes (a node reads its own rows). */
const ownColumns = (expr: Expr): string[] => {
  switch (expr.kind) {
    case "ref": {
      const path = expr.path.replace(/^(\.\/)+/, "");
      return path.includes("/") || path.startsWith("..") ? [] : [path];
    }
    case "aggregate":
      return ownColumns(expr.arg);
    case "call":
      return expr.args.flatMap(ownColumns);
    case "list":
      return expr.items.flatMap(ownColumns);
    default:
      return [];
  }
};

/**
 * Why a column of an update's `set` that reads through a relation cannot be written last: it is
 * written by the row's key, after the writes through relations, in its own statement. It cannot
 * read `..` (that statement does not join the rows above), nor a column the row's first statement
 * writes (it would read it as written, where the other columns read it as it was).
 */
const lastIssue = (
  name: string,
  expr: Expr,
  tableName: string,
  table: GraphTable,
  set: Readonly<Record<string, Expr>>,
): string | undefined => {
  if (!readsRelation(expr)) {
    return undefined;
  }
  if (table.keys.length === 0) {
    return `'${name}' ${LAST}, by the row's key: '${tableName}' has none`;
  }
  if (pathsIn(expr).some((path) => path === ".." || path.startsWith("../"))) {
    return `'${name}' ${LAST}: it cannot read '..' in v1`;
  }
  // The columns of its row's own statement: those written last read each other as they were.
  const first = (column: string) => Object.hasOwn(set, column) && !readsRelation(set[column]!);
  if (ownColumns(expr).some(first)) {
    return `'${name}' ${LAST}: it cannot read a column this set writes, it would read it as written`;
  }
  return undefined;
};
