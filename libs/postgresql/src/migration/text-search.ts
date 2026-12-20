// Text search objects in a migration (ADR 0073 Decisions 2.5 and 7). A parser or template is created
// after its functions, a dictionary after its template, a configuration with its mappings after its
// parser and dictionaries; drops go in reverse, after the stored expressions that name them.
// PostgreSQL changes in place the options of a dictionary (`ALTER TEXT SEARCH DICTIONARY`), the
// mappings of a configuration (`ADD`, `ALTER` and `DROP MAPPING`) and the owner of either. Any other
// change is a drop and a create, which drops and creates what is built on the object too: the
// dictionaries of a template, the configurations of a parser, and the configurations whose mappings
// name a dictionary that goes.

import { schemaValueEqual, textSearchKey } from "@uncutsql/core";
import type { DatabaseTextSearchObject } from "@uncutsql/core";

import type { QualifiedName } from "../codecs/create-table/clauses.ts";
import type { CreateTextSearch } from "../codecs/text-search.ts";
import { ownerOption } from "../model/identity.ts";
import {
  configurationMappings,
  configurationParser,
  dictionaryOptions,
  dictionaryTemplate,
  orderTextSearch,
  parserTokenTypes,
  textSearchStatements,
} from "../model/text-search.ts";
import type { TextSearchMapping, TextSearchReference } from "../model/text-search.ts";
import type { MigrationOperation } from "./plan.ts";

const ownerOf = (item: DatabaseTextSearchObject): string | undefined => {
  const owner = item.definition[ownerOption];
  return typeof owner === "string" ? owner : undefined;
};

/** The definition without what `ALTER` changes in place: the owner and the options or mappings. */
const rebuilt = (item: DatabaseTextSearchObject) => {
  const {
    [ownerOption]: _owner,
    "postgresql:mappings": _mappings,
    "postgresql:options": _options,
    ...rest
  } = item.definition as Record<string, unknown>;
  return rest;
};

const sameReference = (left: TextSearchReference, right: TextSearchReference) =>
  left.name === right.name && left.schema === right.schema;

const sameDictionaries = (
  left: readonly TextSearchReference[],
  right: readonly TextSearchReference[],
) => left.length === right.length && left.every((item, at) => sameReference(item, right[at]!));

const target = (item: DatabaseTextSearchObject): QualifiedName => ({
  name: item.identity.name,
  schema: item.identity.schema!,
});

/** The tokens of `wanted` grouped by their dictionaries, in order. */
const grouped = (
  wanted: readonly TextSearchMapping[],
): readonly { dictionaries: readonly TextSearchReference[]; tokens: string[] }[] => {
  const groups: { dictionaries: readonly TextSearchReference[]; tokens: string[] }[] = [];
  for (const mapping of wanted) {
    const found = groups.find((group) =>
      sameDictionaries(group.dictionaries, mapping.dictionaries),
    );
    if (found === undefined) {
      groups.push({ dictionaries: mapping.dictionaries, tokens: [mapping.token] });
    } else {
      found.tokens.push(mapping.token);
    }
  }
  return groups;
};

/**
 * The statements that bring the mappings of `old` to those of `next`, or `undefined` when the
 * mappings cannot be reached in place (a parser whose token order is not known would place an added
 * token last).
 */
