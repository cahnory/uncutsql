// The bounded MYF-02 MySQL language-service slice (ADR 0036 Decision 6): `analyze` — parse and
// replay diagnostics, Outline symbols, declarations, the foreign-key and view FROM references,
// the proven occurrences (ADR 0018 Decision 2) and the minimal whitelisted ALTER actions
// (AddColumn, AddPrimaryKey, AddIndex, AddForeignKey) — and the direct `complete` of ADR 0025,
// built on the core LanguageService frames and the script lifetimes and diagnostics adapters.
// Managed table and
// column declarations layer `kind`, `scope`, conditional-backtick `text`, a self-describing
// family `nameKey` (`preserve` for relations, `foldAscii` for columns)
// and — only when a named database can qualify it — `qualifiedText`, beside `key`, `selection`
// and a surviving managed `subject`; ended lifetimes keep their tagged `nameKey` for future rename
// context but lose `kind` and `subject`, so they are never completion candidates, and views stay
// base-only. Semantic-name validity (the language-service-name rules) is enforced twice: at
// declaration time on each declaration's own parts, and at assembly time for live declarations
// against their FINAL owning relation and database, so a column traveling to an invalid final
// owner keeps only its base key and selection. `complete` offers candidates only at the proven
// direct sites — the CREATE TABLE local PRIMARY KEY/UNIQUE/FOREIGN KEY column lists, the FOREIGN
// KEY parent and referenced-column lists, the CREATE INDEX target and bare terms, and the ALTER
// TABLE ADD PRIMARY KEY / ADD FOREIGN KEY local columns and foreign-key sites — by repairing the
// typed statement with a placeholder name and re-walking it in probe mode, which ignores the
// failure of the statement being completed without hiding any other. No name reading, unresolved
// names or occurrence sites beyond the proven lists above. FAIL CLOSED for unsupported graph
// shapes: any ALTER action outside the minimal whitelist closes the whole graph, a DECLARE
// EXTERNAL TABLE binds nothing, and seeded context externals are refused outright. Exported at
// the package root and the ./language-service subpath with exactly `analyze` and `complete`;
// `name` is deliberately absent, so exporting the service activates no rename (PD-10). The
// internal parse-spy/count seam of the PD-27 performance slice lives in the package-unexported
// completion-parse-spy.ts, which the pure tests import by relative source path.
import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";
import type {
  DiffDiagnostic,
  LanguageService,
  SchemaAnalysis,
  SchemaCompletion,
  SchemaCompletionKind,
  SchemaContext,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaReference,
  SchemaSymbol,
  SemanticSubject,
  SourceSpan,
} from "@uncutsql/core";
import { followingDiagnostics, followingScript, SchemaDiffError } from "@uncutsql/core";

import type { AlterTableAction } from "./codecs/alter-table.ts";
import type { ForeignKeyElement } from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import { identifier } from "./codecs/lexical.ts";
import type { Statement } from "./codecs/schema.ts";
import { completionParseSpy } from "./completion-parse-spy.ts";
import { toDatabaseSchema } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { schema } from "./grammar.ts";
import { foldAsciiNameKey, isValidName, preserveNameKey } from "./language-service-name.ts";
import { identifierCharacter } from "./lexer/characters.ts";
import { skipMysqlTrivia } from "./lexer/trivia.ts";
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

const parse = (source: string) => {
  completionParseSpy.current?.({ hit: false, text: source });
  return Effect.runSync(Effect.result(parser.decodeWithSourceMap(source)));
};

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
  /** The statement that declared the name; completion reads it to see what is visible at a site. */
  readonly born: number;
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
 * Whether `item`'s FINAL owning relation or database is not a valid semantic name, whenever it
 * has an owner — the read-time half of the semantic-name fail-closed rule. The analysis assembly
 * applies it only to LIVE declarations (ended historical declarations keep their inert metadata);
 * the completion applies it to every declaration visible at the site, including one ended after
 * that site, because the completion keeps the kind of a declaration that was live there.
 */
const invalidFinalOwner = (item: Declared): boolean => {
  if (item.owner === undefined) {
    return false;
  }
  const owner = item.owner();
  return !validRelationName(owner.database, owner.name);
};

/**
 * The declaration a completion returns for `item`: the fields it was pushed with, its post-walk
 * key and scope, and the final-owner revalidation applied to EVERY declaration the visibility
 * filter admits — including one ended after the site, which was live there and keeps its kind —
 * so an invalid traveling owner never mints a candidate. This revalidation is completion-specific:
 * the analysis assembly's ended-historical stripping is unchanged.
 */
