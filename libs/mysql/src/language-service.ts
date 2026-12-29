// The MySQL language service (ADR 0036 Decision 6, ADR 0065 Decision 10.1): `analyze`, the
// `complete` of ADR 0025 and the `name` of ADR 0018. A DECLARE EXTERNAL TABLE binds nothing, and
// context externals seed every combined replay.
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
  SchemaNameContext,
  SchemaNameUse,
  SchemaReference,
  SchemaSymbol,
  SemanticSubject,
  SourceSpan,
} from "@uncutsql/core";
import { followingDiagnostics, followingScript, SchemaDiffError } from "@uncutsql/core";

import type { AlterTableAction, ColumnPosition } from "./codecs/alter-table.ts";
import type {
  ColumnAttribute,
  ForeignKeyElement,
  TableElement,
} from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { DataStatement } from "./codecs/data-statements.ts";
import { identifier } from "./codecs/lexical.ts";
import type { Statement } from "./codecs/schema.ts";
import { combineDocuments } from "./documents.ts";
import { schema } from "./grammar.ts";
import {
  foldAsciiNameKey,
  isValidName,
  preserveNameKey,
  name as readName,
} from "./language-service-name.ts";
import { identifierCharacter } from "./lexer/characters.ts";
import { skipMysqlTrivia } from "./lexer/trivia.ts";
import { targetOf } from "./model/alterations.ts";
import { relationIdentity } from "./model/identity.ts";
import { foldKey } from "./model/names.ts";
import { queryRelations } from "./model/views.ts";
import { declaredRelationNames, scriptDiagnostics, seededReplay } from "./script-diagnostics.ts";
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

/** Every `Identifier` node below the child nodes of `node`, except below those of kind `skipped`. */
function* expressionNames(node: SourceNode, skipped?: string): Generator<SourceNode> {
  for (const child of node.children) {
    if (child.kind !== "Identifier" && child.kind !== skipped) {
      yield* descendants(child, "Identifier");
    }
  }
}

/** The region an expression of a column attribute is in; other attributes hold none. */
const attributeContexts: Partial<Record<ColumnAttribute["_tag"], SchemaNameContext>> = {
  Check: "check",
  Default: "default",
  Generated: "generated",
  OnUpdate: "default",
};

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
  /** The scope while the name lives, when `scope` changes once it ends; completion reads it. */
  readonly liveScope?: Key;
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
 * so neither core's completionCandidates nor the rename target flow can select it.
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
 * key and its live scope, revalidated against the final owner, so an invalid one gives no
 * candidate. A declaration ended after the site was live there and keeps its kind.
 */
const completionDeclaration = (item: Declared): SchemaDeclaration => {
  if (invalidFinalOwner(item)) {
    return { key: item.key(), selection: item.fields.selection };
  }
  const scope = item.liveScope ?? item.scope;
  return {
    ...item.fields,
    key: item.key(),
    ...(scope === undefined ? {} : { scope: scope() }),
  };
};

/**
 * The column name an ALTER action ends: a dropped or renamed one, and a CHANGE COLUMN's old name
 * when the new one differs as MySQL compares column names.
 */
const releasedColumn = (action: AlterTableAction): string | undefined => {
  switch (action._tag) {
    case "DropColumn":
      return action.column;
    case "RenameColumn":
      return action.name;
    case "ChangeColumn":
      return foldKey(action.name) === foldKey(action.column.name) ? undefined : action.name;
    default:
      return undefined;
  }
};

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

/** A completion position, read at the placeholder of a probe (ADR 0025). */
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
  /** The parse failure offset, when the walked text did not parse. */
  readonly parseFailure: number | undefined;
  readonly sites: readonly Site[];
}

/**
 * The analysis of one document, and what `complete` reads beside it. The graph — declarations,
 * references, subjects — is built on the script lifetimes, so keys are read after the whole
 * document is walked. A name a DECLARE EXTERNAL TABLE declares never binds a reference.
 * `probe` is an offset in the statement being completed, which applies even though its placeholder
 * denotes nothing; the completion sites are collected at the proven direct positions only.
 * `externals` seeds the replay of a `source` that holds the context documents too.
 */