const mappingChanges = (
  old: DatabaseTextSearchObject,
  next: DatabaseTextSearchObject,
  ids: ReadonlyMap<string, number> | undefined,
): readonly MigrationOperation[] | undefined => {
  const was = configurationMappings(old) ?? [];
  const wanted = configurationMappings(next) ?? [];
  const wasByToken = new Map(was.map((mapping) => [mapping.token, mapping]));
  const wantedByToken = new Map(wanted.map((mapping) => [mapping.token, mapping]));
  const dropped = was.filter((mapping) => !wantedByToken.has(mapping.token));
  const changed = wanted.filter((mapping) => {
    const before = wasByToken.get(mapping.token);
    return before !== undefined && !sameDictionaries(before.dictionaries, mapping.dictionaries);
  });
  const added = wanted.filter((mapping) => !wasByToken.has(mapping.token));
  if (ids === undefined) {
    // Without token ids PostgreSQL keeps the order of insertion: the kept ones, then the added.
    const order = [...was.filter((mapping) => wantedByToken.has(mapping.token)), ...added].map(
      (mapping) => mapping.token,
    );
    if (order.some((token, at) => token !== wanted[at]?.token)) {
      return undefined;
    }
  }
  const at = target(next);
  return [
    ...(dropped.length
      ? [
          {
            _tag: "AlterTextSearch",
            statement: {
              _tag: "AlterTextSearchMapping",
              action: "drop",
              ...at,
              tokens: dropped.map((mapping) => mapping.token),
            },
          } satisfies MigrationOperation,
        ]
      : []),
    ...grouped(changed).map((group): MigrationOperation => ({
      _tag: "AlterTextSearch",
      statement: {
        _tag: "AlterTextSearchMapping",
        action: "alter",
        dictionaries: group.dictionaries,
        ...at,
        tokens: group.tokens,
      },
    })),
    ...grouped(added).map((group): MigrationOperation => ({
      _tag: "AlterTextSearch",
      statement: {
        _tag: "AlterTextSearchMapping",
        action: "add",
        dictionaries: group.dictionaries,
        ...at,
        tokens: group.tokens,
      },
    })),
  ];
};

/**
 * The `ALTER TEXT SEARCH DICTIONARY` that brings the options of `old` to those of `next`: `AlterTSDictionary`
 * removes the first option of a name and appends the new one, so what follows the common start is
 * removed (a name without value) and set again.
 */
const optionChanges = (
  old: DatabaseTextSearchObject,
  next: DatabaseTextSearchObject,
): readonly MigrationOperation[] => {
  const was = dictionaryOptions(old) ?? [];
  const wanted = dictionaryOptions(next) ?? [];
  let common = 0;
  while (
    common < was.length &&
    common < wanted.length &&
    was[common]!.name === wanted[common]!.name &&
    schemaValueEqual(was[common]!.value as never, wanted[common]!.value as never)
  ) {
    common += 1;
  }
  const setAgain = new Set(wanted.slice(common).map((option) => option.name));
  const options = [
    ...was
      .slice(common)
      .filter((option) => !setAgain.has(option.name))
      .map((option) => ({ name: option.name })),
    ...wanted.slice(common).map((option) => ({
      name: option.name,
      value:
        typeof option.value === "string"
          ? ({ kind: "string", text: option.value } as const)
          : ({ kind: "number", text: (option.value as { number: string }).number } as const),
    })),
  ];
  return options.length === 0
    ? []
    : [
        {
          _tag: "AlterTextSearch",
          statement: { _tag: "AlterTextSearchDictionary", ...target(next), options },
        },
      ];
};

/** What a migration does to the text search objects. */
export interface TextSearchOperations {
  /** The objects the after model adds or rebuilds, in dependency order, then the in-place changes. */
  readonly creates: readonly MigrationOperation[];
  /** The objects the before model removes or rebuilds, dropped in reverse dependency order. */
  readonly drops: readonly MigrationOperation[];
  /** The keys of every object dropped, removed or rebuilt. */
  readonly gone: ReadonlySet<string>;
  /** The keys of the configurations and dictionaries among them: the ones a `regconfig` names. */
  readonly named: ReadonlySet<string>;
}

