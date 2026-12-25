// The bounded FIRST MySQL language-service slice (ADR 0036 Decision 6, MYF-02b): `analyze` only —
// parse and replay diagnostics, Outline symbols, declarations, the foreign-key and view FROM
// references, the proven occurrences (ADR 0018 Decision 2) and the minimal whitelisted ALTER
// actions (AddColumn, AddPrimaryKey, AddIndex, AddForeignKey), built on the core LanguageService
// frames and the script lifetimes and diagnostics adapters. Managed table and
// column declarations layer `kind`, `scope`, conditional-backtick `text`, a self-describing
// family `nameKey` (`preserve` for relations, `foldAscii` for columns)
// and — only when a named database can qualify it — `qualifiedText`, beside `key`, `selection`
// and a surviving managed `subject`; ended lifetimes keep their tagged `nameKey` for future rename
// context but lose `kind` and `subject`, so they are never completion candidates, and views stay
// base-only. Semantic-name validity (the language-service-name rules) is enforced twice: at
// declaration time on each declaration's own parts, and at assembly time for live declarations
// against their FINAL owning relation and database, so a column traveling to an invalid final
// owner keeps only its base key and selection. No completion, name reading, unresolved names or
// occurrence sites beyond the proven lists above. FAIL CLOSED for unsupported graph shapes: any
// ALTER action outside the minimal whitelist closes the whole graph, a DECLARE EXTERNAL TABLE
// binds nothing, and seeded context externals are refused outright. Deliberately not exported
// from the package root.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";
import type {
  DiffDiagnostic,
  LanguageService,
  SchemaAnalysis,
  SchemaContext,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaReference,
  SchemaSymbol,
  SemanticSubject,
  SourceSpan,
} from "@uncutsql/core";
import { followingDiagnostics, SchemaDiffError } from "@uncutsql/core";

import type { AlterTableAction } from "./codecs/alter-table.ts";
import type { ForeignKeyElement } from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import { identifier } from "./codecs/lexical.ts";
import type { Statement } from "./codecs/schema.ts";
import { toDatabaseSchema } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { schema } from "./grammar.ts";
import { foldAsciiNameKey, isValidName, preserveNameKey } from "./language-service-name.ts";
import { relationIdentity } from "./model/identity.ts";
import { foldKey } from "./model/names.ts";
import { queryRelations } from "./model/views.ts";
import { declaredRelationNames, scriptDiagnostics } from "./script-diagnostics.ts";
import { databaseScope, lifetimes, relationKey } from "./script-lifetimes.ts";
import type { Key, Relation, RelationName, WrittenName } from "./script-lifetimes.ts";
import { trivia } from "./tokens.ts";

type MutableSymbol = Omit<SchemaSymbol, "children"> & { children: SchemaSymbol[] };

/** Built once at module load from the default grammar, as the dialect's own document parser. */
const parser = document(schema, trivia);

const parse = (source: string) => Effect.runSync(Effect.result(parser.decodeWithSourceMap(source)));

const parsedOf = (source: string) => {
  const parsed = parse(source);
  return parsed._tag === "Success" ? parsed.success : undefined;
};

/** The span of a node or span-shaped value. */
const span = ({ end, start }: { end: number; start: number }): SourceSpan => ({ end, start });

function* descendants(node: SourceNode, kind: string): Generator<SourceNode> {
  for (const child of node.children) {
    if (child.kind === kind) {
      yield child;
    } else {
      yield* descendants(child, kind);
    }
  }
}

/** The first descendant of `kind` under `node`; the codecs emit exactly one where this is read. */
const descendant = (node: SourceNode, kind: string): SourceNode => [...descendants(node, kind)][0]!;

/** The direct `Identifier` children of a node, in order. */
const identifiers = (node: SourceNode): readonly SourceNode[] =>
  node.children.filter((child) => child.kind === "Identifier");

/** The statement's own node inside the document wrapper that holds the terminating `;`. */
const own = (outer: SourceNode): SourceNode =>
  outer.children.find((child) => child.kind === outer.kind) ?? outer;

/** The final name token of a `QualifiedName` node: the selection of a relation name or reference. */
const finalToken = (node: SourceNode): SourceNode => identifiers(node).at(-1)!;

/**
 * A declaration before its key is known. Managed tables and columns layer `kind`, `scope`,
 * conditional-backtick `text` and a self-describing family `nameKey`; views stay base-only
 * (`selection` alone). Ended lifetimes are stripped of `kind` when the walk is over.
 */
interface Declared {
  /** The statement that ended the lifetime; read once the walk is over. */
  readonly endedAt: () => number | undefined;
  /** Everything but `key`, `scope` and `subject`: `kind`, `nameKey`, `qualifiedText`, `selection`, `text`. */
  readonly fields: Omit<SchemaDeclaration, "key" | "scope" | "subject">;
  readonly key: Key;
  /**
   * The declaration's owning relation, read when the post-walk metadata is assembled — the FINAL
   * owner after any renames. A live column declaration travels with its relation across renames,
   * so its metadata is revalidated against this final owner, not only the owner at declaration
   * time. Absent for view declarations, which stay base-only and carry no metadata to revalidate.
   */
  readonly owner?: () => WrittenName;
  /** The scope the name is unique in: the database key for a table, the table key for a column. */
  readonly scope?: Key;
  /** The identity `toDatabaseSchema` gives the object, under its final name; managed tables only. */
  readonly subject?: () => SemanticSubject;
}

/**
 * The SQL text of a name the lexer accepted: the identifier codec's own encoding — conditional
 * backticks only when required. Total: a failure omits the text rather than throwing, and a
 * declaration without `text` is simply never a completion candidate.
 */
const textOf = (name: string): string | undefined => {
  const encoded = Effect.runSync(Effect.result(identifier.encode(name)));
  return encoded._tag === "Success" ? encoded.success : undefined;
};

/**
 * The fields of a managed table declaration: `kind`, the preserve-family `nameKey`, the
 * conditional-backtick `text` and — only when a named database can qualify it — the
 * `qualifiedText`. The unnamed connection database never invents a qualifier.
 */
