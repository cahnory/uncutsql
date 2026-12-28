// The precondition failures of toDatabaseSchema that the language service shows for one document
// (ADR 0036 Decision 6). Another document may declare what this one never does. The core frame
// runs the dialect's replay; this adapter decides which diagnostics are external to the document,
// which statements failed, and the result shape (ADR 0065 Decision 2.2).
import { scriptDiagnosticsFrame, tableKey } from "@uncutsql/core";
import type {
  DiffDiagnostic,
  SchemaContext,
  ScriptDiagnosticsAdapter,
  TableIdentity,
} from "@uncutsql/core";

import type { Query } from "./codecs/query/types.ts";
import type { Statement } from "./codecs/schema.ts";
import { toDatabaseSchema } from "./database.ts";
import { relationIdentity } from "./model/identity.ts";
import { foldKey } from "./model/names.ts";
import { queryRelations } from "./model/views.ts";
import { relationKey } from "./script-lifetimes.ts";
import type { WrittenName } from "./script-lifetimes.ts";

/** The result of `scriptDiagnostics`: what the language service shows for one document. */
export interface ScriptDiagnostics {
  /** The statements that did not apply. */
  readonly failed: ReadonlySet<number>;
  /** Whether conversion failed for a reason other than a dependency in another document. */
  readonly hasLocalFailure: boolean;
  /** The diagnostics to show, by statement index, in diagnostic order. */
  readonly shown: ReadonlyMap<number, readonly DiffDiagnostic[]>;
}

/** The object an absence diagnostic misses, resolved for the external (suppression) check. */
type Target =
  | { readonly kind: "database"; readonly name: string }
  | { readonly key: string; readonly kind: "relation" }
  | { readonly column: string; readonly key: string; readonly kind: "column" };

/** The names a document declares, gathered from ALL its statements, wherever they fall. */
interface Declared {
  /** The folded columns of each relation, by the relation's `tableKey`. */
  readonly columns: ReadonlyMap<string, ReadonlySet<string>>;
  /** Database names, compared exactly, as `relationIdentity` and `tableKey` keep them. */
  readonly databases: ReadonlySet<string>;
  /** The written names of those relations, for the analyzer's target-ambiguity refusal. */
  readonly relationNames: WrittenName[];
  /** Tables and views (one namespace in MySQL), by `tableKey` of their exact identity. */
  readonly relations: ReadonlySet<string>;
}

/**
 * The names the document declares. The walk is cumulative — a declaration counts wherever it
 * falls, so a name declared LATER still makes an earlier failure local (ADR 0036 Decision 6) —
 * and it reads every statement, including the column declarations of `ALTER TABLE` that replay
 * applies even though ALTER graph analysis is deferred to the analyzer (MYF-02b). Drops and
 * renames never remove a name: a second DROP of an already-dropped object is a local error, not
 * an external one.
 */
const declaredNames = (statements: readonly Statement[]): Declared => {
  const databases = new Set<string>();
  const relations = new Set<string>();
  const relationNames: WrittenName[] = [];
  const columns = new Map<string, Set<string>>();
  const addColumn = (key: string, column: string): void => {
    const found = columns.get(key) ?? new Set<string>();
    found.add(foldKey(column));
    columns.set(key, found);
  };
  for (const statement of statements) {
    switch (statement._tag) {
      case "CreateDatabase": {
        databases.add(statement.name);
        break;
      }
      case "CreateTable": {
        const key = relationKey(statement.database, statement.name);
        relations.add(key);
        relationNames.push({ database: statement.database, name: statement.name });
        for (const element of statement.elements) {
          if (element._tag === "ColumnDefinition") {
            addColumn(key, element.name);
          }
        }
        break;
      }
      case "CreateView": {
        relations.add(relationKey(statement.database, statement.name));
        relationNames.push({ database: statement.database, name: statement.name });
        break;
      }
      case "DeclareExternalTable": {
        const key = relationKey(statement.database, statement.name);
        relations.add(key);
        relationNames.push({ database: statement.database, name: statement.name });
        for (const element of statement.elements) {
          if (element._tag === "Column") {
            addColumn(key, element.name);
          }
        }
        break;
      }
      case "RenameTable": {
        // The `to` side declares a name; the `from` side references an existing relation.
        for (const pair of statement.renames) {
          relations.add(relationKey(pair.to.database, pair.to.name));
          relationNames.push({ database: pair.to.database, name: pair.to.name });
        }
        break;
      }
      case "AlterTable": {
        // ALTER declares no relation, but its column actions declare names on the target.
        const key = relationKey(statement.table.database, statement.table.name);
        for (const action of statement.actions) {
          switch (action._tag) {
            case "AddColumn":
            case "ChangeColumn": {
              // `column.name` is the new name; a CHANGE COLUMN's `name` is the old one.
              addColumn(key, action.column.name);
              break;
            }
            case "RenameColumn": {
              // `target` declares the new name; `name` references the old one.
              addColumn(key, action.target);
              break;
            }
            default: {
              break;
            }
          }
        }
        break;
      }
      default: {
        break;
      }
    }
  }
  return { columns, databases, relationNames, relations };
};