const completionDeclaration = (item: Declared): SchemaDeclaration =>
  invalidFinalOwner(item)
    ? { key: item.key(), selection: item.fields.selection }
    : {
        ...item.fields,
        key: item.key(),
        ...(item.scope === undefined ? {} : { scope: item.scope() }),
      };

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
 * Whether the statements close the graph: some ALTER TABLE statement carries an action outside the
 * minimal whitelist. Shared by the walk and by `complete`'s independent closure check of the
 * original documents, so both read the same boundary.
 */
const statementsGraphClosed = (statements: readonly Statement[]): boolean =>
  statements.some(
    (statement) =>
      statement._tag === "AlterTable" && !statement.actions.every(alterActionWhitelisted),
  );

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

/** A position where this slice offers completion, read at the placeholder of a probe (ADR 0025). */
interface Site {
  readonly end: number;
  readonly expected: SchemaCompletionKind;
  /** A table written without a qualifier: tables of other databases are candidates too. */
  readonly qualify: boolean;
  readonly scope: Key;
  readonly start: number;
  readonly statement: number;
}

/** What the walk gives `analyze` and, beside the analysis, what `complete` reads. */
interface Walked {
  readonly analysis: SchemaAnalysis<readonly Statement[]>;
  readonly declared: readonly Declared[];
  /**
   * Whether the walked statements close the graph (an ALTER action outside the minimal
   * whitelist). A graph-closed probe refuses completion outright — it is not an ordinary parse or
   * no-site outcome that may fall back to the repaired statement alone.
   */
  readonly graphClosed: boolean;
  /** The parse failure offset, when the walked text did not parse. */
  readonly parseFailure: number | undefined;
  readonly sites: readonly Site[];
}

/**
 * The analysis of one document, and what `complete` reads beside it. The graph — declarations,
 * references, subjects — is built on the script lifetimes, so keys are read after the whole
 * document is walked. FAIL CLOSED: an ALTER TABLE statement with any action outside the minimal
 * whitelist closes the whole graph (the AST, replay diagnostics and independent managed Outline
 * symbols are retained), and a name a DECLARE EXTERNAL TABLE declares never binds a reference.
 * `probe` is an offset in the statement being completed, which applies even though its placeholder
 * denotes nothing; the completion sites are collected at the proven direct positions only.
 */