const relationFields = (
  database: string | undefined,
  name: string,
  selection: SourceSpan,
): Omit<SchemaDeclaration, "key" | "scope" | "subject"> => {
  const text = textOf(name);
  const qualifier = database === undefined ? undefined : textOf(database);
  return {
    kind: "table",
    nameKey: preserveNameKey(name),
    selection,
    ...(text === undefined || qualifier === undefined
      ? {}
      : { qualifiedText: `${qualifier}.${text}` }),
    ...(text === undefined ? {} : { text }),
  };
};

/**
 * The fields of a managed column declaration: `kind`, the foldAscii-family `nameKey` and the
 * conditional-backtick `text`.
 */
const columnFields = (
  name: string,
  selection: SourceSpan,
): Omit<SchemaDeclaration, "key" | "scope" | "subject"> => {
  const text = textOf(name);
  return {
    kind: "column",
    nameKey: foldAsciiNameKey(name),
    selection,
    ...(text === undefined ? {} : { text }),
  };
};

/**
 * Whether every part of a managed relation declaration is a valid semantic name under the
 * language-service-name rules. A parser-accepted name that fails them keeps its base key and
 * selection but receives no metadata — no nameKey, kind, text, scope, qualifiedText or subject —
 * so neither core's completionCandidates nor the rename target flow can select it, and name() is
 * never handed a key it would refuse.
 */
const validRelationName = (database: string | undefined, name: string): boolean =>
  isValidName(name) && (database === undefined || isValidName(database));

/**
 * Whether every part of a managed column declaration is valid: the column itself, its owning
 * relation and its owning database. An invalid part suppresses this declaration's metadata, not
 * unrelated valid declarations'.
 */
const validColumnName = (database: string | undefined, relation: string, column: string): boolean =>
  validRelationName(database, relation) && isValidName(column);

/**
 * The ALTER TABLE actions this bounded slice analyzes — the parent-settled minimal whitelist.
 * Every other action (Modify/Change/Rename/DropColumn, Set/DropDefault, AddCheck, charset
 * actions, DropPrimaryKey/DropIndex/DropCheck/DropForeignKey/DropConstraint/RenameIndex) keeps
 * the document-wide fail-closed graph boundary, so the whitelist is never expanded silently.
 */
const alterActionWhitelisted = (action: AlterTableAction): boolean =>
  action._tag === "AddColumn" ||
  action._tag === "AddPrimaryKey" ||
  action._tag === "AddIndex" ||
  action._tag === "AddForeignKey";

/**
 * The ASCII-folded key of a written relation name, for target-ambiguity refusal: a target that
 * is only a case variant of a name the document declares is ambiguous, never another document's
 * relation to guess at. Columns fold ASCII only, as MySQL compares them; relations compare
 * exactly, so the folded key is used only to refuse, never to bind.
 */
const foldedRelationKey = (database: string | undefined, name: string): string =>
  JSON.stringify([null, database === undefined ? null : foldKey(database), foldKey(name)]);

/** A reference before its key is known. */
type Use = Omit<SchemaReference, "key"> & { readonly key: Key };

/**
 * The analysis of one document. The graph — declarations, references, subjects — is built on the
 * script lifetimes, so keys are read after the whole document is walked. FAIL CLOSED: an ALTER
 * TABLE statement with any action outside the minimal whitelist closes the whole graph (the AST,
 * replay diagnostics and independent managed Outline symbols are retained), and a name a DECLARE
 * EXTERNAL TABLE declares never binds a reference.
 */