/**
 * The written names of the relations a document declares, wherever they fall. The analyzer reads
 * them to refuse an ALTER target the document declares — exactly, or only as an ASCII case
 * variant — rather than guessing a relation another document may hold; drops and renames never
 * remove a name, as `declaredNames` reads them.
 */
export const declaredRelationNames = (statements: readonly Statement[]): readonly WrittenName[] =>
  declaredNames(statements).relationNames;

/** The single distinct entry of `items`, or `undefined` when there are zero or several. */
const singleKey = (items: readonly string[]): string | undefined => {
  const distinct = new Set(items);
  return distinct.size === 1 ? [...distinct][0] : undefined;
};

/**
 * `queryRelations` over a parsed query. A malformed query reads nothing, which leaves the target
 * unidentified, so the diagnostic is shown rather than guessed external.
 */
const safeQueryRelations = (query: Query): readonly TableIdentity[] => {
  try {
    return queryRelations(query);
  } catch {
    return [];
  }
};

/**
 * The database names a statement qualifies or references, as written. An `UndeclaredNamespace`
 * diagnostic misses one of them; when several are written the target is ambiguous.
 */
const databaseCandidates = (statement: Statement): readonly string[] => {
  const defined = (values: readonly (string | undefined)[]): string[] =>
    values.filter((value): value is string => value !== undefined);
  switch (statement._tag) {
    case "AlterDatabase":
    case "DropDatabase":
      return [statement.name];
    case "CreateTable":
      return defined([
        statement.database,
        ...statement.elements.flatMap((element) =>
          element._tag === "ForeignKey" ? [element.referencedDatabase] : [],
        ),
      ]);
    case "CreateIndex":
    case "DeclareExternalTable":
      return defined([statement.database]);
    case "CreateView":
      return defined([
        statement.database,
        ...safeQueryRelations(statement.query).map((target) => target.schema),
      ]);
    case "AlterTable":
      return defined([
        statement.table.database,
        ...statement.actions.flatMap((action) =>
          action._tag === "AddForeignKey" ? [action.element.referencedDatabase] : [],
        ),
      ]);
    case "DropTable":
      return defined(statement.tables.map((table) => table.database));
    case "DropView":
      return defined(statement.views.map((view) => view.database));
    case "RenameTable":
      return defined(statement.renames.flatMap((pair) => [pair.from.database, pair.to.database]));
    case "CreateDatabase":
      return [];
  }
};

/**
 * The object an absence diagnostic misses, or `undefined` when the code is not an absence this
 * adapter may suppress, or the target is ambiguous or cannot be identified. Ambiguous and
 * unidentified targets are shown, never guessed external (fail closed).
 */
