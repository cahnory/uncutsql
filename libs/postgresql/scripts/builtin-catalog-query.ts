// The queries that read PostgreSQL 18.7's `pg_catalog` into the rows of the generated module
// `src/model/builtin-catalog.ts`, shared by the generator and the native test that asserts the
// module equals the catalog. Every row is text fields, in the order the module documents; a field
// that holds a list joins it with a space (or a comma for argument names), and an absent type is
// the empty string.
import type pg from "pg";

/** The `typname` of an oid, empty for 0. */
const typeName = (column: string): string =>
  `COALESCE((SELECT inner_type.typname::text FROM pg_type inner_type WHERE inner_type.oid = ${column}), '')`;

/** The `typname`s of an oid array, joined with a space. */
const typeNames = (column: string): string =>
  `COALESCE((SELECT string_agg(typname::text, ' ' ORDER BY ord) FROM unnest(${column}::oid[])
    WITH ORDINALITY u(o, ord) JOIN pg_type ON pg_type.oid = u.o), '')`;

/** The objects of `pg_catalog` and the languages whose access list is not their kind's default. */
const initialPrivilegesQuery = `
  SELECT o.kind, o.name, o."argTypes",
    (SELECT string_agg(
        CASE a.grantee WHEN o.owner THEN '' WHEN 0 THEN 'public' ELSE pg_get_userbyid(a.grantee)::text END
          || '=' || a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END,
        ' ' ORDER BY a.grantee <> o.owner, a.grantee <> 0, pg_get_userbyid(a.grantee)::text COLLATE "C",
          a.privilege_type COLLATE "C")
      FROM aclexplode(o.acl) a) AS items
  FROM (
    SELECT 'FUNCTION' AS kind, proname::text AS name, ${typeNames("proargtypes")} AS "argTypes",
      proacl AS acl, proowner AS owner, 'f'::"char" AS code
    FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace
    UNION ALL
    SELECT 'TYPE', typname::text, '', typacl, typowner, 'T' FROM pg_type
    WHERE typnamespace = 'pg_catalog'::regnamespace
    UNION ALL
    SELECT 'LANGUAGE', lanname::text, '', lanacl, lanowner, 'l' FROM pg_language
  ) o
  WHERE o.acl IS NOT NULL
    AND NOT (o.acl @> acldefault(o.code, o.owner) AND acldefault(o.code, o.owner) @> o.acl)`;