const walk = (
  source: string,
  parsed: ReturnType<typeof parse>,
  combined: CombinedReplay | undefined,
): SchemaAnalysis<readonly Statement[]> => {
  const declared: Declared[] = [];
  const diagnostics: SchemaDiagnostic[] = [];
  const occurrences: Use[] = [];
  const references: Use[] = [];
  const symbols: SchemaSymbol[] = [];

  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return { declarations: [], diagnostics, references: [], symbols: [] };
  }
  const statements = parsed.success.value;
  const sourceMap = parsed.success.sourceMap;
  const { failed: localFailed, shown } = scriptDiagnostics(statements);
  // Mode selection, matching the diagnostics mode: when a combined replay ran, its
  // current-document failure set ALONE gates mutations — a statement the combined replay applies
  // converts even when the local replay refuses it, and one it refuses converts nothing even when
  // the local replay applies it. The local failures gate only in no-context or parse-fallback
  // mode, where the local shown diagnostics are the ones kept.
  const failed: ReadonlySet<number> = combined?.failed ?? localFailed;
  for (const [index, found] of shown) {
    const node = sourceMap[index]!;
    diagnostics.push(...found.map(({ message }) => ({ ...span(node), message })));
  }

  // FAIL CLOSED for unsupported graph shapes. Only an ALTER TABLE statement whose EVERY action
  // is in the minimal whitelist (AddColumn, AddPrimaryKey, AddIndex, AddForeignKey) is analyzed;
  // any other ALTER action — in any statement of the document — keeps the existing document-wide
  // fail-closed graph boundary: an accepted boundary of this bounded slice, not a per-relation
  // analysis.
  const graphClosed = statements.some(
    (statement) =>
      statement._tag === "AlterTable" && !statement.actions.every(alterActionWhitelisted),
  );
  /** The exact written relation keys a DECLARE EXTERNAL TABLE declares. */
  const externalKeys = new Set(
    statements.flatMap((statement) =>
      statement._tag === "DeclareExternalTable"
        ? [relationKey(statement.database, statement.name)]
        : [],
    ),
  );
  // The relation names this document declares anywhere, exactly and ASCII-folded, for ALTER
  // target-ambiguity refusal: a target the document declares — even only as a case variant, even
  // dropped or renamed away — is a local name, never another document's relation to guess at.
  const declaredRelations = declaredRelationNames(statements);
  const declaredExact = new Set(
    declaredRelations.map((written) => relationKey(written.database, written.name)),
  );
  const declaredFolded = new Set(
    declaredRelations.map((written) => foldedRelationKey(written.database, written.name)),
  );
  const names = lifetimes(source);
  /**
   * The relations this document declares as views, by relation identity (which survives renames):
   * a view destination of a RENAME TABLE pair never reads as a table subject. Replay currently
   * refuses every view rename (WrongObjectKind), so the failed-statement gate already prevents
   * them; the tracking keeps the analyzer from guessing if that ever changes.
   */
  const views = new Set<Relation>();
  /**
   * The external placeholders this document's whitelisted ALTERs created for relations other
   * documents declare. `names.dropDatabase` skips external lifetimes by design — another
   * document's relations stay live — but a placeholder is THIS document's own change to such a
   * relation, so an applied DROP DATABASE ends it too (the DropDatabase case reads this set),
   * leaving no live kind, subject or completion candidate behind.
   */
  const placeholders = new Set<RelationName>();

  const result = (): SchemaAnalysis<readonly Statement[]> => ({
    declarations: declared.map((item): SchemaDeclaration => {
      const ended = item.endedAt() !== undefined;
      // A live declaration travels with its relation across renames, so it is revalidated against
      // its FINAL owning relation and database before any metadata is assembled — not only against
      // the owner at declaration time. When either final part is not a valid semantic name, only
      // the base key and selection remain, so completion and rename selection refuse it. Ended
      // historical declarations are never revalidated: their inert ended-lifetime metadata may
      // remain.
      if (!ended && item.owner !== undefined) {
        const owner = item.owner();
        if (!validRelationName(owner.database, owner.name)) {
          return { key: item.key(), selection: item.fields.selection };
        }
      }
      const found: SchemaDeclaration = {
        ...item.fields,
        key: item.key(),
        ...(item.scope === undefined ? {} : { scope: item.scope() }),
      };
      // An ended lifetime — dropped or renamed away — keeps its tagged nameKey for future rename
      // context but loses kind and subject: it is never a completion candidate or a mapper
      // subject. Refused statements declare nothing at all (the failed-statement gate at each
      // mutation site), so no declaration of theirs exists here.
      if (ended) {
        const { kind: _, ...rest } = found;
        return rest;
      }
      // A subject marks a managed table or column whose lifetime reaches the end of the document
      // under its final identity.
      const subject = item.subject?.();
      return subject === undefined ? found : { ...found, subject };
    }),
    diagnostics,
    // Occurrences are additive and omitted when a document has no site, keeping the shape documents
    // had before the field existed (ADR 0018 Decision 2; PostgreSQL and SQLite omit it the same way).
    ...(occurrences.length === 0
      ? {}
      : { occurrences: occurrences.map((use) => ({ ...use, key: use.key() })) }),
    references: references.map((use) => ({ ...use, key: use.key() })),
    symbols,
  });

  /**
   * The lifetime the relation written `database.name` resolves to at `statement`, and its key.
   * Resolution comes first and preserves managed origin and precedence: a managed relation or view
   * lifetime found at the statement wins and keeps its finalized managed key, even when a DECLARE
   * EXTERNAL TABLE shares the written key (before or after a drop, in either declaration order).
   * Only when NO managed lifetime is found does an exact external declaration suppress the
   * reference — forward exact externals still bind nothing, and case variants never match an
   * external key, so they never navigate to an external declaration.
   */
  const resolve = (database: string | undefined, name: string, statement: number) => {
    const written = relationKey(database, name);
    const found = names.relations.at(written, statement);
    return {
      external: found === undefined && externalKeys.has(written),
      found,
      key: names.relationKeyOf(found, database, name),
    };
  };

  /**
   * The relation an ALTER TABLE target changes, or `undefined` when the target is refused.
   * A managed lifetime of this document wins and keeps its managed key; a resolved lifetime keeps
   * its ORIGIN — an external placeholder an earlier whitelisted ALTER created stays external, so
   * no later declaration on it gains a managed subject. Otherwise the target is refused when the
   * document declares the name — exactly (`externalKeys`, `declaredExact`: a DECLARE EXTERNAL
   * TABLE, or a name dropped, renamed away or declared later) or only as an ASCII case variant
   * (`declaredFolded`) — because it is a local name, never another document's relation to guess
   * at; seeded externals are refused before the walk. When a combined replay ran and applied the
   * statement, exactly one context document must declare the target, proven unique: any document's
   * collision or case diagnostic naming it (`combined.ambiguousRelations`,
   * `combined.ambiguousDatabases`) refuses the placeholder, because a collision in a preceding
   * document gates no current statement yet disproves uniqueness. The established external
   * placeholder then keeps plain written keys and never a managed subject. In no-context mode an
   * unmanaged target is nowhere declared (the absence the local diagnostics suppress); it reads
   * plain-key uses only — no placeholder, no declaration, no mutation, so no phantom managed
   * subject is ever created.
   */
  const alterTarget = (database: string | undefined, name: string, statement: number) => {
    const written = relationKey(database, name);
    const found = names.relations.at(written, statement);
    if (found !== undefined) {
      // Origin is preserved when resolving an existing lifetime: a placeholder an earlier
      // whitelisted ALTER created is external, so later declarations on it never gain a managed
      // subject.
      return { found, key: names.relationKeyOf(found, database, name), managed: !found.external };
    }
    if (
      externalKeys.has(written) ||
      declaredExact.has(written) ||
      declaredFolded.has(foldedRelationKey(database, name))
    ) {
      return undefined;
    }
    if (combined === undefined) {
      return {
        found: undefined,
        key: names.relationKeyOf(undefined, database, name),
        managed: false,
      };
    }
    // The combined replay applied the statement, so some context document declares the target —
    // but only when uniqueness is proven: no document's collision or case diagnostic names it
    // (extracted statement-aware, never from diagnostic.table), and no ambiguity diagnostic was
    // left unmapped — an unmapped ambiguity refuses placeholder creation document-wide rather
    // than guessing. A collision in a PRECEDING document gates no current statement, yet it
    // disproves the target's uniqueness.
    if (
      combined.unmappedAmbiguity ||
      combined.ambiguousRelations.has(written) ||
      combined.ambiguousRelations.has(foldedRelationKey(database, name)) ||
      (database !== undefined && combined.ambiguousDatabases.has(foldKey(database)))
    ) {
      return undefined;
    }
    const placeholder = names.external(database, name);
    placeholders.add(placeholder);
    return {
      found: placeholder,
      key: names.relationKeyOf(placeholder, database, name),
      managed: false,
    };
  };

  /**
   * A reference to the relation a `QualifiedName` node writes: the span covers the whole qualified
   * name, the selection only the final token. Dropped only when resolution finds no managed
   * lifetime and the written exact key is external-declared (fail closed).
   */
  const relationUse = (
    node: SourceNode,
    database: string | undefined,
    name: string,
    statement: number,
  ): void => {
    const { external, key } = resolve(database, name, statement);
    if (external) {
      return;
    }
    references.push({ ...span(node), key, selection: span(finalToken(node)) });
  };

  /**
   * The `REFERENCES [db.]parent (column, …)` of a FOREIGN KEY element. An unqualified parent
   * inherits the child table's database, as MySQL resolves it. Column references are single tokens
   * and fold ASCII only, through the parent's declared column lifetimes, and stay grouped with
   * their parent: when the parent reference is dropped as external, its column uses go with it.
   */
  const foreignKey = (
    element: ForeignKeyElement,
    node: SourceNode,
    childDatabase: string | undefined,
    statement: number,
  ): void => {
    const database = element.referencedDatabase ?? childDatabase;
    const { external, found, key } = resolve(database, element.referencedTable, statement);
    if (external) {
      return;
    }
    const target = descendant(node, "QualifiedName");
    references.push({ ...span(target), key, selection: span(finalToken(target)) });
    for (const [order, column] of identifiers(descendant(node, "ReferencedColumns")).entries()) {
      references.push({
        ...span(column),
        key: names.columnKey(
          found,
          database,
          element.referencedTable,
          element.referencedColumns[order]!,
          statement,
        ),
      });
    }
  };

  /**
   * The FROM references of a CREATE VIEW, across joins and compound bodies, matched in source
   * order to the query's relation identities. An unqualified name stays in the connection
   * database, whatever the view's own database.
   */
  const viewFrom = (node: SourceNode, statement: CreateView, index: number): void => {
    const identities = queryRelations(statement.query);
    const items = [...descendants(node, "TableReference")];
    if (identities.length !== items.length) {
      return; // Fail closed: never guess a binding.
    }
    for (const [order, item] of items.entries()) {
      const identity = identities[order]!;
      relationUse(
        item.children.find((child) => child.kind === "QualifiedName")!,
        identity.schema,
        identity.name,
        index,
      );
    }
  };

  /**
   * The semantic name of an identifier node, re-read with the identifier codec so quoted names are
   * unquoted; falls back to the written token. PostgreSQL and SQLite read occurrence names the
   * same way, so doubled backticks and reserved words read exactly as declarations read them.
   */
  const nameOf = (node: SourceNode): string => {
    const read = Effect.runSync(Effect.result(identifier.decode({ offset: node.start, source })));
    return read._tag === "Success" && read.success.next.offset === node.end
      ? read.success.value
      : source.slice(node.start, node.end);
  };

  /**
   * An occurrence: one exact identifier token — never a qualifier, prefix length, order, functional
   * expression or alias — keyed exactly as the declarations build theirs (ADR 0018 Decision 2).
   * Occurrences are rename edit sites only; hover and Find references read `references` alone.
   */
  const occur = (node: SourceNode, key: Key): void => {
    occurrences.push({ end: node.end, key, start: node.start });
  };

  /**
   * An occurrence of the column `node` names in the relation `database.name` at `statement`.
   * The entire `names.columnKey` lookup defers to assembly, inside the stored key thunk: elements
   * are walked in source order, so a key list can name a column whose declaration falls LATER in
   * the same CREATE TABLE, and a later RENAME or DROP finalizes the relation name and ended
   * suffix the declaration keys carry. Read at assembly, the lookup finds the declared lifetime
   * and builds the very key the declaration builds, so core rename grouping sees the token; a
   * column the relation never declares keeps the plain written key, as references do. References
   * keep their statement-time lookup, byte-identical.
   */
  const columnOccurrence = (
    node: SourceNode,
    found: RelationName | undefined,
    database: string | undefined,
    name: string,
    statement: number,
  ): void => {
    const column = nameOf(node);
    occur(node, () => {
      const key = names.columnKey(found, database, name, column, statement);
      return key();
    });
  };

  for (const [index, outer] of sourceMap.entries()) {
    const statement = statements[index]!;
    const node = own(outer);
    switch (statement._tag) {
      case "CreateDatabase": {
        // Namespace Outline only.
        symbols.push({
          children: [],
          kind: "namespace",
          name: statement.name,
          range: span(outer),
          selection: span(identifiers(node)[0]!),
        });
        break;
      }
      case "CreateIndex": {
        // Index Outline only; the target and bare terms are occurrences, never references
        // (ADR 0018 Decision 2). They convert only from statements the SELECTED failure mode
        // leaves unfailed — `failed` above: the combined replay's current-document failures when
        // a context replay ran, otherwise the local script-diagnostics failures, which suppress
        // an absence whose target the document nowhere declares — and never under the accepted
        // ALTER closure or an external binding.
        symbols.push({
          children: [],
          kind: "index",
          name: statement.name,
          range: span(outer),
          selection: span(identifiers(node)[0]!),
        });
        if (!graphClosed && !failed.has(index)) {
          const target = node.children.find((child) => child.kind === "QualifiedName");
          if (target !== undefined) {
            const { external, found, key } = resolve(statement.database, statement.table, index);
            if (!external) {
              // The target is one exact name token; the qualifier is never part of the span.
              occur(finalToken(target), key);
              // Bare terms only: a functional term names no column (it would be an unresolved
              // name, which this slice does not report).
              for (const term of descendants(node, "IndexTerm")) {
                for (const part of descendants(term, "IndexColumn")) {
                  columnOccurrence(
                    identifiers(part)[0]!,
                    found,
                    statement.database,
                    statement.table,
                    index,
                  );
                }
              }
            }
          }
        }
        break;
      }
      case "CreateView": {
        const target = node.children.find((child) => child.kind === "QualifiedName")!;
        const symbol: MutableSymbol = {
          children: [],
          kind: "view",
          name: statement.name,
          range: span(outer),
          selection: span(finalToken(target)),
        };
        symbols.push(symbol);
        // The explicit column list: the direct identifiers, matched to the AST columns in order.
        const columns = identifiers(node);
        if (columns.length === (statement.columns?.length ?? 0)) {
          for (const [order, column] of columns.entries()) {
            symbol.children.push({
              children: [],
              kind: "column",
              name: statement.columns![order]!,
              range: span(column),
              selection: span(column),
            });
          }
        }
        // A refused statement converts nothing: no lifetime, declaration, reference or occurrence
        // is registered, but the independent Outline symbol above is retained.
        if (graphClosed || failed.has(index)) {
          break;
        }
        // Views enter the relation lifetimes, so view FROM references resolve through them and
        // DROP VIEW, DROP DATABASE and applicable RENAME pairs move them. The declaration is
        // base-only: subjects remain absent for views in this bounded slice.
        const found = names.create(statement.database, statement.name, index);
        views.add(found.relation);
        declared.push({
          endedAt: () => found.endedAt,
          // Base-only: a view keeps its Outline and declaration information and is never a table
          // completion candidate or a mapper subject.
          fields: { selection: span(finalToken(target)) },
          key: names.relationKeyOf(found, statement.database, statement.name),
        });
        viewFrom(node, statement, index);
        break;
      }
      case "CreateTable": {
        const target = node.children.find((child) => child.kind === "QualifiedName")!;
        const symbol: MutableSymbol = {
          children: [],
          kind: "table",
          name: statement.name,
          range: span(outer),
          selection: span(finalToken(target)),
        };
        symbols.push(symbol);
        // A refused statement converts nothing: no lifetime, declaration, reference or occurrence
        // is registered, so a duplicate or otherwise refused CREATE cannot add columns to an
        // earlier relation. The independent Outline symbol and its column children are retained.
        const found =
          graphClosed || failed.has(index)
            ? undefined
            : names.create(statement.database, statement.name, index);
        if (found !== undefined) {
          const selection = span(finalToken(target));
          const base = {
            endedAt: () => found.endedAt,
            key: names.relationKeyOf(found, statement.database, statement.name),
            owner: () => ({
              database: found.relation.database,
              name: found.relation.name,
            }),
          };
          // A parser-accepted name that is not a valid semantic name keeps its base key and
          // selection but receives no metadata, so no completion candidate or rename target can
          // select it and name() is never handed a key it would refuse.
          declared.push(
            validRelationName(statement.database, statement.name)
              ? {
                  ...base,
                  fields: relationFields(statement.database, statement.name, selection),
                  scope: () => databaseScope(statement.database),
                  subject: () => ({
                    table: relationIdentity(found.relation.database, found.relation.name),
                  }),
                }
              : { ...base, fields: { selection } },
          );
        }
        // Elements match their `TableElement` nodes in order; constraints and indexes declare and
        // outline nothing in this slice.
        const elements = [...descendants(node, "TableElement")];
        for (const [order, element] of statement.elements.entries()) {
          const elementNode = elements[order]!;
          if (element._tag === "ColumnDefinition") {
            const definition = descendant(elementNode, "ColumnDefinition");
            const nameNode = identifiers(definition)[0]!;
            symbol.children.push({
              children: [],
              kind: "column",
              name: element.name,
              range: span(definition),
              selection: span(nameNode),
            });
            if (found !== undefined) {
              const lifetime = names.declare(
                found.relation.columns,
                element.name,
                element.name,
                index,
              );
              const selection = span(nameNode);
              const base = {
                endedAt: () => lifetime.endedAt ?? found.relation.droppedAt,
                key: names.columnKeyOf(found.relation, lifetime),
                owner: () => ({
                  database: found.relation.database,
                  name: found.relation.name,
                }),
              };
              // The column's owning relation and database are validated with the column itself:
              // an invalid part suppresses this declaration's metadata, not unrelated ones'.
              declared.push(
                validColumnName(statement.database, statement.name, element.name)
                  ? {
                      ...base,
                      fields: columnFields(element.name, selection),
                      scope: names.columnScopeOf(found.relation, lifetime),
                      subject: () => ({
                        column: {
                          key: foldKey(lifetime.name),
                          table: relationIdentity(found.relation.database, found.relation.name),
                        },
                      }),
                    }
                  : { ...base, fields: { selection } },
              );
            }
          } else if (element._tag === "ForeignKey" && found !== undefined) {
            foreignKey(element, elementNode, statement.database, index);
            // The local columns are occurrences in the declaring table (ConstraintColumns role);
            // the referenced columns stay references, grouped with their parent.
            const local = [...descendants(elementNode, "ConstraintColumns")][0];
            if (local !== undefined) {
              for (const column of identifiers(local)) {
                columnOccurrence(column, found, statement.database, statement.name, index);
              }
            }
          } else if (
            (element._tag === "PrimaryKey" ||
              element._tag === "Unique" ||
              element._tag === "Index") &&
            found !== undefined
          ) {
            // Bare key-part columns are occurrences in the declaring table (IndexColumn role);
            // prefix lengths, orders and functional parts are never part of the span.
            for (const part of descendants(elementNode, "IndexColumn")) {
              columnOccurrence(
                identifiers(part)[0]!,
                found,
                statement.database,
                statement.name,
                index,
              );
            }
          }
        }
        break;
      }
      case "RenameTable": {
        if (graphClosed || failed.has(index)) {
          break;
        }
        // An external placeholder — a relation another document declares that a whitelisted ALTER
        // changed here — is never a rename source: renaming it would manufacture a managed
        // destination subject for a relation this document does not own. Fail closed, atomically.
        // No placeholder exists without a whitelisted ALTER, so earlier behavior is unchanged.
        const externalSource = statement.renames.some((pair) => {
          const source = names.relations.live(relationKey(pair.from.database, pair.from.name));
          return source !== undefined && source.external;
        });
        if (externalSource) {
          break;
        }
        // Pairs apply left to right and atomically; a refused or invalid rename changes nothing.
        const applied = names.renameTable(statement.renames, index);
        if (applied === undefined) {
          break;
        }
        // Each destination declares the name its pair created, with the relation's surviving
        // column lifetimes and final identity; the ended source lifetimes keep their earlier
        // declarations, without subjects. A view relation's destination reads as a base-only view
        // declaration, never with a table subject.
        const targets = node.children.filter((child) => child.kind === "QualifiedName");
        for (const [order, pair] of applied.entries()) {
          const { from, to } = statement.renames[order]!;
          const selection = span(finalToken(targets[order * 2 + 1]!));
          const base = {
            endedAt: () => pair.created.endedAt,
            key: names.relationKeyOf(pair.created, to.database, to.name),
            owner: () => ({
              database: pair.created.relation.database,
              name: pair.created.relation.name,
            }),
          };
          // A view relation's destination stays base-only, never with table metadata or a table
          // subject; a table destination declares the name its pair created in full — unless a
          // part is not a valid semantic name, which keeps the base identity only.
          const metadata =
            !views.has(pair.created.relation) && validRelationName(to.database, to.name);
          declared.push(
            metadata
              ? {
                  ...base,
                  fields: relationFields(to.database, to.name, selection),
                  scope: () => databaseScope(to.database),
                  subject: () => ({
                    table: relationIdentity(
                      pair.created.relation.database,
                      pair.created.relation.name,
                    ),
                  }),
                }
              : { ...base, fields: { selection } },
          );
          // The source is an occurrence of the lifetime the pair ends — one exact name token,
          // never the qualifier — grouped with the source's own declarations by key (ADR 0036).
          // The destination is the declaration above; pairs apply atomically, so a refused rename
          // emits no source occurrences at all.
          occur(
            finalToken(targets[order * 2]!),
            names.relationKeyOf(pair.source, from.database, from.name),
          );
        }
        break;
      }
      case "DropTable": {
        if (graphClosed || failed.has(index)) {
          break;
        }
        // DROP ends the subjects of the names it drops and declares nothing; each target is an
        // occurrence of the lifetime it ends (ADR 0036) — one exact name token, never the
        // qualifier. Node-to-AST pairing is by order; a mismatch reads no occurrences (fail closed).
        const targets = node.children.filter((child) => child.kind === "QualifiedName");
        const matched = targets.length === statement.tables.length;
        for (const [order, table] of statement.tables.entries()) {
          const written = relationKey(table.database, table.name);
          const found = names.relations.live(written);
          // Fail closed on external binding, as for references; an undeclared target keeps the
          // plain written key so context documents still group by equal opaque keys.
          if (matched && (found !== undefined || !externalKeys.has(written))) {
            occur(
              finalToken(targets[order]!),
              names.relationKeyOf(found, table.database, table.name),
            );
          }
          if (found !== undefined) {
            names.drop(found, index);
          }
        }
        break;
      }
      case "DropView": {
        if (graphClosed || failed.has(index)) {
          break;
        }
        // DROP VIEW ends the view relation's lifetime, as DROP TABLE ends a table's; each target
        // is an occurrence of that lifetime, read exactly as DROP TABLE reads its targets.
        const targets = node.children.filter((child) => child.kind === "QualifiedName");
        const matched = targets.length === statement.views.length;
        for (const [order, view] of statement.views.entries()) {
          const written = relationKey(view.database, view.name);
          const found = names.relations.live(written);
          if (matched && (found !== undefined || !externalKeys.has(written))) {
            occur(
              finalToken(targets[order]!),
              names.relationKeyOf(found, view.database, view.name),
            );
          }
          if (found !== undefined) {
            names.drop(found, index);
          }
        }
        break;
      }
      case "DropDatabase": {
        if (graphClosed || failed.has(index)) {
          break;
        }
        // Ends the relations of the database, tables and views alike.
        names.dropDatabase(statement.name, index);
        // `names.dropDatabase` skips external lifetimes by design, but a placeholder is this
        // document's own change to another document's relation: an applied DROP DATABASE ends it
        // too, with ended key and scope suffixes and no live kind, subject or completion candidate.
        for (const placeholder of placeholders) {
          if (
            placeholder.endedAt === undefined &&
            placeholder.relation.database === statement.name
          ) {
            names.drop(placeholder, index);
          }
        }
        break;
      }
      case "AlterTable": {
        // Only a statement whose every action is in the minimal whitelist reaches here with an
        // open graph: graphClosed already closed the document for any other action, and the
        // failed gate refuses a statement the selected replay mode did not apply — atomically,
        // all actions or none. ALTER outlines nothing in this slice.
        if (graphClosed || failed.has(index)) {
          break;
        }
        const target = node.children.find((child) => child.kind === "QualifiedName");
        const actionNodes = node.children.filter((child) => child.kind === "AlterTableAction");
        // Node-to-AST pairing is by order; a mismatch reads nothing (fail closed).
        if (target === undefined || actionNodes.length !== statement.actions.length) {
          break;
        }
        const resolution = alterTarget(statement.table.database, statement.table.name, index);
        if (resolution === undefined) {
          // Refused target: external-declared, case-ambiguous, or locally declared but not live.
          break;
        }
        const { found, key, managed } = resolution;
        const database = statement.table.database;
        const name = statement.table.name;
        // The target is one exact name token, never the qualifier — an occurrence of the relation
        // the statement changes, keyed exactly as the declarations build theirs.
        occur(finalToken(target), key);
        for (const [order, action] of statement.actions.entries()) {
          const actionNode = actionNodes[order]!;
          switch (action._tag) {
            case "AddColumn": {
              const definition = actionNode.children.find(
                (child) => child.kind === "ColumnDefinition",
              );
              if (definition === undefined) {
                break;
              }
              const nameNode = identifiers(definition)[0]!;
              // The added column declares into the target relation: managed, with its subject;
              // the external placeholder of a context-declared relation, with plain keys and no
              // managed subject; nowhere declared, no declaration at all. A column already live is
              // not declared twice — the replay refuses the duplicate, and this guard never guesses.
              if (found !== undefined && !found.relation.columns.live(action.column.name)) {
                const lifetime = names.declare(
                  found.relation.columns,
                  action.column.name,
                  action.column.name,
                  index,
                );
                const selection = span(nameNode);
                const base = {
                  endedAt: () => lifetime.endedAt ?? found.relation.droppedAt,
                  key: names.columnKeyOf(found.relation, lifetime),
                  owner: () => ({
                    database: found.relation.database,
                    name: found.relation.name,
                  }),
                };
                // The same validity rules as a CREATE TABLE column: an invalid part suppresses
                // this declaration's metadata, not unrelated declarations'.
                declared.push(
                  validColumnName(database, name, action.column.name)
                    ? {
                        ...base,
                        fields: columnFields(action.column.name, selection),
                        scope: names.columnScopeOf(found.relation, lifetime),
                        ...(managed
                          ? {
                              subject: () => ({
                                column: {
                                  key: foldKey(lifetime.name),
                                  table: relationIdentity(
                                    found.relation.database,
                                    found.relation.name,
                                  ),
                                },
                              }),
                            }
                          : {}),
                      }
                    : { ...base, fields: { selection } },
                );
              }
              // AFTER names one existing column — an occurrence of it in the target relation;
              // FIRST and no position name none. A node-to-AST mismatch reads nothing.
              const after = identifiers(actionNode);
              if (
                action.position !== undefined &&
                "after" in action.position &&
                after.length === 1
              ) {
                columnOccurrence(after[0]!, found, database, name, index);
              }
              break;
            }
            case "AddPrimaryKey":
            case "AddIndex": {
              // Bare key-part columns are occurrences in the target relation (IndexColumn role);
              // prefix lengths, orders, functional parts and the index name are never part of the
              // span. AddIndex outlines no completion site in this slice.
              const element = actionNode.children.find((child) => child.kind === "TableElement");
              if (element === undefined) {
                break;
              }
              for (const part of descendants(element, "IndexColumn")) {
                columnOccurrence(identifiers(part)[0]!, found, database, name, index);
              }
              break;
            }
            case "AddForeignKey": {
              const element = actionNode.children.find((child) => child.kind === "TableElement");
              if (element === undefined) {
                break;
              }
              // The parent and its referenced columns are references, read exactly as CREATE TABLE
              // reads them; the local columns are occurrences in the target relation
              // (ConstraintColumns role), never references.
              foreignKey(action.element, element, database, index);
              const local = [...descendants(element, "ConstraintColumns")][0];
              if (local !== undefined) {
                for (const column of identifiers(local)) {
                  columnOccurrence(column, found, database, name, index);
                }
              }
              break;
            }
            default: {
              // Unreachable: graphClosed covers every action outside the whitelist.
              break;
            }
          }
        }
        break;
      }
      default: {
        // ALTER DATABASE and DECLARE EXTERNAL TABLE declare, reference and outline nothing in
        // this slice.
        break;
      }
    }
  }
  return result();
};