const resolveTarget = (statement: Statement, diagnostic: DiffDiagnostic): Target | undefined => {
  // Only the absence codes this slice tracks can be external to the document. Case, duplicate,
  // scope, key, type and compatibility failures, model limits such as FormDependentIndexName,
  // and absences this slice does not track (UndeclaredIndex, UndeclaredConstraint) are shown,
  // never suppressed as though they were missing external objects.
  switch (diagnostic.code) {
    case "UndeclaredColumn":
    case "UndeclaredNamespace":
    case "UndeclaredTable":
    case "UndeclaredView":
    case "UnknownTable":
      break;
    default:
      return undefined;
  }
  // Prefer the structured missing object: a foreign key names the object it misses there, while
  // `table` and `column` name the owner the reference is made from (ADR 0037 Decision 3).
  const missing = diagnostic.missing;
  if (missing !== undefined) {
    const key = tableKey(missing.table);
    return missing.column === undefined
      ? { key, kind: "relation" }
      : { column: foldKey(missing.column), key, kind: "column" };
  }
  switch (diagnostic.code) {
    case "UndeclaredNamespace": {
      // `table` names the owner, which need not carry the missing database (a foreign key's or a
      // view body's reference): read the qualifier or reference the statement writes.
      const name = singleKey(databaseCandidates(statement));
      return name === undefined ? undefined : { kind: "database", name };
    }
    case "UnknownTable": {
      // `table` names the target for CREATE INDEX but the owning view for a view body: read the
      // statement's own relation references.
      const identities: readonly TableIdentity[] =
        statement._tag === "CreateIndex"
          ? [relationIdentity(statement.database, statement.table)]
          : statement._tag === "CreateView"
            ? safeQueryRelations(statement.query)
            : [];
      const key = singleKey(identities.map((identity) => tableKey(identity)));
      return key === undefined ? undefined : { key, kind: "relation" };
    }
    case "UndeclaredTable":
    case "UndeclaredView": {
      // `table` is the missing relation itself only for the statements that target one directly
      // (ALTER, DROP, RENAME). Any other statement reporting the code names the object it misses
      // only in the message, so the target is not identified and the diagnostic is shown.
      switch (statement._tag) {
        case "AlterTable":
        case "DropTable":
        case "DropView":
        case "RenameTable":
          return { key: tableKey(diagnostic.table), kind: "relation" };
        default:
          return undefined;
      }
    }
    case "UndeclaredColumn": {
      // `table` is the relation that should hold the column and `column` the name it misses.
      return diagnostic.column === undefined
        ? undefined
        : { column: foldKey(diagnostic.column), key: tableKey(diagnostic.table), kind: "column" };
    }
    default:
      // Unreachable: the gate above admits only the five absence codes handled here.
      return undefined;
  }
};

/**
 * Whether the document declares the target, wherever the declaration falls. A column target is
 * relation-anchored and fail-closed: it counts as declared when its parent relation is declared
 * OR the column is declared, so a locally declared parent with a missing column stays visible,
 * and only a target whose parent relation AND column are both nowhere declared is external (ADR
 * 0036 Decision 6, as the PostgreSQL and SQLite adapters read it).
 */
const isDeclared = (declared: Declared, target: Target): boolean => {
  switch (target.kind) {
    case "database":
      return declared.databases.has(target.name);
    case "relation":
      return declared.relations.has(target.key);
    case "column":
      return (
        declared.relations.has(target.key) ||
        (declared.columns.get(target.key)?.has(target.column) ?? false)
      );
  }
};

/**
 * The MySQL adapter of the core frame. External diagnostics — absence diagnostics whose target
 * the document never declares — are suppressed before anything else; every other diagnostic is a
 * local failure, and every unsuppressed statement-located diagnostic fails and shows its
 * statement. This is the show-all policy of MYF-02b: there is no precondition filter, so model
 * limits such as FormDependentIndexName are shown too. A failure that is not a `SchemaDiffError`
 * is empty, which the frame's default answers.
 */
const adapter: ScriptDiagnosticsAdapter<Statement, ScriptDiagnostics> = {
  record: (accumulator, diagnostic, index) => {
    accumulator.localFailure = true;
    if (index === undefined) {
      return;
    }
    accumulator.failed.add(index);
    accumulator.shown.set(index, [...(accumulator.shown.get(index) ?? []), diagnostic]);
  },
  result: ({ failed, localFailure, shown }) => ({ failed, hasLocalFailure: localFailure, shown }),
  visitor: (statements) => {
    const declared = declaredNames(statements);
    return (statement, diagnostic) => {
      // Without a statement the target cannot be read from the AST: show, fail closed.
      if (statement === undefined) {
        return false;
      }
      const target = resolveTarget(statement, diagnostic);
      if (target === undefined) {
        return false;
      }
      // Suppress only an absence whose target the document nowhere declares: another document
      // may declare it. A target declared anywhere — even later — keeps the diagnostic visible.
      return !isDeclared(declared, target);
    };
  },
};

/** The replay of `statements`, seeded with a context's `externals` when it has them. */
export const seededReplay = (
  statements: readonly Statement[],
  externals: SchemaContext["externals"],
) => toDatabaseSchema(statements, "after", externals && { externals });

/** The script diagnostics of one MySQL document, replayed through `toDatabaseSchema`. */
export const scriptDiagnostics = (
  statements: readonly Statement[],
  externals?: SchemaContext["externals"],
): ScriptDiagnostics =>
  scriptDiagnosticsFrame(statements, (all) => seededReplay(all, externals), adapter);