/** The operations of the text search objects of `before` and `after`. */
export const textSearchOperations = ({
  after,
  before,
}: {
  readonly after: readonly DatabaseTextSearchObject[];
  readonly before: readonly DatabaseTextSearchObject[];
}): TextSearchOperations => {
  const beforeMap = new Map(before.map((item) => [textSearchKey(item), item]));
  const afterMap = new Map(after.map((item) => [textSearchKey(item), item]));
  const afterObjects = afterMap;
  const gone = new Set([...beforeMap.keys()].filter((key) => !afterMap.has(key)));
  const rebuild = new Set<string>();
  for (const [key, now] of afterMap) {
    const old = beforeMap.get(key);
    if (old !== undefined && !schemaValueEqual(rebuilt(old) as never, rebuilt(now) as never)) {
      rebuild.add(key);
    }
  }
  const idsOf = (item: DatabaseTextSearchObject) => {
    const parser = configurationParser(item);
    return parser === undefined ? undefined : parserTokenTypes(parser, afterObjects);
  };
  // What is built on an object that goes goes with it; a mapping that cannot be reached in place
  // is a rebuild too.
  for (let size = -1; size !== gone.size + rebuild.size;) {
    size = gone.size + rebuild.size;
    const leaving = new Set([...gone, ...rebuild]);
    for (const [key, old] of beforeMap) {
      if (!afterMap.has(key) || rebuild.has(key)) {
        continue;
      }
      const now = afterMap.get(key)!;
      const uses =
        old.kind === "dictionary"
          ? [dictionaryTemplate(old)].flatMap((template) =>
              template === undefined
                ? []
                : [textSearchKey({ identity: template, kind: "template" })],
            )
          : old.kind === "configuration"
            ? [
                ...[configurationParser(old)].flatMap((parser) =>
                  parser === undefined ? [] : [textSearchKey({ identity: parser, kind: "parser" })],
                ),
                ...(configurationMappings(old) ?? []).flatMap((mapping) =>
                  mapping.dictionaries.map((dictionary) =>
                    textSearchKey({ identity: dictionary, kind: "dictionary" }),
                  ),
                ),
              ]
            : [];
      if (
        uses.some((used) => leaving.has(used)) ||
        (old.kind === "configuration" && mappingChanges(old, now, idsOf(now)) === undefined)
      ) {
        rebuild.add(key);
      }
    }
  }
  const rebuilding = new Set([...gone, ...rebuild]);
  const wanted = (key: string) => rebuilding.has(key) || !beforeMap.has(key);

  const drops = orderTextSearch(before.filter((item) => rebuilding.has(textSearchKey(item))))
    .toReversed()
    .map((item): MigrationOperation => ({
      _tag: "DropTextSearch",
      kind: item.kind,
      name: item.identity.name,
      schema: item.identity.schema!,
    }));
  const creates: MigrationOperation[] = orderTextSearch(
    after.filter((item) => wanted(textSearchKey(item))),
  ).flatMap((item) => {
    const written = textSearchStatements([item]);
    return "statements" in written
      ? written.statements.map((statement): MigrationOperation =>
          statement._tag.startsWith("CreateTextSearch")
            ? { _tag: "CreateTextSearch", definition: statement as CreateTextSearch }
            : { _tag: "AlterTextSearch", statement: statement as never },
        )
      : [];
  });
  for (const item of orderTextSearch(after)) {
    const key = textSearchKey(item);
    const old = beforeMap.get(key);
    if (old === undefined || rebuilding.has(key)) {
      continue;
    }
    if (item.kind === "dictionary") {
      creates.push(...optionChanges(old, item));
    } else if (item.kind === "configuration") {
      creates.push(...(mappingChanges(old, item, idsOf(item)) ?? []));
    }
    if (ownerOf(old) !== ownerOf(item)) {
      creates.push({
        _tag: "AlterTextSearch",
        statement: {
          _tag: "AlterTextSearchOwner",
          kind: item.kind as "configuration" | "dictionary",
          ...target(item),
          role: ownerOf(item) ?? "CURRENT_USER",
        },
      });
    }
  }
  return {
    creates,
    drops,
    gone: rebuilding,
    named: new Set(
      [...rebuilding].filter((key) => {
        const item = beforeMap.get(key) ?? afterMap.get(key);
        return item?.kind === "configuration" || item?.kind === "dictionary";
      }),
    ),
  };
};