const walk = (
  source: string,
  parsed: ReturnType<typeof parse>,
  combined: CombinedReplay | undefined,
  probe?: number,
): Walked => {
  const declared: Declared[] = [];
  const diagnostics: SchemaDiagnostic[] = [];
  const occurrences: Use[] = [];
  const references: Use[] = [];
  const symbols: SchemaSymbol[] = [];
  const sites: Site[] = [];

  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return {
      analysis: { declarations: [], diagnostics, references: [], symbols: [] },
      declared,
      graphClosed: false,
      parseFailure: offset,
      sites,
    };
  }
  const statements = parsed.success.value;
  const sourceMap = parsed.success.sourceMap;
  const { failed: localFailed, shown } = scriptDiagnostics(statements);
  // Mode selection, matching the diagnostics mode: when a combined replay ran, its
  // current-document failure set ALONE gates mutations — a statement the combined replay applies
  // converts even when the local replay refuses it, and one it refuses converts nothing even when
  // the local replay applies it. The local failures gate only in no-context or parse-fallback
  // mode, where the local shown diagnostics are the ones kept.
  const failed = new Set<number>(combined?.failed ?? localFailed);
  if (probe !== undefined) {
    // Probe mode: the statement being completed applies even though its placeholder denotes
    // nothing, so its own failure is ignored — and no other statement's failure is hidden.
    failed.delete(
      parsed.success.sourceMap.findIndex((node) => node.start <= probe && probe < node.end),
    );
  }
  for (const [index, found] of shown) {
    const node = sourceMap[index]!;
    diagnostics.push(...found.map(({ message }) => ({ ...span(node), message })));
  }

  // FAIL CLOSED for unsupported graph shapes. Only an ALTER TABLE statement whose EVERY action
  // is in the minimal whitelist (AddColumn, AddPrimaryKey, AddIndex, AddForeignKey) is analyzed;
  // any other ALTER action — in any statement of the document — keeps the existing document-wide
  // fail-closed graph boundary: an accepted boundary of this bounded slice, not a per-relation
  // analysis.
  const graphClosed = statementsGraphClosed(statements);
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

  const result = (): Walked => ({
    analysis: {
      declarations: declared.map((item): SchemaDeclaration => {
        const ended = item.endedAt() !== undefined;
        // A live declaration travels with its relation across renames, so it is revalidated against
        // its FINAL owning relation and database before any metadata is assembled — not only against
        // the owner at declaration time. When either final part is not a valid semantic name, only
        // the base key and selection remain, so completion and rename selection refuse it. Ended
        // historical declarations are never revalidated: their inert ended-lifetime metadata may
        // remain.
        if (!ended && invalidFinalOwner(item)) {
          return { key: item.key(), selection: item.fields.selection };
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
    },
    declared,
    graphClosed,
    parseFailure: undefined,
    sites,
  });

  /**
   * The lifetime the relation written `database.name` resolves to at `statement`, and its key.
   * Resolution comes first and preserves managed origin and precedence: a managed relation or view
   * lifetime found at the statement wins and keeps its finalized managed key, even when a DECLARE
   * EXTERNAL TABLE shares the written key (before or after a drop, in either declaration order).
   * Only when NO managed lifetime is found does an exact external declaration suppress the
   * reference — forward exact externals still bind nothing, and case variants never match an
   * external key, so they never navigate to an external declaration.
   *
   * The walk-time `found` and `key` decide only what must be known while walking: whether an
   * exact external declaration suppresses the reference (fail closed, precedence unchanged) and
   * what the CREATE INDEX occurrence reads. The reference keys and the scopes derived from them
   * defer through `read`, called when the post-walk key is read, once every lifetime is known: a
   * reference may name a relation a LATER statement declares — the model accepts a forward
   * foreign-key parent — which the walk-time lookup cannot see yet and would permanently pin to
   * the plain written key. Read after the walk, `at` finds the running lifetime, else the next
   * one born, so the reference binds that lifetime and builds the very key its declaration
   * builds, ended suffix and final relation name included. A backward reference reads the same
   * lifetime either way, so its keys are byte-identical.
   */
  const resolve = (database: string | undefined, name: string, statement: number) => {
    const written = relationKey(database, name);
    const found = names.relations.at(written, statement);
    return {
      external: found === undefined && externalKeys.has(written),
      found,
      key: names.relationKeyOf(found, database, name),
      read: () => names.relations.at(written, statement),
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
   * name, the selection only the final token. Dropped only when the walk-time resolution finds no
   * managed lifetime and the written exact key is external-declared (fail closed). The key defers
   * through `read` to assembly, so a name a later statement declares binds that lifetime.
   */
  const relationUse = (
    node: SourceNode,
    database: string | undefined,
    name: string,
    statement: number,
  ): void => {
    const { external, read } = resolve(database, name, statement);
    if (external) {
      return;
    }
    references.push({
      ...span(node),
      key: () => names.relationKeyOf(read(), database, name)(),
      selection: span(finalToken(node)),
    });
  };

  /**
   * The `REFERENCES [db.]parent (column, …)` of a FOREIGN KEY element. An unqualified parent
   * inherits the child table's database, as MySQL resolves it. Column references are single tokens
   * and fold ASCII only, through the parent's declared column lifetimes, and stay grouped with
   * their parent: when the parent reference is dropped as external, its column uses go with it.
   * Both calling statements — CREATE TABLE and ALTER TABLE ADD FOREIGN KEY — are proven completion
   * sites, so the parent token and each referenced column also record a site: the parent as a table
   * of the database an unqualified name resolves in (qualifying when written without one), the
   * referenced columns in the parent relation's scope, plain when this document does not declare
   * the parent so another document's declarations still match through equal opaque keys.
   *
   * The parent key, the referenced-column keys and their scope all defer through `read` to
   * assembly: the model accepts a forward parent — a CREATE TABLE whose FOREIGN KEY names a
   * relation a LATER statement declares — and only the post-walk lookup sees that lifetime, so
   * only it can build the ended-suffixed key and final-name column key the declarations carry
   * after a later RENAME or DROP. A parent this document never declares keeps the plain written
   * keys either way.
   */
  const foreignKey = (
    element: ForeignKeyElement,
    node: SourceNode,
    childDatabase: string | undefined,
    statement: number,
  ): void => {
    const database = element.referencedDatabase ?? childDatabase;
    const { external, read } = resolve(database, element.referencedTable, statement);
    if (external) {
      return;
    }
    const target = descendant(node, "QualifiedName");
    const token = finalToken(target);
    references.push({
      ...span(target),
      key: () => names.relationKeyOf(read(), database, element.referencedTable)(),
      selection: span(token),
    });
    site(token, statement, "table", () => databaseScope(database), target.start === token.start);
    const referencedScope: Key = () => {
      const found = read();
      return found === undefined
        ? relationKey(database, element.referencedTable)
        : names.relationScope(found.relation)();
    };
    for (const [order, column] of identifiers(descendant(node, "ReferencedColumns")).entries()) {
      const name = element.referencedColumns[order]!;
      references.push({
        ...span(column),
        key: () => names.columnKey(read(), database, element.referencedTable, name, statement)(),
      });
      site(column, statement, "column", referencedScope);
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
   * A completion site at one exact identifier token (ADR 0025): the position a probe's placeholder
   * must land on, with what it expects and the scope its candidates are read in. Sites are recorded
   * only at the proven direct positions, under the same gates as the occurrences and references
   * beside them — never at qualifiers, prefixes, orders, functional expressions or aliases.
   */
  const site = (
    node: SourceSpan,
    statement: number,
    expected: SchemaCompletionKind,
    scope: Key,
    qualify = false,
  ): void => {
    sites.push({ end: node.end, expected, qualify, scope, start: node.start, statement });
  };

  /**
   * An occurrence of the column `node` names in the relation `database.name` at `statement`.
   * The entire `names.columnKey` lookup defers to assembly, inside the stored key thunk: elements
   * are walked in source order, so a key list can name a column whose declaration falls LATER in
   * the same CREATE TABLE, and a later RENAME or DROP finalizes the relation name and ended
   * suffix the declaration keys carry. Read at assembly, the lookup finds the declared lifetime
   * and builds the very key the declaration builds, so core rename grouping sees the token; a
   * column the relation never declares keeps the plain written key, as references do. The
   * reference keys and the foreign-key scopes defer through `read` to the same post-walk
   * assembly; the CREATE INDEX target and the statement-time ALTER, DROP and RENAME lookups
   * remain eager.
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
        // ALTER closure or an external binding. Audited apart from the reference paths: the
        // replay refuses a CREATE INDEX whose target no earlier statement declares, so the
        // walk-time lookup never misses a forward lifetime the post-walk lookup would find, and
        // the occurrence contract keeps the statement-time key `resolve` reads here.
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
              const token = finalToken(target);
              occur(token, key);
              // The target is a proven completion site: a table of the database an unqualified
              // name resolves in, qualifying when it is written without one.
              site(
                token,
                index,
                "table",
                () => databaseScope(statement.database),
                target.start === token.start,
              );
              // Bare terms only: a functional term names no column (it would be an unresolved
              // name, which this slice does not report). A bare term is also a proven completion
              // site in the target relation's scope — plain when this document does not declare
              // the target, so another document's columns still match through equal opaque keys.
              const termScope: Key =
                found === undefined
                  ? () => relationKey(statement.database, statement.table)
                  : names.relationScope(found.relation);
              for (const term of descendants(node, "IndexTerm")) {
                for (const part of descendants(term, "IndexColumn")) {
                  const column = identifiers(part)[0]!;
                  columnOccurrence(column, found, statement.database, statement.table, index);
                  site(column, index, "column", termScope);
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
          born: index,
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
            born: index,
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
                born: index,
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
            // the referenced columns stay references, grouped with their parent. The local list is
            // also a proven completion site in the declaring table's scope.
            const local = [...descendants(elementNode, "ConstraintColumns")][0];
            if (local !== undefined) {
              for (const column of identifiers(local)) {
                columnOccurrence(column, found, statement.database, statement.name, index);
                site(column, index, "column", names.relationScope(found.relation));
              }
            }
          } else if (
            (element._tag === "PrimaryKey" ||
              element._tag === "Unique" ||
              element._tag === "Index") &&
            found !== undefined
          ) {
            // Bare key-part columns are occurrences in the declaring table (IndexColumn role);
            // prefix lengths, orders and functional parts are never part of the span. The PRIMARY
            // KEY and UNIQUE lists are proven completion sites in the declaring table's scope; a
            // plain INDEX element keeps occurrences only, as ALTER ADD INDEX does.
            for (const part of descendants(elementNode, "IndexColumn")) {
              const column = identifiers(part)[0]!;
              columnOccurrence(column, found, statement.database, statement.name, index);
              if (element._tag !== "Index") {
                site(column, index, "column", names.relationScope(found.relation));
              }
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
            born: index,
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
        // the statement changes, keyed exactly as the declarations build theirs. The target itself
        // is not a completion site in this slice.
        occur(finalToken(target), key);
        // The scope the target relation's columns are read in at the proven completion sites: the
        // relation's own lifetime-aware scope when this document resolves it, plain otherwise, so
        // another document's columns still match through equal opaque keys.
        const targetColumnScope: Key =
          found === undefined
            ? () => relationKey(database, name)
            : names.relationScope(found.relation);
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
                  born: index,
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
              // span. ADD PRIMARY KEY local columns are a proven completion site in the target's
              // scope; ADD INDEX keeps occurrences only — no completion site in this slice.
              const element = actionNode.children.find((child) => child.kind === "TableElement");
              if (element === undefined) {
                break;
              }
              for (const part of descendants(element, "IndexColumn")) {
                const column = identifiers(part)[0]!;
                columnOccurrence(column, found, database, name, index);
                if (action._tag === "AddPrimaryKey") {
                  site(column, index, "column", targetColumnScope);
                }
              }
              break;
            }
            case "AddForeignKey": {
              const element = actionNode.children.find((child) => child.kind === "TableElement");
              if (element === undefined) {
                break;
              }
              // The parent and its referenced columns are references and proven completion sites,
              // read exactly as CREATE TABLE reads them; the local columns are occurrences in the
              // target relation (ConstraintColumns role), never references, and a proven completion
              // site in the target's scope.
              foreignKey(action.element, element, database, index);
              const local = [...descendants(element, "ConstraintColumns")][0];
              if (local !== undefined) {
                for (const column of identifiers(local)) {
                  columnOccurrence(column, found, database, name, index);
                  site(column, index, "column", targetColumnScope);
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

const placeholder = "uncutsql_completion";
const closers = [")", "));", ");", ";"];

/**
 * Tried after `(` or `,`: the local key, index-term and referenced-column lists close with the
 * plain closers, and a FOREIGN KEY local list also needs the REFERENCES clause the grammar
 * requires — with its own referenced-column list, which the grammar also requires — in both the
 * CREATE TABLE and the ALTER TABLE shape; the shape that does not fit fails to parse and is
 * skipped. A tail without the referenced columns is rejected by the grammar, never guessed.
 */
const listTails = [
  ...closers,
  ") REFERENCES uncutsql_target (uncutsql_column));",
  ") REFERENCES uncutsql_target (uncutsql_column);",
];

/**
 * Tried after a word or `.`: the REFERENCES parent and the CREATE INDEX target, which the grammar
 * requires to be followed by a column list — again in both statement shapes.
 */
const wordTails = [...closers, " (uncutsql_column));", " (uncutsql_column);"];

/** The bounds of the backward scan for the start of the statement being typed (ADR 0025). */
const maxBoundaries = 4;
const maxScan = 64 * 1024;

/** The typed prefix: identifier characters ending at `offset`, with one opening backtick before them. */
const prefixStart = (source: string, offset: number) => {
  let start = offset;
  while (start > 0 && identifierCharacter.test(source[start - 1]!)) {
    start -= 1;
  }
  return source[start - 1] === "`" ? start - 1 : start;
};

/** Statement starts before `end`, nearest first: after a `;`, or the document start. */
const boundaries = (source: string, end: number) => {
  const found: number[] = [];
  for (let at = end; at >= Math.max(0, end - maxScan) && found.length < maxBoundaries; at -= 1) {
    if (at === 0 || source[at - 1] === ";") {
      found.push(at);
    }
  }
  return found;
};

/**
 * The invocation-local parse frame of one `complete` call (PD-27 slice A). A fresh map per
 * invocation, keyed by the exact input text, caches the parse result — Success AND Failure — so
 * an identical text parses once however many probes request it. Nothing else is cached: no
 * Walked, analysis, declaration or lifetime closure, and no entry survives the invocation — no
 * module, service, document or version cache. `analyze` keeps the module-level `parse`, which
 * never reads this map, and every early return and probe order is unchanged.
 */
const completionRun = () => {
  const cache = new Map<string, ReturnType<typeof parse>>();
  const run = {
    parse: (text: string): ReturnType<typeof parse> => {
      const cached = cache.get(text);
      if (cached !== undefined) {
        completionParseSpy.current?.({ hit: true, text });
        return cached;
      }
      const parsed = parse(text);
      cache.set(text, parsed);
      return parsed;
    },
    parsedOf: (text: string) => {
      const parsed = run.parse(text);
      return parsed._tag === "Success" ? parsed.success : undefined;
    },
  };
  return run;
};

/** The context documents and the analyzed document read as one script, as core's frame gives them. */
const precedingOf = ({ documents }: SchemaContext, run: ReturnType<typeof completionRun>) =>
  followingScript(documents, run.parsedOf);

/** The completed statement in its document: `source` offsets of `text` are `original(offset)`. */
interface Probe {
  /** Where the probed statement starts in `text`. */
  readonly boundary: number;
  /** The `source` offsets of a span of `text` that is in `source`, or in a context document. */
  readonly original: (span: SourceSpan) => (SourceSpan & { document?: number }) | undefined;
}

/** The completion that the site at the placeholder of `probe` gives. */
const completionAt = (
  walked: Walked,
  probe: Probe,
  head: number,
): Omit<SchemaCompletion, "span"> | undefined => {
  const start = probe.boundary + head;
  const found = walked.sites.find(
    (item) => item.start === start && item.end === start + placeholder.length,
  );
  if (found === undefined) {
    return undefined;
  }
  // A declaration is visible where the site is: born at or before its statement and not ended
  // before it. Declarations the placeholder or a repair tail covers map to no source offset and
  // are left out, so no analysis holds them yet.
  const visible = walked.declared.filter((item) => {
    const end = item.endedAt();
    return item.born <= found.statement && (end === undefined || end > found.statement);
  });
  return {
    declarations: visible.flatMap((item) => {
      const original = probe.original(item.fields.selection);
      if (original === undefined) {
        return [];
      }
      const { document, ...selection } = original;
      return [
        {
          ...completionDeclaration(item),
          ...(document === undefined ? {} : { document }),
          selection,
        },
      ];
    }),
    expected: found.expected,
    // A table written without a qualifier may name a table of any database.
    ...(found.qualify ? { qualify: true } : {}),
    scope: found.scope(),
  };
};

/**
 * The offset just past the string literal opening at `offset`, mirroring the escape rules of the
 * lexer's `stringLiteral` codec: a backslash escape and a doubled `''` are skipped, a lone `'`
 * closes. An unterminated string runs to the end of the input.
 */
const stringLiteralEnd = (source: string, offset: number): number => {
  let position = offset + 1;
  while (position < source.length) {
    const char = source[position]!;
    if (char === "\\" && position + 1 < source.length) {
      position += 2;
      continue;
    }
    if (char === "'") {
      if (source[position + 1] === "'") {
        position += 2;
        continue;
      }
      return position + 1;
    }
    position += 1;
  }
  return source.length;
};

/**
 * The offset just past the quoted identifier opening at `offset`, mirroring the escape rule of the
 * lexer's `quotedIdentifier` codec: a doubled backtick is skipped, a lone backtick closes. An
 * unterminated name runs to the end of the input.
 */
const quotedIdentifierEnd = (source: string, offset: number): number => {
  let position = offset + 1;
  while (position < source.length) {
    if (source[position] === "`") {
      if (source[position + 1] === "`") {
        position += 2;
        continue;
      }
      return position + 1;
    }
    position += 1;
  }
  return source.length;
};

/**
 * The offset just past the `;` that ends the statement at `offset`, or `source.length` when none
 * follows. The scan is SQL-aware rather than a raw `indexOf`: trivia — whitespace and the line and
 * block comments — is skipped with the lexer's own `skipMysqlTrivia`, and string literals and
 * quoted identifiers are skipped with `stringLiteralEnd` and `quotedIdentifierEnd`, so a `;` inside
 * any of them does not end the statement. When the trivia skipper stops at a block-comment opening
 * (unterminated or rejected), no reliable boundary follows and the rest of the input is read as
 * comment.
 */
const statementEnd = (source: string, offset: number): number => {
  let position = offset;
  while (position < source.length) {
    position = skipMysqlTrivia(source, position);
    const char = source[position];
    if (char === undefined) {
      return source.length;
    }
    if (char === ";") {
      return position + 1;
    }
    if (source.startsWith("/*", position)) {
      return source.length;
    }
    if (char === "'") {
      position = stringLiteralEnd(source, position);
    } else if (char === "`") {
      position = quotedIdentifierEnd(source, position);
    } else {
      position += 1;
    }
  }
  return source.length;
};

/**
 * Whether the source contains a statement that can change relation lifetimes or final names around
 * the probed one — an ALTER, DROP or RENAME statement — which makes the full-document probe
 * relevant instead of the repaired statement alone. Read syntax-aware rather than with a raw
 * keyword regex: statements are delimited with the SQL-aware `statementEnd`, and trivia, string
 * literals and quoted identifiers are skipped with the lexer's own utilities, so keywords inside
 * strings and comments never select the full-document path (a raw regex falsely did, packaging
 * earlier statements' declarations into `completion.declarations`). Every ALTER, DROP or RENAME
 * statement begins with its keyword, so reading each statement's leading word is equivalent to an
 * AST check while also working on mid-typing sources that do not parse. Cost: one O(n) character
 * pass over the source — the same order as the regex it replaces — and no parse.
 */
const hasScopeChangingStatement = (source: string): boolean => {
  let position = 0;
  while (position < source.length) {
    position = skipMysqlTrivia(source, position);
    let end = position;
    while (end < source.length && identifierCharacter.test(source[end]!)) {
      end += 1;
    }
    const word = source.slice(position, end).toUpperCase();
    if (word === "ALTER" || word === "DROP" || word === "RENAME") {
      return true;
    }
    const next = statementEnd(source, position);
    position = next > position ? next : position + 1;
  }
  return false;
};

/**
 * The outcome of the full-document probe: the completion it gives, or the graph closure that
 * refuses it. Graph closure is distinguished from an ordinary parse or no-site outcome, either of
 * which may still fall back to the repaired statement alone — a graph-closed document never may.
 */
interface DocumentProbe {
  readonly completion: Omit<SchemaCompletion, "span"> | undefined;
  readonly graphClosed: boolean;
}

/**
 * The completion with the statements around the probed one, which ALTER, DROP and RENAME make
 * relevant; `undefined` when no variant parses. The probed statement ends at the SQL-aware
 * `statementEnd`, so a `;` inside a string, a quoted identifier or a comment after the cursor does
 * not truncate the repaired document. With a context, the context documents and the repaired
 * document walk as ONE script — the merged local replay is the combined one — so the declarations
 * of the context documents are visible with their document indexes, as core's completion contract
 * reads them; the per-document `combined` replay of `analyze` is not consulted here. The first
 * parseable variant answers, carrying the walk's graph closure so `complete` can refuse it.
 */
const inDocument = (
  source: string,
  offset: number,
  boundary: number,
  head: string,
  tail: string,
  preceding: ReturnType<typeof precedingOf> | undefined,
  run: ReturnType<typeof completionRun>,
): DocumentProbe | undefined => {
  const repaired = head + placeholder + tail + (tail.endsWith(";") ? "" : ";");
  const rest = statementEnd(source, offset);
  for (const after of [source.slice(rest), ""]) {
    const text = source.slice(0, boundary) + repaired + after;
    const base = preceding?.base ?? 0;
    const script = preceding?.script(text);
    if (preceding && !script) {
      continue;
    }
    const walked = walk(
      script?.text ?? text,
      script ? (Result.succeed(script.parsed) as ReturnType<typeof parse>) : run.parse(text),
      undefined,
      base + boundary + head.length,
    );
    if (walked.parseFailure !== undefined) {
      continue;
    }
    const resumed = boundary + repaired.length;
    return {
      completion: completionAt(
        walked,
        {
          boundary: base + boundary,
          original: (found) => {
            if (preceding && found.start < base) {
              return preceding.locate(found);
            }
            const start = found.start - base;
            const end = found.end - base;
            return end <= boundary + head.length
              ? { end, start }
              : start >= resumed
                ? { end: end - resumed + rest, start: start - resumed + rest }
                : undefined;
          },
        },
        head.length,
      ),
      graphClosed: walked.graphClosed,
    };
  }
  return undefined;
};

/**
 * Whether an ORIGINAL document closes the graph: it parses, and some ALTER TABLE statement carries
 * an action outside the minimal whitelist. `complete` reads this from the original sources BEFORE
 * any probe repair, because the replacement probe deletes the probed statement's suffix syntax —
 * a non-whitelisted action after the cursor would otherwise be deleted before the walked graph
 * closure is checked. Syntax-aware by construction: the check reads AST statements, so keywords
 * inside strings and comments never count as actions. Documents that do not parse (mid-typing) are
 * skipped — the probe walks' own graph-closure signals still apply to the repaired text.
 */
const originalGraphClosed = (
  source: string,
  context: SchemaContext | undefined,
  run: ReturnType<typeof completionRun>,
): boolean =>
  [...(context?.documents ?? []), source].some((document) => {
    const parsed = run.parse(document);
    return parsed._tag === "Success" && statementsGraphClosed(parsed.success.value);
  });

/**
 * Whether inserting the completion placeholder at the cursor — replacing the typed prefix and
 * preserving the whole original suffix — yields a parseable, graph-closed document. This is a
 * CLOSURE-ONLY probe: it returns no declarations and alters no spans. It catches the case where
 * the original parse failure is caused precisely by the missing completion identifier, so the
 * replacement probe's suffix deletion would otherwise hide a non-whitelisted action written after
 * the cursor. Syntax-aware (AST statements), so keywords inside strings or comments never count;
 * when the insert does not parse, the failure is not repairable by the identifier and no refusal
 * follows — ordinary mid-typing completion and unrelated parse-failure fallback remain available.
 */
const insertedGraphClosed = (
  source: string,
  start: number,
  offset: number,
  run: ReturnType<typeof completionRun>,
): boolean => {
  const parsed = run.parse(source.slice(0, start) + placeholder + source.slice(offset));
  return parsed._tag === "Success" && statementsGraphClosed(parsed.success.value);
};

/** Completes the statement with a placeholder name and reads the site the walk reports for it. */
const complete = (
  source: string,
  offset: number,
  context?: SchemaContext,
): SchemaCompletion | undefined => {
  if (!Number.isInteger(offset) || offset < 0 || offset > source.length) {
    return undefined;
  }
  // Seeded externals are refused in this slice, as in `analyze`: no partial external completion.
  // Semantically empty externals (absent, {}, all-empty collections) are omitted per core.
  if (!externalsAreEmpty(context?.externals)) {
    return undefined;
  }
  // PD-27 slice A: one fresh invocation-local parse frame per call, threaded through every probe
  // below; it caches parse results only, never walks or analyses.
  const run = completionRun();
  // A graph-closed original document refuses completion outright, before any probe repair can
  // delete suffix syntax: a non-whitelisted ALTER action after the cursor still refuses, and the
  // repaired statement alone never revives a site the original document's graph boundary closes.
  if (originalGraphClosed(source, context, run)) {
    return undefined;
  }
  const start = prefixStart(source, offset);
  // Closure-only insert probe: when the original parse failure is caused by the missing
  // completion identifier, the original check above skips the document — and the replacement
  // probe would delete the suffix hiding a non-whitelisted action. Inserting the placeholder at
  // the cursor, suffix preserved, reveals it. No refusal when the insert does not parse.
  if (insertedGraphClosed(source, start, offset, run)) {
    return undefined;
  }
  const preceding = context && precedingOf(context, run);
  let previous = start - 1;
  while (previous >= 0 && /\s/.test(source[previous]!)) {
    previous -= 1;
  }
  const tails = source[previous] === "(" || source[previous] === "," ? listTails : wordTails;
  for (const boundary of boundaries(source, start)) {
    const head = source.slice(boundary, start);
    let failedBefore = false;
    for (const tail of tails) {
      // No tail repairs a failure before the placeholder.
      if (failedBefore) {
        break;
      }
      const text = head + placeholder + tail;
      const walked = walk(text, run.parse(text), undefined, head.length);
      if (walked.parseFailure !== undefined) {
        failedBefore ||= walked.parseFailure < head.length;
        continue;
      }
      const alone = completionAt(
        walked,
        {
          boundary: 0,
          original: ({ end, start: from }) =>
            end <= head.length ? { end: end + boundary, start: from + boundary } : undefined,
        },
        head.length,
      );
      if (alone === undefined) {
        continue;
      }
      // Without a context, and without a statement that can change lifetimes or final names around
      // the probed one, the repaired statement alone holds all that resolves here; text after the
      // cursor is not read. The decision is syntax-aware (hasScopeChangingStatement), not a raw
      // keyword regex, so keywords in strings and comments do not select the full-document probe.
      if (!preceding && !hasScopeChangingStatement(source)) {
        return { ...alone, span: { end: offset, start } };
      }
      const probed = inDocument(source, offset, boundary, head, tail, preceding, run);
      // A graph-closed full-document probe refuses the completion outright: the repaired statement
      // alone must never revive a site that the document's graph boundary closes. An ordinary
      // parse or no-site outcome still falls back to the statement alone.
      if (probed?.graphClosed) {
        return undefined;
      }
      return { ...(probed?.completion ?? alone), span: { end: offset, start } };
    }
  }
  return undefined;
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
 * The bounded MYF-02 MySQL language service: `analyze` and the direct `complete`. Synchronous and
 * total: neither throws. Seeded context externals are refused — with an explicit diagnostic in
 * `analyze`, by no completion in `complete` — never ignored.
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
      const { analysis } = walk(source, parsed, combined);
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
  complete: (source, offset, context) => {
    try {
      return complete(source, offset, context);
    } catch {
      // The contract is total: an unexpected defect gives no completion, never a throw.
      return undefined;
    }
  },
};