const queries = {
  accessMethods: `
    SELECT amname::text AS name,
      CASE amtype WHEN 'i' THEN 'index' WHEN 't' THEN 'table' END AS type,
      amhandler::regproc::text AS handler
    FROM pg_am`,
  casts: `
    SELECT ${typeName("castsource")} AS source, ${typeName("casttarget")} AS target,
      castcontext::text AS context, castmethod::text AS method
    FROM pg_cast`,
  conversions: `
    SELECT conname::text AS name, connamespace::regnamespace::text AS namespace,
      pg_encoding_to_char(conforencoding) AS "from", pg_encoding_to_char(contoencoding) AS "to",
      conproc::regproc::text AS "function", CASE WHEN condefault THEN '1' ELSE '0' END AS "default"
    FROM pg_conversion`,
  encodings: `
    SELECT pg_encoding_to_char(i)::text AS name FROM generate_series(0, 63) AS i
    WHERE pg_encoding_to_char(i) <> ''`,
  functions: `
    SELECT proname::text AS name, prokind::text AS kind,
      ${typeNames("proargtypes")} AS "argTypes",
      ${typeNames("proallargtypes")} AS "allArgTypes",
      COALESCE(array_to_string(proargmodes, ''), '') AS modes,
      COALESCE(array_to_string(proargnames, ','), '') AS "argNames",
      ${typeName("provariadic")} AS variadic,
      pronargdefaults::text AS defaults, ${typeName("prorettype")} AS result,
      CASE WHEN proretset THEN '1' ELSE '0' END AS "setReturning", provolatile::text AS volatility
    FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace`,
  initialPrivileges: initialPrivilegesQuery,
  internals: `
    SELECT DISTINCT prosrc::text AS name FROM pg_proc
    WHERE prolang = (SELECT oid FROM pg_language WHERE lanname = 'internal')`,
  languages: `
    SELECT lanname::text AS name, CASE WHEN lanpltrusted THEN '1' ELSE '0' END AS trusted
    FROM pg_language
    WHERE NOT EXISTS (SELECT 1 FROM pg_depend WHERE classid = 'pg_language'::regclass
      AND objid = pg_language.oid AND deptype = 'e')`,
  operatorFamilies: `
    SELECT opfname::text AS name, (SELECT amname::text FROM pg_am WHERE pg_am.oid = opfmethod) AS method
    FROM pg_opfamily WHERE opfnamespace = 'pg_catalog'::regnamespace`,
  operators: `
    SELECT oprname::text AS name, ${typeName("oprleft")} AS "left",
      ${typeName("oprright")} AS "right", ${typeName("oprresult")} AS result
    FROM pg_operator WHERE oprnamespace = 'pg_catalog'::regnamespace`,
  roles: `
    SELECT rolname::text AS name FROM pg_authid WHERE rolname ~ '^pg_'`,
  settings: `
    SELECT name::text AS name, context::text AS context FROM pg_settings WHERE name NOT LIKE '%.%'`,
  textSearchConfigurations: `
    SELECT cfgname::text AS name, (SELECT prsname::text FROM pg_ts_parser WHERE pg_ts_parser.oid = cfgparser) AS parser
    FROM pg_ts_config WHERE cfgnamespace = 'pg_catalog'::regnamespace`,
  textSearchDictionaries: `
    SELECT dictname::text AS name, (SELECT tmplname::text FROM pg_ts_template WHERE pg_ts_template.oid = dicttemplate) AS template,
      dictinitoption::text AS options
    FROM pg_ts_dict WHERE dictnamespace = 'pg_catalog'::regnamespace`,
  textSearchMappings: `
    SELECT cfg.cfgname::text AS configuration, tt.alias::text AS token, map.mapseqno::text AS sequence,
      dict.dictname::text AS dictionary
    FROM pg_ts_config_map map
      JOIN pg_ts_config cfg ON cfg.oid = map.mapcfg
      JOIN pg_ts_dict dict ON dict.oid = map.mapdict
      JOIN LATERAL ts_token_type(cfg.cfgparser) tt ON tt.tokid = map.maptokentype
    WHERE cfg.cfgnamespace = 'pg_catalog'::regnamespace`,
  textSearchParsers: `
    SELECT prsname::text AS name, prsstart::regproc::text AS start, prstoken::regproc::text AS gettoken,
      prsend::regproc::text AS "end",
      CASE WHEN prsheadline = 0 THEN NULL ELSE prsheadline::regproc::text END AS headline,
      prslextype::regproc::text AS lextypes
    FROM pg_ts_parser WHERE prsnamespace = 'pg_catalog'::regnamespace`,
  textSearchTemplates: `
    SELECT tmplname::text AS name,
      CASE WHEN tmplinit = 0 THEN NULL ELSE tmplinit::regproc::text END AS init,
      tmpllexize::regproc::text AS lexize
    FROM pg_ts_template WHERE tmplnamespace = 'pg_catalog'::regnamespace`,
  textSearchTokenTypes: `
    SELECT tokid::text AS id, alias::text AS alias FROM ts_token_type('default')`,
  types: `
    SELECT typname::text AS name, typcategory::text AS category,
      CASE WHEN typispreferred THEN '1' ELSE '0' END AS preferred,
      ${typeName("pg_type.typelem")} AS element, ${typeName("pg_type.typarray")} AS "array",
      typtype::text AS "typtype", CASE WHEN typcollation <> 0 THEN '1' ELSE '0' END AS collatable,
      typlen::text AS typlen, CASE WHEN typbyval THEN '1' ELSE '0' END AS typbyval,
      typalign::text AS typalign
    FROM pg_type WHERE typnamespace = 'pg_catalog'::regnamespace`,
} as const;

export type CatalogTable = keyof typeof queries;

export const catalogTables = Object.keys(queries) as readonly CatalogTable[];

/** Where a table's rows are sorted, so the module is deterministic. */
const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** The rows of a table as tab-separated lines, sorted by code point. */
export const readCatalogRows = async (
  client: pg.Client,
  table: CatalogTable,
): Promise<readonly string[]> => {
  const { rows } = await client.query<Record<string, string>>(queries[table]);
  return rows.map((row) => Object.values(row).join("\t")).toSorted(compare);
};

const header = `/*
 * Generated from PostgreSQL 18.7's \`pg_catalog\`: do not edit. Regenerate as DEVELOPMENT.md says.
 * One string array per table, a row per line, tab-separated fields; \`builtin-catalog.ts\` documents
 * their order and decodes them lazily. A native test asserts that the rows equal \`pg_proc\`,
 * \`pg_operator\`, \`pg_cast\`, \`pg_settings\`, \`pg_type\`, \`pg_language\`, \`pg_am\`,
 * \`pg_conversion\`, the access lists that are not their kind's default, the encoding names,
 * \`pg_ts_parser\`, \`pg_ts_template\`, \`pg_ts_dict\`, \`pg_ts_config\`, \`pg_ts_config_map\` and
 * \`ts_token_type('default')\`.
 */
`;

/** The text of `src/model/builtin-catalog-data.ts`, from the catalog `client` is connected to. */
export const renderCatalogModule = async (client: pg.Client): Promise<string> => {
  const parts: string[] = [header];
  for (const table of catalogTables) {
    const lines = (await readCatalogRows(client, table))
      .map((row) => `  ${JSON.stringify(row)},`)
      .join("\n");
    parts.push(`export const ${table}Rows: readonly string[] = [\n${lines}\n];\n`);
  }
  return parts.join("\n");
};