const walk = (
  source: string,
  parsed: ReturnType<typeof parse>,
  combined: CombinedReplay | undefined,
  probe?: number,
  externals?: SchemaContext["externals"],
): Walked => {
  const declared: Declared[] = [];
  const diagnostics: SchemaDiagnostic[] = [];
  const occurrences: Use[] = [];
  const references: Use[] = [];
  const symbols: SchemaSymbol[] = [];
  const unresolvedNames: SchemaNameUse[] = [];
  const sites: Site[] = [];

  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return {
      analysis: { declarations: [], diagnostics, references: [], symbols: [] },
      declared,
      parseFailure: offset,
      sites,
    };
  }
  const statements = parsed.success.value;
  const sourceMap = parsed.success.sourceMap;
  const { failed: localFailed, shown } = scriptDiagnostics(statements, externals);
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
   * The external placeholders this document's ALTERs created for relations other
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
      ...(unresolvedNames.length === 0
        ? {}
        : { unresolvedNames: unresolvedNames.toSorted((a, b) => a.start - b.start) }),
    },
    declared,
    parseFailure: undefined,
    sites,
  });

  /**
   * The lifetime the relation written `database.name` resolves to at `statement`, and its key. A
   * managed relation or view wins over an external declaration of the same key; otherwise an
   * exact external declaration suppresses the reference. Reference keys and scopes must go
   * through `read` once the walk is done, since the model accepts a forward foreign-key parent.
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
   * The relation an ALTER TABLE target changes, or `undefined` when refused. A lifetime of this
   * document wins and keeps its origin. A name the document declares otherwise (external,
   * dropped, renamed away, later, or case variant) is refused. With a context, exactly one
   * document must declare the target, with no collision or case diagnostic naming it; it becomes
   * an external placeholder, with no managed subject. Without one, only plain-key uses are read.
   */
  const alterTarget = (database: string | undefined, name: string, statement: number) => {
    const written = relationKey(database, name);
    const found = names.relations.at(written, statement);
    if (found !== undefined) {
      // Origin is preserved when resolving an existing lifetime: a placeholder an earlier ALTER
      // created is external, so later declarations on it never gain a managed subject.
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
   * The `REFERENCES [db.]parent (column, …)` of a FOREIGN KEY, with a completion site on the
   * parent and each referenced column. An unqualified parent inherits the child's database. The
   * column uses are dropped with an external parent. Keys are read after the walk (see
   * `resolve`); a parent this document never declares keeps its written keys.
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
   * The target of a data statement, a reference to a relation, and the columns its column list or
   * SET targets write, references to columns of it; each is a completion site.
   */
  const dataStatement = (statement: DataStatement, node: SourceNode, index: number): void => {
    const { database, name } = statement.table;
    const target = node.children.find((child) => child.kind === "QualifiedName")!;
    const { external, found, read } = resolve(database, name, index);
    if (external) {
      return;
    }
    relationUse(target, database, name, index);
    const token = finalToken(target);
    site(token, index, "table", () => databaseScope(database), target.start === token.start);
    const scope: Key = () => {
      const relation = read();
      return relation === undefined
        ? relationKey(database, name)
        : names.relationScope(relation.relation)();
    };
    const written = [
      ...node.children
        .filter((child) => child.kind === "InsertColumns")
        .flatMap((list) => identifiers(list)),
      ...node.children
        .filter((child) => child.kind === "Assignment")
        .map((assignment) => identifiers(assignment).at(-1)!),
    ];
    for (const column of written) {
      const columnName = nameOf(column);
      references.push({
        ...span(column),
        key: () => names.columnKey(found, database, name, columnName, index)(),
      });
      site(column, index, "column", scope);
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
   * An occurrence of the column `node` names in the relation `database.name` at `statement`. The
   * key is looked up after the walk, since a key list may name a column declared later and a
   * later RENAME or DROP changes the declaration's key.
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

  /**
   * Declares a column of `relation`, written on the relation `written`. The owning relation and
   * database are validated with the column itself: an invalid part suppresses this declaration's
   * metadata, not unrelated ones'.
   */
  const declareColumn = (
    relation: Relation,
    written: WrittenName,
    column: string,
    selection: SourceSpan,
    statement: number,
    managed: boolean,
  ): void => {
    const lifetime = names.declare(relation.columns, column, column, statement);
    const base = {
      born: statement,
      endedAt: () => lifetime.endedAt ?? relation.droppedAt,
      key: names.columnKeyOf(relation, lifetime),
      owner: () => ({ database: relation.database, name: relation.name }),
    };
    declared.push(
      validColumnName(written.database, written.name, column)
        ? {
            ...base,
            fields: columnFields(column, selection),
            liveScope: names.relationScope(relation),
            scope: names.columnScopeOf(relation, lifetime),
            ...(managed
              ? {
                  subject: () => ({
                    column: {
                      key: foldKey(lifetime.name),
                      table: relationIdentity(relation.database, relation.name),
                    },
                  }),
                }
              : {}),
          }
        : { ...base, fields: { selection } },
    );
  };

  /**
   * The names of the expressions and views no reference resolves (ADR 0018 Decision 5). A token
   * does not say whether it names a table or a column, so each one is reported in both families.
   */
  const report = (context: SchemaNameContext, nodes: Iterable<SourceNode>): void => {
    for (const node of nodes) {
      const written = nameOf(node);
      for (const nameKey of [preserveNameKey(written), foldAsciiNameKey(written)]) {
        unresolvedNames.push({ context, end: node.end, nameKey, start: node.start });
      }
    }
  };
  const reportColumn = (definition: SourceNode, attributes: readonly ColumnAttribute[]): void => {
    const nodes = [...descendants(definition, "ColumnAttribute")];
    for (const [order, attribute] of attributes.entries()) {
      const context = attributeContexts[attribute._tag];
      if (context !== undefined) {
        report(context, expressionNames(nodes[order]!));
      }
    }
  };
  const reportElement = (node: SourceNode, element: TableElement): void => {
    switch (element._tag) {
      case "ColumnDefinition": {
        reportColumn(descendant(node, "ColumnDefinition"), element.attributes);
        break;
      }
      case "Check": {
        report("check", expressionNames(node));
        break;
      }
      case "PrimaryKey":
      case "Unique":
      case "Index": {
        // Bare key parts are occurrences.
        report("index", expressionNames(node, "IndexColumn"));
        break;
      }
      default: {
        break;
      }
    }
  };
  /** Reads every statement, applied or not: a refused one still writes its names. */
  const reportStatement = (statement: Statement, node: SourceNode): void => {
    switch (statement._tag) {
      case "CreateTable": {
        const elements = [...descendants(node, "TableElement")];
        for (const [order, element] of statement.elements.entries()) {
          reportElement(elements[order]!, element);
        }
        break;
      }
      case "CreateIndex": {
        for (const term of descendants(node, "IndexTerm")) {
          report("index", expressionNames(term, "IndexColumn"));
        }
        break;
      }
      case "Delete":
      case "Insert":
      case "Truncate":
      case "Update": {
        // The expressions, the alias and the qualifiers of SET targets: everything but the target
        // and the columns written.
        for (const child of node.children) {
          if (child.kind === "Assignment") {
            report("query", identifiers(child).slice(0, -1));
            report("query", expressionNames(child));
          } else if (!["InsertColumns", "QualifiedName"].includes(child.kind)) {
            report("query", descendants(child, "Identifier"));
          }
        }
        break;
      }
      case "CreateView": {
        // The column list and the query: everything but the view's own name.
        for (const child of node.children) {
          if (child.kind === "Identifier") {
            report("view", [child]);
          } else if (child.kind !== "QualifiedName") {
            report("view", descendants(child, "Identifier"));
          }
        }
        break;
      }
      case "AlterTable": {
        const actionNodes = node.children.filter((child) => child.kind === "AlterTableAction");
        for (const [order, action] of statement.actions.entries()) {
          const actionNode = actionNodes[order]!;
          switch (action._tag) {
            case "AddColumn":
            case "ModifyColumn":
            case "ChangeColumn": {
              reportColumn(descendant(actionNode, "ColumnDefinition"), action.column.attributes);
              break;
            }
            case "AddCheck": {
              report("check", expressionNames(descendant(actionNode, "TableElement")));
              break;
            }
            case "AddIndex":
            case "AddPrimaryKey": {
              const element = descendant(actionNode, "TableElement");
              report("index", expressionNames(element, "IndexColumn"));
              break;
            }
            case "SetDefault": {
              report("default", expressionNames(actionNode));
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
  };

  for (const [index, outer] of sourceMap.entries()) {
    const statement = statements[index]!;
    const node = own(outer);
    reportStatement(statement, node);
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
        // Index Outline only; the target and bare terms are occurrences, never references (ADR
        // 0018 Decision 2), read only from an unfailed statement. The target key is the
        // statement-time one: replay refuses a target declared later.
        symbols.push({
          children: [],
          kind: "index",
          name: statement.name,
          range: span(outer),
          selection: span(identifiers(node)[0]!),
        });
        if (!failed.has(index)) {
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
              // Bare terms only: a functional term's names are unresolved. A bare term is also a proven completion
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
      case "Delete":
      case "Insert":
      case "Truncate":
      case "Update": {
        // Nothing to outline: the target and the written columns are references.
        if (!failed.has(index)) {
          dataStatement(statement, node, index);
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
        if (failed.has(index)) {
          break;
        }
        // Views enter the relation lifetimes, so view FROM references resolve through them and
        // DROP VIEW, DROP DATABASE and applicable RENAME pairs move them. The declaration is
        // base-only: views have no subjects.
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
        const found = failed.has(index)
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
          // select it.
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
        // outline nothing.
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
              declareColumn(found.relation, statement, element.name, span(nameNode), index, true);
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
        if (failed.has(index)) {
          break;
        }
        const targets = node.children.filter((child) => child.kind === "QualifiedName");
        // An external placeholder — a relation another document declares that an ALTER changed
        // here — is never a rename source: renaming it would manufacture a managed destination
        // subject for a relation this document does not own.
        const externalSource = statement.renames.some((pair) => {
          const source = names.relations.live(relationKey(pair.from.database, pair.from.name));
          return source !== undefined && source.external;
        });
        // Pairs apply left to right and atomically; a refused or invalid rename changes nothing.
        const applied = externalSource ? undefined : names.renameTable(statement.renames, index);
        if (applied === undefined) {
          // Typically another document declares a source. Each source that no earlier pair of the
          // statement produces stays an occurrence, keyed as DROP TABLE keys its targets.
          const produced = new Set<string>();
          for (const [order, { from, to }] of statement.renames.entries()) {
            const written = relationKey(from.database, from.name);
            const found = names.relations.live(written);
            if (!produced.has(written) && (found !== undefined || !externalKeys.has(written))) {
              occur(
                finalToken(targets[order * 2]!),
                names.relationKeyOf(found, from.database, from.name),
              );
            }
            produced.add(relationKey(to.database, to.name));
          }
          break;
        }
        // Each destination declares the name its pair created, with the relation's surviving
        // column lifetimes and final identity; the ended source lifetimes keep their earlier
        // declarations, without subjects. A view relation's destination reads as a base-only view
        // declaration, never with a table subject.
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
          // The destination is the declaration above.
          occur(
            finalToken(targets[order * 2]!),
            names.relationKeyOf(pair.source, from.database, from.name),
          );
        }
        break;
      }
      case "DropTable": {
        if (failed.has(index)) {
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
        if (failed.has(index)) {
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
        if (failed.has(index)) {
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
        // A statement the selected replay mode did not apply changes nothing — atomically, all
        // actions or none. ALTER outlines nothing.
        if (failed.has(index)) {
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
        // the statement changes, keyed exactly as the declarations build theirs, and a completion
        // site.
        const token = finalToken(target);
        occur(token, key);
        site(token, index, "table", () => databaseScope(database), target.start === token.start);
        // The scope the target relation's columns are read in at the proven completion sites: the
        // relation's own lifetime-aware scope when this document resolves it, plain otherwise, so
        // another document's columns still match through equal opaque keys.
        const targetColumnScope: Key =
          found === undefined
            ? () => relationKey(database, name)
            : names.relationScope(found.relation);
        // MySQL reads every target column in the table as it is before the statement: all targets
        // resolve, then all dropped and replaced names end, before any action declares one, so a
        // statement can swap names or add a column under a name it frees.
        const targetKeys = statement.actions.map((action) => {
          const column = targetOf(action);
          return column === undefined
            ? undefined
            : names.columnKey(found, database, name, column, index);
        });
        for (const action of statement.actions) {
          const released = releasedColumn(action);
          if (found !== undefined && released !== undefined) {
            names.endColumn(found.relation, released, index);
          }
        }
        // An added or new name declares into the target relation: managed, with its subject; the
        // external placeholder of a context-declared relation, with plain keys and no subject;
        // nowhere declared, no declaration at all. A column already live is not declared twice.
        const addColumn = (column: string, node: SourceNode): void => {
          if (found !== undefined && !found.relation.columns.live(column)) {
            declareColumn(found.relation, { database, name }, column, span(node), index, managed);
          }
        };
        for (const [order, action] of statement.actions.entries()) {
          const actionNode = actionNodes[order]!;
          const direct = identifiers(actionNode);
          /** The name token of the action's column definition. */
          const defined = () =>
            identifiers(
              actionNode.children.find((child) => child.kind === "ColumnDefinition")!,
            )[0]!;
          // AFTER names one column of the resulting table; FIRST and no position name none.
          const after = (position: ColumnPosition | undefined): void => {
            if (position !== undefined && "after" in position) {
              columnOccurrence(direct.at(-1)!, found, database, name, index);
            }
          };
          switch (action._tag) {
            case "AddColumn": {
              addColumn(action.column.name, defined());
              after(action.position);
              break;
            }
            case "ModifyColumn": {
              occur(defined(), targetKeys[order]!);
              after(action.position);
              break;
            }
            case "ChangeColumn": {
              occur(direct[0]!, targetKeys[order]!);
              if (releasedColumn(action) === undefined) {
                occur(defined(), targetKeys[order]!);
              } else {
                addColumn(action.column.name, defined());
              }
              after(action.position);
              break;
            }
            case "RenameColumn": {
              occur(direct[0]!, targetKeys[order]!);
              addColumn(action.target, direct[1]!);
              break;
            }
            case "DropColumn": {
              occur(direct[0]!, targetKeys[order]!);
              break;
            }
            case "SetDefault":
            case "DropDefault": {
              occur(direct[0]!, targetKeys[order]!);
              // The site sees the columns as they are before the statement.
              site(direct[0]!, index - 1, "column", targetColumnScope);
              break;
            }
            case "AddPrimaryKey":
            case "AddIndex": {
              // Bare key-part columns are occurrences in the target relation (IndexColumn role);
              // prefix lengths, orders, functional parts and the index name are never part of the
              // span. ADD PRIMARY KEY local columns are a proven completion site in the target's
              // scope; ADD INDEX keeps occurrences only, with no completion site.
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
            // Index and constraint names are not renamable, and the names inside a CHECK are
            // expression names: these actions declare and use nothing.
            case "AddCheck":
            case "DefaultCharset":
            case "DropCheck":
            case "DropConstraint":
            case "DropForeignKey":
            case "DropIndex":
            case "DropPrimaryKey":
            case "RenameIndex": {
              break;
            }
            default: {
              action satisfies never;
            }
          }
        }
        break;
      }
      default: {
        // ALTER DATABASE and DECLARE EXTERNAL TABLE declare, reference and outline nothing.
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
 * requires to be followed by a column list — again in both statement shapes — then the ALTER
 * TABLE target, which needs an action, and `ALTER COLUMN c`, which needs a default change.
 */
const wordTails = [
  ...closers,
  " (uncutsql_column));",
  " (uncutsql_column);",
  " DROP PRIMARY KEY;",
  " DROP DEFAULT;",
];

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
 * The invocation-local parse frame of one `complete` call. A fresh map per
 * invocation, keyed by the exact input text, caches the parse result — Success AND Failure — so
 * an identical text parses once however many probes request it. Nothing else is cached: no
 * Walked, analysis, declaration or lifetime closure, and no entry survives the invocation — no
 * module, service, document or version cache. `analyze` keeps the module-level `parse`, which
 * never reads this map.
 */
const completionRun = () => {
  const cache = new Map<string, ReturnType<typeof parse>>();
  const run = {
    parse: (text: string): ReturnType<typeof parse> => {
      const cached = cache.get(text);
      if (cached !== undefined) {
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
      // An ended lifetime shares the candidate of a running one of the same name.
      const running =
        item.endedAt() === undefined || item.fields.kind === undefined
          ? undefined
          : walked.declared.find(
              (other) =>
                other.endedAt() === undefined &&
                other.fields.kind === item.fields.kind &&
                other.fields.nameKey === item.fields.nameKey &&
                (other.liveScope ?? other.scope)?.() === (item.liveScope ?? item.scope)?.(),
            );
      const { document, ...selection } = original;
      return [
        {
          ...completionDeclaration(item),
          ...(running === undefined ? {} : { key: running.key() }),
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
 * The offset just past the `;` that ends the statement at `offset`, or `source.length`. A `;` in
 * a comment, string or quoted identifier does not end it, and an unterminated or rejected block
 * comment reads to the end.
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
 * Whether a statement starts with ALTER, DROP or RENAME, so completion needs the full-document
 * probe. It reads leading words, which also works on sources that do not parse. A text without
 * any of the three words, in any case, has none and is not scanned; a word in a comment, string or
 * quoted name is not a statement start.
 */
const hasScopeChangingStatement = (source: string): boolean => {
  if (!/ALTER|DROP|RENAME/i.test(source)) {
    return false;
  }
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
 * The completion with the statements around the probed one; `undefined` when no variant parses
 * or the first parseable one has no site. The context documents and the repaired one walk as one
 * script, so context declarations keep their document indexes.
 */
const inDocument = (
  source: string,
  offset: number,
  boundary: number,
  head: string,
  tail: string,
  preceding: ReturnType<typeof precedingOf> | undefined,
  run: ReturnType<typeof completionRun>,
  externals: SchemaContext["externals"],
): Omit<SchemaCompletion, "span"> | undefined => {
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
      externals,
    );
    if (walked.parseFailure !== undefined) {
      continue;
    }
    const resumed = boundary + repaired.length;
    return completionAt(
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
    );
  }
  return undefined;
};

/**
 * Completes the statement with a placeholder name and reads the site the walk reports for it.
 * `context.externals` seed the replay of the walk over the context documents and the current one.
 */
const complete = (
  source: string,
  offset: number,
  context?: SchemaContext,
): SchemaCompletion | undefined => {
  if (!Number.isInteger(offset) || offset < 0 || offset > source.length) {
    return undefined;
  }
  // One fresh invocation-local parse frame per call, threaded through every probe
  // below; it caches parse results only, never walks or analyses.
  const run = completionRun();
  const start = prefixStart(source, offset);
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
      // The document probe runs with a context, with an ALTER TABLE that already holds an action
      // before the completed one, or with another statement that starts with ALTER, DROP or RENAME.
      // That statement is searched in the text around the completed one, which is cut out of the
      // search; the scan itself is syntax-aware, so keywords in strings and comments select nothing.
      // Otherwise the repaired statement alone holds all that resolves here.
      const parsedProbe = run.parse(text);
      const probedStatement =
        parsedProbe._tag === "Success" ? parsedProbe.success.value.at(-1) : undefined;
      const earlierAction =
        probedStatement?._tag === "AlterTable" && probedStatement.actions.length > 1;
      const around = source.slice(0, boundary) + source.slice(statementEnd(source, offset));
      if (!preceding && !earlierAction && !hasScopeChangingStatement(around)) {
        return { ...alone, span: { end: offset, start } };
      }
      const found = inDocument(
        source,
        offset,
        boundary,
        head,
        tail,
        preceding,
        run,
        context?.externals,
      );
      return { ...(found ?? alone), span: { end: offset, start } };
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
 * The relation and database names an ambiguity diagnostic disproves the uniqueness of, read from
 * its statement, not from `diagnostic.table`, which can name a view or database instead.
 * `undefined` when it cannot be mapped; the caller then refuses every placeholder.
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
    case "Delete":
    case "Insert":
    case "Truncate":
    case "Update":
      return {
        databases: qualifier(found.table.database),
        relations: [relation(found.table.database, found.table.name)],
      };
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
 * The outcome of the replay of the context documents and `current`, seeded with the context's
 * externals.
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
  const result = Effect.runSync(
    Effect.result(seededReplay(combineDocuments(all), context.externals)),
  );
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
 * The MySQL language service: `analyze`, the direct `complete` and `name`. Synchronous and total:
 * none throws.
 */
export const languageService: LanguageService<readonly Statement[]> = {
  analyze: (source, context) => {
    let ast: readonly Statement[] | undefined;
    try {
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
          Effect.runSync(Effect.result(seededReplay(statements, context.externals))),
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
  name: readName,
};