/** The diagnostic of a total-catch refusal, at the document's start. */
const refusal = (source: string, message: string): SchemaDiagnostic => ({
  end: Math.min(source.length, 1),
  message,
  start: 0,
});

/** The known external collections of core's `DatabaseExternals`. */
const externalCollections: readonly string[] = ["enums", "extensions", "functions", "tables"];

/**
 * Whether `externals` seeds nothing. Core reads absent and empty as the same value ("Absent and
 * `[]` are the same value" for each collection, "Absent and `{}` are the same value" for
 * externals), so an absent value, `{}`, and all-empty known collections are omitted, not a
 * refusal. FAIL CLOSED: only a plain record (Object.prototype or null prototype) whose every own
 * key — `Reflect.ownKeys`, so non-enumerable strings and symbols count — is a known, enumerable
 * data property holding a genuine empty array (no own properties beyond the standard `length`)
 * counts as empty. Anything else — a nonempty collection, an unknown or symbol key, an accessor,
 * a non-enumerable property, a non-plain object such as a Map, Date, Set or RegExp, an array
 * carrying extra own properties, a malformed value — seeds externals or is an unsupported shape,
 * and is refused rather than silently ignored.
 */
const externalsAreEmpty = (externals: unknown): boolean => {
  if (externals === undefined) {
    return true;
  }
  if (typeof externals !== "object" || externals === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(externals);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  for (const key of Reflect.ownKeys(externals)) {
    if (typeof key !== "string" || !externalCollections.includes(key)) {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(externals, key)!;
    if (!descriptor.enumerable || !("value" in descriptor)) {
      return false;
    }
    const value: unknown = descriptor.value;
    if (
      !Array.isArray(value) ||
      value.length > 0 ||
      !Reflect.ownKeys(value).every((own) => own === "length")
    ) {
      return false;
    }
  }
  return true;
};

/**
 * The outcome of the combined replay over the context documents and the current one, or
 * `undefined` when no combined replay is available — no context, or a parse fallback, as
 * `followingDiagnostics` returns undefined.
 */
interface CombinedReplay {
  /** ASCII-folded database names any document's diagnostic reports as created twice or case-ambiguous. */
  readonly ambiguousDatabases: ReadonlySet<string>;
  /**
   * Relation keys — exact and ASCII-folded — that ANY document's diagnostic reports as declared
   * twice or case-ambiguous. A collision in a preceding document gates no current statement, yet
   * it disproves the uniqueness of a target name, so the ALTER placeholder guard reads it.
   */
  readonly ambiguousRelations: ReadonlySet<string>;
  /**
   * The current-document statement indexes the combined replay refuses — the established gate. A
   * statement that only fails after the context documents must not declare or mutate, and one the
   * combined replay applies must convert even when the local replay refuses it. Diagnostics
   * located in a context document gate nothing here. With `documents: []` the combined AST is a
   * single document, so a diagnostic's absent `document` defaults to 0 === `documents.length` and
   * the raw replay gates the current statements.
   */
  readonly failed: ReadonlySet<number>;
  /**
   * Whether an ambiguity diagnostic's target could not be mapped statement-aware. Placeholder
   * creation is then refused document-wide for that conversion rather than guessed.
   */
  readonly unmappedAmbiguity: boolean;
}

/** The diagnostic codes that disprove a name's uniqueness across the combined documents. */
const ambiguityCodes: readonly string[] = [
  "CaseCollision",
  "CaseMismatch",
  "DuplicateNamespace",
  "RelationNameCollision",
];

/**
 * The relation and database names an ambiguity diagnostic disproves the uniqueness of, extracted
 * statement-aware from the AST statement the diagnostic located. `diagnostic.table` is never
 * trusted: it can name an owner (a view whose body case-mismatches) or a database rather than the
 * ambiguous relation. Relation-name collisions and duplicate namespaces map narrowly to the
 * declared relation or database; case diagnostics can ambiguous either the relation or its
 * database qualifier, so both are read. Returns `undefined` when the target cannot be mapped
 * reliably — the caller then refuses placeholder creation document-wide rather than parsing
 * messages or guessing.
 */
const ambiguityNames = (
  all: readonly (readonly Statement[])[],
  diagnostic: DiffDiagnostic,
): { databases: readonly string[]; relations: readonly WrittenName[] } | undefined => {
  const statement = diagnostic.statement;
  if (statement === undefined) {
    return undefined;
  }
  const found = all[diagnostic.document ?? 0]?.[statement];
  if (found === undefined) {
    return undefined;
  }
  const caseAmbiguity = diagnostic.code === "CaseCollision" || diagnostic.code === "CaseMismatch";
  const relation = (database: string | undefined, name: string): WrittenName => ({
    database,
    name,
  });
  const qualifier = (database: string | undefined): readonly string[] =>
    caseAmbiguity && database !== undefined ? [database] : [];
  switch (found._tag) {
    case "CreateDatabase":
      return { databases: [found.name], relations: [] };
    case "CreateTable":
    case "DeclareExternalTable":
      return {
        databases: qualifier(found.database),
        relations: [relation(found.database, found.name)],
      };
    case "CreateIndex":
      return {
        databases: qualifier(found.database),
        relations: [relation(found.database, found.table)],
      };
    case "CreateView": {
      let identities: readonly { readonly name: string; readonly schema?: string | undefined }[];
      try {
        identities = queryRelations(found.query);
      } catch {
        return undefined;
      }
      return {
        databases: [
          ...qualifier(found.database),
          ...(caseAmbiguity
            ? identities.flatMap((identity) =>
                identity.schema === undefined ? [] : [identity.schema],
              )
            : []),
        ],
        relations: [
          relation(found.database, found.name),
          ...(caseAmbiguity
            ? identities.map((identity) => relation(identity.schema, identity.name))
            : []),
        ],
      };
    }
    default:
      return undefined;
  }
};

/**
 * The combined replay's outcome when a context is present. Duplicate replay with
 * `followingDiagnostics` is accepted in this first slice; core is unchanged.
 */
const combinedContextFailed = (
  context: SchemaContext | undefined,
  current: readonly Statement[],
): CombinedReplay | undefined => {
  if (context === undefined) {
    return undefined;
  }
  const parts = context.documents.map(parsedOf);
  if (parts.some((part) => part === undefined)) {
    return undefined;
  }
  const failed = new Set<number>();
  const ambiguousRelations = new Set<string>();
  const ambiguousDatabases = new Set<string>();
  let unmappedAmbiguity = false;
  const all = [...parts.map((part) => part!.value), current];
  const result = Effect.runSync(Effect.result(toDatabaseSchema(combineDocuments(all))));
  if (result._tag === "Success" || !(result.failure instanceof SchemaDiffError)) {
    return { ambiguousDatabases, ambiguousRelations, failed, unmappedAmbiguity };
  }
  for (const diagnostic of result.failure.diagnostics) {
    if (
      (diagnostic.document ?? 0) === context.documents.length &&
      diagnostic.statement !== undefined
    ) {
      failed.add(diagnostic.statement);
    }
    if (ambiguityCodes.includes(diagnostic.code)) {
      // Statement-aware extraction: diagnostic.table can name an owner or a database rather than
      // the ambiguous name, so the AST statement the diagnostic located is read instead. An
      // unmappable target refuses placeholder creation document-wide rather than guessing.
      const names = ambiguityNames(all, diagnostic);
      if (names === undefined) {
        unmappedAmbiguity = true;
      } else {
        for (const relation of names.relations) {
          ambiguousRelations.add(relationKey(relation.database, relation.name));
          ambiguousRelations.add(foldedRelationKey(relation.database, relation.name));
        }
        for (const database of names.databases) {
          ambiguousDatabases.add(foldKey(database));
        }
      }
    }
  }
  return { ambiguousDatabases, ambiguousRelations, failed, unmappedAmbiguity };
};

/**
 * The bounded FIRST MySQL language service: `analyze` only. Synchronous and total: it never
 * throws. Seeded context externals are refused with an explicit diagnostic, never ignored.
 */
export const languageService: LanguageService<readonly Statement[]> = {
  analyze: (source, context) => {
    let ast: readonly Statement[] | undefined;
    try {
      if (!externalsAreEmpty(context?.externals)) {
        // FAIL CLOSED: seeded externals are unsupported in this slice; no partial external graph.
        // Semantically empty externals (absent, {}, all-empty collections) are omitted per core
        // and analyze normally.
        return {
          declarations: [],
          diagnostics: [
            refusal(source, "Seeded externals (context.externals) are not supported in this slice"),
          ],
          references: [],
          symbols: [],
        };
      }
      const parsed = parse(source);
      let combined: CombinedReplay | undefined;
      if (parsed._tag === "Success") {
        ast = parsed.success.value;
        // Computed BEFORE the walk, so the combined replay's outcome selects the gating mode.
        combined = combinedContextFailed(context, parsed.success.value);
      }
      const analysis = walk(source, parsed, combined);
      const following =
        context &&
        followingDiagnostics(source, context.documents, parsedOf, combineDocuments, (statements) =>
          Effect.runSync(Effect.result(toDatabaseSchema(statements))),
        );
      return {
        ...analysis,
        ...(following === undefined ? {} : { diagnostics: following }),
        ...(ast === undefined ? {} : { ast }),
      };
    } catch (error) {
      // The contract is total: an unexpected defect still surfaces as a diagnostic.
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...(ast === undefined ? {} : { ast }),
        declarations: [],
        diagnostics: [refusal(source, message)],
        references: [],
        symbols: [],
      };
    }
  },
};
