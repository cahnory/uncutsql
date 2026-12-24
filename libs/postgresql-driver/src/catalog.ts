// Catalog fingerprint (ADR 0004, "Live introspection", item 2): the query set of the dialect's
// native catalog snapshot, as runtime code, extended so that it covers what the canonical model
// drops (expressions, view definitions, every constraint name including server-named NOT NULL)
// while equal schemas give equal fingerprints. Object identifiers are never read.
import { Effect } from "effect";

import type { PostgresSession } from "./connection.ts";
import { PostgresExecutionError } from "./error.ts";
import {
  catalogExtension,
  catalogQuery,
  defaultPrivilegeQuery,
  description,
  driverTables,
  extensionComment,
  heldDefaultPrivilegeRows,
  heldMappings,
  heldNames,
  heldPairs,
  heldPrivilegeRows,
  heldTypeTexts,
  historySchema,
  identityOwned,
  literal,
  managedNamespace,
  namespaceComment,
  namespaceOwnerRole,
  notExtensionOwned,
  notExtensionRelation,
  notHistory,
  ownerRole,
  privilegeItems,
  privilegeQuery,
  securityLabelQuery,
  tablespaceName,
} from "./inspect.ts";
import type { HeldTypeTexts } from "./inspect.ts";
import type { Scope } from "./scope.ts";

const queries = (full: Scope, texts: HeldTypeTexts, { namespaces: scope, objects } = full) => ({
  // ADR 0073 Decision 2.1: user access methods (neither built in nor owned by an extension) with
  // their kind and handler as `schema.name`.
  accessMethods: `
    SELECT am.amname AS name, am.amtype AS kind,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = am.amhandler::oid) AS handler
    FROM pg_am am
    WHERE am.oid >= 16384 AND ${notExtensionOwned("pg_am", "am.oid")}
      AND ${heldNames(objects, "accessMethods", "am.amname")}
    ORDER BY 1`,
  // ADR 0073 Decision 2.1: user casts (OID 16384 and above, not extension members): the types, the
  // function as `schema.name` (NULL without), the method and the context.
  casts: `
    SELECT format_type(c.castsource, NULL) AS source, format_type(c.casttarget, NULL) AS target,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = c.castfunc) AS function,
      c.castmethod::text AS method, c.castcontext::text AS context
    FROM pg_cast c
    WHERE c.oid >= 16384 AND ${notExtensionOwned("pg_cast", "c.oid")}
      AND ${heldPairs(texts.casts, "format_type(c.castsource, NULL)", "format_type(c.casttarget, NULL)")}
      -- The cast of a range type to its multirange type belongs to the range (internal dependency).
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_cast'::regclass AND d.objid = c.oid AND d.deptype = 'i')
    ORDER BY format_type(c.castsource, NULL) COLLATE "C", format_type(c.casttarget, NULL) COLLATE "C"`,
  columns: `
    SELECT n.nspname AS schema, c.relname AS relation,
      -- Ordinal, not attnum: a table with a dropped column equals a fresh one.
      row_number() OVER (PARTITION BY a.attrelid ORDER BY a.attnum)::integer AS position,
      a.attname AS name,
      format_type(a.atttypid, a.atttypmod) AS type, a.attndims AS dimensions,
      a.attnotnull AS "notNull", a.attidentity AS identity, a.attgenerated AS generated,
      CASE WHEN a.attcollation = 0 THEN NULL
        ELSE quote_ident(cn.nspname) || '.' || quote_ident(co.collname) END AS collation,
      pg_get_expr(d.adbin, d.adrelid) AS "default"
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_collation co ON co.oid = a.attcollation
    LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY 1, 2, 3`,
  // ADR 0029 Decision 4: one row per managed comment, without OIDs. `sub` is the column,
  // constraint, trigger or function signature. Default comments have no row.
  comments: `
    SELECT * FROM (
      SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view'
          WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' WHEN 'i' THEN 'index'
          WHEN 'f' THEN 'foreign table'
          ELSE 'relation' END AS kind,
        n.nspname::text AS schema, c.relname::text AS name, NULL::text AS sub,
        ${description("pg_class", "c.oid")} AS comment
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}
        AND NOT EXISTS (SELECT 1 FROM pg_index x JOIN pg_class t ON t.oid = x.indrelid
          WHERE x.indexrelid = c.oid AND n.nspname = '${historySchema}'
            AND t.relname IN ${driverTables})
      UNION ALL
      SELECT 'column', n.nspname, c.relname, a.attname,
        ${description("pg_class", "c.oid", "a.attnum")}
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}
      UNION ALL
      SELECT 'constraint', n.nspname, c.relname, con.conname,
        ${description("pg_constraint", "con.oid")}
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}
      UNION ALL
      SELECT 'trigger', n.nspname, c.relname, t.tgname, ${description("pg_trigger", "t.oid")}
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}
      UNION ALL
      SELECT 'function', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
        ${description("pg_proc", "p.oid")}
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_proc", "p.oid")}
      UNION ALL
      SELECT 'statistics', n.nspname, s.stxname, NULL, ${description("pg_statistic_ext", "s.oid")}
      FROM pg_statistic_ext s
      JOIN pg_namespace n ON n.oid = s.stxnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_statistic_ext", "s.oid")}
      UNION ALL
      SELECT 'conversion', n.nspname, co.conname, NULL, ${description("pg_conversion", "co.oid")}
      FROM pg_conversion co
      JOIN pg_namespace n ON n.oid = co.connamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_conversion", "co.oid")}
      UNION ALL
      SELECT 'operator', n.nspname, o.oprname,
        concat_ws(',', COALESCE(format_type(NULLIF(o.oprleft, 0), NULL), 'NONE'),
          format_type(o.oprright, NULL)),
        ${description("pg_operator", "o.oid")}
      FROM pg_operator o
      JOIN pg_namespace n ON n.oid = o.oprnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_operator", "o.oid")}
      UNION ALL
      SELECT 'text search parser', n.nspname, o.prsname, NULL, ${description("pg_ts_parser", "o.oid")}
      FROM pg_ts_parser o
      JOIN pg_namespace n ON n.oid = o.prsnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_parser", "o.oid")}
      UNION ALL
      SELECT 'text search template', n.nspname, o.tmplname, NULL, ${description("pg_ts_template", "o.oid")}
      FROM pg_ts_template o
      JOIN pg_namespace n ON n.oid = o.tmplnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_template", "o.oid")}
      UNION ALL
      SELECT 'text search dictionary', n.nspname, o.dictname, NULL, ${description("pg_ts_dict", "o.oid")}
      FROM pg_ts_dict o
      JOIN pg_namespace n ON n.oid = o.dictnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_dict", "o.oid")}
      UNION ALL
      SELECT 'text search configuration', n.nspname, o.cfgname, NULL, ${description("pg_ts_config", "o.oid")}
      FROM pg_ts_config o
      JOIN pg_namespace n ON n.oid = o.cfgnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_config", "o.oid")}
      UNION ALL
      SELECT 'access method', NULL::text, am.amname, NULL, ${description("pg_am", "am.oid")}
      FROM pg_am am
      WHERE am.oid >= 16384 AND ${notExtensionOwned("pg_am", "am.oid")}
        AND ${heldNames(objects, "accessMethods", "am.amname")}
      UNION ALL
      SELECT 'cast', NULL::text, format_type(c.castsource, NULL), format_type(c.casttarget, NULL),
        ${description("pg_cast", "c.oid")}
      FROM pg_cast c
      WHERE c.oid >= 16384 AND ${notExtensionOwned("pg_cast", "c.oid")}
        AND ${heldPairs(texts.casts, "format_type(c.castsource, NULL)", "format_type(c.casttarget, NULL)")}
      UNION ALL
      SELECT 'foreign data wrapper', NULL::text, w.fdwname, NULL,
        ${description("pg_foreign_data_wrapper", "w.oid")}
      FROM pg_foreign_data_wrapper w
      WHERE ${notExtensionOwned("pg_foreign_data_wrapper", "w.oid")}
        AND ${heldNames(objects, "wrappers", "w.fdwname")}
      UNION ALL
      SELECT 'server', NULL::text, s.srvname, NULL, ${description("pg_foreign_server", "s.oid")}
      FROM pg_foreign_server s
      WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")}
        AND ${heldNames(objects, "servers", "s.srvname")}
      UNION ALL
      SELECT 'transform', NULL::text, format_type(tr.trftype, NULL),
        (SELECT l.lanname FROM pg_language l WHERE l.oid = tr.trflang),
        ${description("pg_transform", "tr.oid")}
      FROM pg_transform tr
      WHERE ${notExtensionOwned("pg_transform", "tr.oid")}
        AND ${heldPairs(texts.transforms, "format_type(tr.trftype, NULL)", "(SELECT l.lanname FROM pg_language l WHERE l.oid = tr.trflang)")}
      UNION ALL
      SELECT 'operator family', n.nspname, f.opfname,
        (SELECT am.amname FROM pg_am am WHERE am.oid = f.opfmethod),
        ${description("pg_opfamily", "f.oid")}
      FROM pg_opfamily f
      JOIN pg_namespace n ON n.oid = f.opfnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opfamily", "f.oid")}
      UNION ALL
      SELECT 'operator class', n.nspname, c.opcname,
        (SELECT am.amname FROM pg_am am WHERE am.oid = c.opcmethod),
        ${description("pg_opclass", "c.oid")}
      FROM pg_opclass c
      JOIN pg_namespace n ON n.oid = c.opcnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opclass", "c.oid")}
      UNION ALL
      SELECT 'language', NULL::text, l.lanname, NULL, ${description("pg_language", "l.oid")}
      FROM pg_language l
      WHERE l.oid >= 16384 AND ${notExtensionOwned("pg_language", "l.oid")}
        AND ${heldNames(objects, "languages", "l.lanname")}
      UNION ALL
      SELECT 'type', n.nspname, t.typname, NULL, ${description("pg_type", "t.oid")}
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'e' AND ${managedNamespace("n", scope)}
        AND ${notExtensionOwned("pg_type", "t.oid")}
      UNION ALL
      SELECT 'schema', n.nspname, n.nspname, NULL, ${namespaceComment("n")}
      FROM pg_namespace n
      WHERE ${managedNamespace("n", scope)}
      UNION ALL
      SELECT 'extension', n.nspname, e.extname, NULL, ${extensionComment("e")}
      FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE ${managedNamespace("n", scope)} OR ${catalogExtension("e")}
    ) found
    WHERE comment IS NOT NULL
    ORDER BY kind COLLATE "C", schema COLLATE "C", name COLLATE "C", sub COLLATE "C"`,
  // ADR 0057 Decision 5.10: the texts the canonical model drops from domains and collations are
  // rows of this entry, of the types `dc` (a domain `CHECK`), `dd` (a domain default, named
  // `default`) and `cl` (the properties of a collation, named `properties`, never its version),
  // so that a database without them keeps its fingerprint. `table` is the domain or collation.
  constraints: `
    SELECT * FROM (
      SELECT n.nspname AS schema, c.relname AS "table", con.conname AS name,
        con.contype::text AS type, pg_get_constraintdef(con.oid) AS definition
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}
      UNION ALL
      SELECT n.nspname, t.typname, con.conname, 'dc', pg_get_constraintdef(con.oid)
      FROM pg_constraint con
      JOIN pg_type t ON t.oid = con.contypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE con.contype = 'c' AND ${managedNamespace("n", scope)}
        AND ${notExtensionOwned("pg_type", "t.oid")}
      UNION ALL
      SELECT n.nspname, t.typname, 'default'::name, 'dd', pg_get_expr(t.typdefaultbin, 0)
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'd' AND t.typdefaultbin IS NOT NULL AND ${managedNamespace("n", scope)}
        AND ${notExtensionOwned("pg_type", "t.oid")}
      UNION ALL
      SELECT n.nspname, co.collname, 'properties'::name, 'cl',
        concat_ws(', ', 'provider ' || co.collprovider::text, 'locale ' || co.colllocale,
          'lc_collate ' || co.collcollate, 'lc_ctype ' || co.collctype,
          'deterministic ' || co.collisdeterministic::text, 'rules ' || co.collicurules)
      FROM pg_collation co
      JOIN pg_namespace n ON n.oid = co.collnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_collation", "co.oid")}
    ) found
    ORDER BY 1, 2, 3, 4`,
  // ADR 0073 Decision 2.1: user conversions (managed schemas, not extension members) with the
  // canonical encoding names, the default flag, the function as `schema.name` and the owner unless
  // it is the running role.
  conversions: `
    SELECT n.nspname AS schema, co.conname AS name,
      pg_encoding_to_char(co.conforencoding) AS source,
      pg_encoding_to_char(co.contoencoding) AS destination, co.condefault AS "default",
      (SELECT fn.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace fn ON fn.oid = p.pronamespace WHERE p.oid = co.conproc) AS function,
      ${ownerRole("co.conowner")} AS role
    FROM pg_conversion co
    JOIN pg_namespace n ON n.oid = co.connamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_conversion", "co.oid")}
    ORDER BY 1, 2`,
  // ADR 0028 Decision 5: no OIDs nor `enumsortorder` values, so equal orders compare equal. The
  // labels are one JSON array in sort order, empty for an empty enum.
  // One row per entry of `pg_default_acl` the scope reads, its items as one sorted text.
  defaultPrivileges: defaultPrivilegeQuery(full),
  enums: `
    SELECT n.nspname AS schema, t.typname AS name,
      COALESCE(json_agg(e.enumlabel ORDER BY e.enumsortorder) FILTER (WHERE e.oid IS NOT NULL),
        '[]'::json)::text AS labels
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE t.typtype = 'e' AND ${managedNamespace("n", scope)}
      AND ${notExtensionOwned("pg_type", "t.oid")}
    GROUP BY n.nspname, t.typname
    ORDER BY 1, 2`,
  // ADR 0026 Decision 6: the extensions of managed namespaces, and `plpgsql` (ADR 0061 Decision
  // 13.4). Their members are not read.
  extensions: `
    SELECT e.extname AS name, n.nspname AS schema, e.extversion AS version
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE ${managedNamespace("n", scope)} OR ${catalogExtension("e")}
    ORDER BY e.extname`,
  // ADR 0073 Decisions 2.1 and 8: the wrappers, servers and user mappings that no extension owns,
  // as rows of a kind. A wrapper's detail is its handler, validator and options (sorted), a server's
  // its wrapper, type, version and options, a mapping's its options, `name` the server and role;
  // `pg_user_mappings` hides the options of a mapping from a role that is neither a superuser nor
  // the server's owner nor the mapping's own role.
  foreignData: `
    SELECT 'wrapper' AS kind, w.fdwname AS name,
      concat_ws(' ',
        (SELECT 'handler=' || n.nspname || '.' || p.proname FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = w.fdwhandler),
        (SELECT 'validator=' || n.nspname || '.' || p.proname FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = w.fdwvalidator),
        'options=' || (SELECT string_agg(o, ',' ORDER BY o COLLATE "C") FROM unnest(w.fdwoptions) o)
      ) AS detail,
      ${ownerRole("w.fdwowner")} AS role
    FROM pg_foreign_data_wrapper w
    WHERE ${notExtensionOwned("pg_foreign_data_wrapper", "w.oid")}
      AND ${heldNames(objects, "wrappers", "w.fdwname")}
    UNION ALL
    SELECT 'server', s.srvname,
      concat_ws(' ', 'wrapper=' || w.fdwname, 'type=' || s.srvtype, 'version=' || s.srvversion,
        'options=' || (SELECT string_agg(o, ',' ORDER BY o COLLATE "C") FROM unnest(s.srvoptions) o)),
      ${ownerRole("s.srvowner")}
    FROM pg_foreign_server s
    JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw
    WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")}
      AND ${heldNames(objects, "servers", "s.srvname")}
    UNION ALL
    SELECT 'mapping', m.srvname || ' ' || CASE WHEN m.umuser = 0 THEN 'PUBLIC' ELSE m.usename::text END,
      'options=' || (SELECT string_agg(o, ',' ORDER BY o COLLATE "C") FROM unnest(m.umoptions) o),
      NULL
    FROM pg_user_mappings m
    JOIN pg_foreign_server s ON s.oid = m.srvid
    WHERE ${notExtensionOwned("pg_foreign_server", "s.oid")} AND ${heldMappings(objects, "m")}
    ORDER BY 1, 2`,
  // ADR 0073 Decision 9: the server and options of a foreign table (`pg_foreign_table`) and the
  // options of its columns (`attfdwoptions`), the options sorted. `sub` is the column, empty for the table.
  foreignTables: `
    SELECT 'table' AS kind, n.nspname AS schema, c.relname AS name, '' AS sub,
      concat_ws(' ', 'server=' || s.srvname,
        'options=' || (SELECT string_agg(o, ',' ORDER BY o COLLATE "C") FROM unnest(ft.ftoptions) o)
      ) AS detail
    FROM pg_foreign_table ft
    JOIN pg_class c ON c.oid = ft.ftrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_foreign_server s ON s.oid = ft.ftserver
    WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    UNION ALL
    SELECT 'column', n.nspname, c.relname, a.attname,
      'options=' || (SELECT string_agg(o, ',' ORDER BY o COLLATE "C") FROM unnest(a.attfdwoptions) o)
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'f' AND a.attnum > 0 AND NOT a.attisdropped AND a.attfdwoptions IS NOT NULL
      AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY 1, 2, 3, 4`,
  // ADR 0023 Decision 7: no OIDs. The deparsed arguments hold the default expressions that the
  // canonical model drops.
  functions: `
    SELECT n.nspname AS schema, p.proname AS name,
      pg_get_function_identity_arguments(p.oid) AS "identityArguments",
      pg_get_function_arguments(p.oid) AS arguments, pg_get_function_result(p.oid) AS result,
      l.lanname AS language, p.prokind::text AS kind, p.provolatile::text AS volatility,
      p.proisstrict AS strict, p.prosecdef AS "securityDefiner", p.proleakproof AS leakproof,
      p.proparallel::text AS parallel, p.procost::text AS cost, p.prorows::text AS rows,
      p.proretset AS "returnsSet", p.proconfig::text AS configuration, p.prosrc AS body,
      p.probin AS "objectFile", pg_get_function_sqlbody(p.oid) AS "sqlBody",
      -- ADR 0073 Decision 6.7: the types of TRANSFORM FOR TYPE, in stored order, repeats kept.
      (SELECT string_agg(format_type(u.type, NULL), ',' ORDER BY u.i)
        FROM unnest(p.protrftypes) WITH ORDINALITY u(type, i)) AS transforms,
      (SELECT quote_ident(sn.nspname) || '.' || quote_ident(s.proname)
        FROM pg_proc s JOIN pg_namespace sn ON sn.oid = s.pronamespace
        WHERE s.oid = p.prosupport) AS support,
      ${ownerRole("p.proowner")} AS role
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_language l ON l.oid = p.prolang
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_proc", "p.oid")}
    ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) COLLATE "C"`,
  identitySequences: `
    SELECT n.nspname AS schema, c.relname AS "table", a.attname AS "column",
      sc.relname AS name,
      format_type(s.seqtypid, NULL) AS type, s.seqstart AS start, s.seqincrement AS increment,
      s.seqmin AS min, s.seqmax AS max, s.seqcache AS cache, s.seqcycle AS cycle,
      sc.relpersistence AS persistence
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_depend dep ON dep.refclassid = 'pg_class'::regclass AND dep.refobjid = a.attrelid
      AND dep.refobjsubid = a.attnum AND dep.classid = 'pg_class'::regclass AND dep.deptype = 'i'
    JOIN pg_sequence s ON s.seqrelid = dep.objid
    JOIN pg_class sc ON sc.oid = s.seqrelid
    WHERE a.attidentity <> '' AND NOT a.attisdropped
      AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY 1, 2, 3`,
  indexes: `
    SELECT n.nspname AS schema, t.relname AS "table", i.relname AS name,
      pg_get_indexdef(i.oid) AS definition, ${tablespaceName("i")} AS tablespace
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "t")}
      AND ${notExtensionRelation("t")} AND ${notExtensionRelation("i")}
    ORDER BY 1, 2, 3`,
  // ADR 0073 Decision 2.1: user languages (neither built in nor owned by an extension) with their
  // functions as `schema.name` (NULL when absent), the trusted flag and the owner unless it is the
  // running role.
  languages: `
    SELECT l.lanname AS name, l.lanpltrusted AS trusted,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = l.lanplcallfoid) AS handler,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = l.laninline) AS inline,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = l.lanvalidator) AS validator,
      ${ownerRole("l.lanowner")} AS role
    FROM pg_language l
    WHERE l.oid >= 16384 AND ${notExtensionOwned("pg_language", "l.oid")}
      AND ${heldNames(objects, "languages", "l.lanname")}
    ORDER BY 1`,
  // ADR 0073 Decision 4: user operator families and classes (managed schemas, not extension
  // members), as rows of a kind: the object with its method and owner unless it is the running
  // role, the class properties, and every member with the class that owns it (an `INTERNAL`
  // dependency) or else the family.
  operatorFamilies: `
    SELECT 'family' AS kind, n.nspname AS schema, f.opfname AS name, am.amname AS method,
      '' AS member, '' AS detail, ${ownerRole("f.opfowner")} AS role
    FROM pg_opfamily f
    JOIN pg_namespace n ON n.oid = f.opfnamespace
    JOIN pg_am am ON am.oid = f.opfmethod
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opfamily", "f.oid")}
    UNION ALL
    SELECT 'class', n.nspname, c.opcname, am.amname,
      (SELECT fn.nspname || '.' || f.opfname FROM pg_opfamily f
        JOIN pg_namespace fn ON fn.oid = f.opfnamespace WHERE f.oid = c.opcfamily),
      concat_ws(' ', 'for', format_type(c.opcintype, NULL),
        CASE WHEN c.opcdefault THEN 'default' END,
        CASE WHEN c.opckeytype <> 0 THEN 'storage ' || format_type(c.opckeytype, NULL) END),
      ${ownerRole("c.opcowner")}
    FROM pg_opclass c
    JOIN pg_namespace n ON n.oid = c.opcnamespace
    JOIN pg_am am ON am.oid = c.opcmethod
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opclass", "c.oid")}
    UNION ALL
    SELECT 'operator', n.nspname, f.opfname, am.amname,
      format('%s (%s, %s)', a.amopstrategy, format_type(a.amoplefttype, NULL),
        format_type(a.amoprighttype, NULL)),
      concat_ws(' ', (SELECT on_.nspname || '.' || o.oprname FROM pg_operator o
          JOIN pg_namespace on_ ON on_.oid = o.oprnamespace WHERE o.oid = a.amopopr),
        CASE WHEN a.amoppurpose = 'o' THEN 'order by ' || (SELECT sn.nspname || '.' || sf.opfname
          FROM pg_opfamily sf JOIN pg_namespace sn ON sn.oid = sf.opfnamespace
          WHERE sf.oid = a.amopsortfamily) END,
        (SELECT 'of class ' || cn.nspname || '.' || oc.opcname FROM pg_depend d
          JOIN pg_opclass oc ON oc.oid = d.refobjid JOIN pg_namespace cn ON cn.oid = oc.opcnamespace
          WHERE d.classid = 'pg_amop'::regclass AND d.objid = a.oid
            AND d.refclassid = 'pg_opclass'::regclass AND d.deptype = 'i')),
      NULL
    FROM pg_amop a
    JOIN pg_opfamily f ON f.oid = a.amopfamily
    JOIN pg_namespace n ON n.oid = f.opfnamespace
    JOIN pg_am am ON am.oid = f.opfmethod
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opfamily", "f.oid")}
    UNION ALL
    SELECT 'function', n.nspname, f.opfname, am.amname,
      format('%s (%s, %s)', a.amprocnum, format_type(a.amproclefttype, NULL),
        format_type(a.amprocrighttype, NULL)),
      concat_ws(' ', (SELECT fn.nspname || '.' || p.proname || '('
          || pg_get_function_identity_arguments(p.oid) || ')'
          FROM pg_proc p JOIN pg_namespace fn ON fn.oid = p.pronamespace WHERE p.oid = a.amproc),
        (SELECT 'of class ' || cn.nspname || '.' || oc.opcname FROM pg_depend d
          JOIN pg_opclass oc ON oc.oid = d.refobjid JOIN pg_namespace cn ON cn.oid = oc.opcnamespace
          WHERE d.classid = 'pg_amproc'::regclass AND d.objid = a.oid
            AND d.refclassid = 'pg_opclass'::regclass AND d.deptype = 'i')),
      NULL
    FROM pg_amproc a
    JOIN pg_opfamily f ON f.oid = a.amprocfamily
    JOIN pg_namespace n ON n.oid = f.opfnamespace
    JOIN pg_am am ON am.oid = f.opfmethod
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_opfamily", "f.oid")}
    ORDER BY 1, 2, 3, 4, 5`,
  // ADR 0073 Decision 2.1: user operators (managed schemas, not extension members), shells included
  // (`oprcode = 0`): the operand types, the function, the links and estimators as `schema.name`, the
  // flags and the owner unless it is the running role.
  operators: `
    SELECT n.nspname AS schema, o.oprname AS name,
      COALESCE(format_type(NULLIF(o.oprleft, 0), NULL), 'NONE') AS "left",
      format_type(o.oprright, NULL) AS "right",
      (SELECT fn.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace fn ON fn.oid = p.pronamespace WHERE p.oid = o.oprcode::oid) AS function,
      (SELECT cn.nspname || '.' || c.oprname FROM pg_operator c
        JOIN pg_namespace cn ON cn.oid = c.oprnamespace WHERE c.oid = o.oprcom) AS commutator,
      (SELECT cn.nspname || '.' || c.oprname FROM pg_operator c
        JOIN pg_namespace cn ON cn.oid = c.oprnamespace WHERE c.oid = o.oprnegate) AS negator,
      (SELECT fn.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace fn ON fn.oid = p.pronamespace WHERE p.oid = o.oprrest::oid) AS "restrict",
      (SELECT fn.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace fn ON fn.oid = p.pronamespace WHERE p.oid = o.oprjoin::oid) AS "join",
      o.oprcanhash AS hashes, o.oprcanmerge AS merges,
      ${ownerRole("o.oprowner")} AS role
    FROM pg_operator o
    JOIN pg_namespace n ON n.oid = o.oprnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_operator", "o.oid")}
    ORDER BY 1, 2, 3, 4`,
  // ADR 0074 Decision 11.3: the named owners of the kinds whose entries have no `role` (tables,
  // foreign tables, plain views, enums, other types, domains and collations). An object the running
  // role owns has no row, so a database without other owners keeps its fingerprint.
  owners: `
    SELECT * FROM (
      SELECT CASE c.relkind WHEN 'f' THEN 'foreign table' WHEN 'v' THEN 'view'
          WHEN 'p' THEN 'partitioned table' ELSE 'table' END AS kind,
        n.nspname AS schema, c.relname AS name, ${ownerRole("c.relowner")} AS role
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'f', 'v') AND ${managedNamespace("n", scope)}
        AND ${notHistory("n", "c")} AND ${notExtensionRelation("c")}
      UNION ALL
      SELECT CASE t.typtype WHEN 'd' THEN 'domain' ELSE 'type' END, n.nspname, t.typname,
        ${ownerRole("t.typowner")}
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE (t.typtype IN ('d', 'e', 'p', 'r') OR EXISTS (SELECT 1 FROM pg_class r
          WHERE r.oid = t.typrelid AND r.relkind = 'c'))
        AND ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_type", "t.oid")}
      UNION ALL
      SELECT 'collation', n.nspname, co.collname, ${ownerRole("co.collowner")}
      FROM pg_collation co
      JOIN pg_namespace n ON n.oid = co.collnamespace
      WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_collation", "co.oid")}
    ) found
    WHERE role IS NOT NULL
    ORDER BY 1, 2, 3`,
  // ADR 0074 Decision 11.3: the access lists that differ from their default, each as one sorted
  // text (`listRows`). An object with the default has no row.
  privileges: privilegeQuery(full),
  // ADR 0073 Decision 17.3: the members of the external publications that are managed tables.
  publicationMembers: `
    SELECT p.pubname AS publication, n.nspname AS schema, c.relname AS "table",
      (SELECT string_agg(a.attname, ',' ORDER BY a.attname COLLATE "C")
        FROM unnest(r.prattrs) k JOIN pg_attribute a ON a.attrelid = r.prrelid AND a.attnum = k)
        AS columns,
      r.prqual IS NOT NULL AS "hasWhere"
    FROM pg_publication_rel r
    JOIN pg_publication p ON p.oid = r.prpubid
    JOIN pg_class c ON c.oid = r.prrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${heldNames(objects, "externalPublications", "p.pubname")}
      AND ${managedNamespace("n", scope)} AND ${notExtensionRelation("c")}
    ORDER BY p.pubname COLLATE "C", n.nspname COLLATE "C", c.relname COLLATE "C"`,
  // ADR 0073 Decisions 2.1 and 11: the publications, with their actions, parameters, members (column
  // lists by name, row filters as the catalog deparses them) and schemas, as one detail.
  publications: `
    SELECT p.pubname AS name,
      concat_ws(' ',
        CASE WHEN p.puballtables THEN 'all' END,
        'publish=' || concat_ws(',', CASE WHEN p.pubinsert THEN 'insert' END,
          CASE WHEN p.pubupdate THEN 'update' END, CASE WHEN p.pubdelete THEN 'delete' END,
          CASE WHEN p.pubtruncate THEN 'truncate' END),
        CASE WHEN p.pubviaroot THEN 'viaroot' END,
        'generated=' || p.pubgencols::text,
        'tables=' || (SELECT string_agg(n.nspname || '.' || c.relname
            || COALESCE('(' || (SELECT string_agg(a.attname, ',' ORDER BY a.attname COLLATE "C")
              FROM unnest(r.prattrs) k JOIN pg_attribute a ON a.attrelid = r.prrelid AND a.attnum = k) || ')', '')
            || COALESCE(' WHERE ' || pg_get_expr(r.prqual, r.prrelid), ''),
            ';' ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C")
          FROM pg_publication_rel r JOIN pg_class c ON c.oid = r.prrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace WHERE r.prpubid = p.oid),
        'schemas=' || (SELECT string_agg(n.nspname, ',' ORDER BY n.nspname COLLATE "C")
          FROM pg_publication_namespace pn JOIN pg_namespace n ON n.oid = pn.pnnspid
          WHERE pn.pnpubid = p.oid)
      ) AS detail,
      ${ownerRole("p.pubowner")} AS role
    FROM pg_publication p
    WHERE ${heldNames(objects, "publications", "p.pubname")}
    ORDER BY p.pubname COLLATE "C"`,
  // Implicit identity sequences are left out: their names follow the table's history.
  relations: `
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
      c.relpersistence AS persistence,
      -- ADR 0073 Decision 6.3: the access method of a table, absent for heap.
      CASE WHEN c.relkind IN ('r', 'p') THEN (SELECT am.amname FROM pg_am am
        WHERE am.oid = c.relam AND am.oid >= 16384) END AS method,
      CASE WHEN c.relkind IN ('r', 'p') THEN ${tablespaceName("c")} END AS tablespace
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
      AND NOT (c.relkind = 'S' AND ${identityOwned("c")})
      AND NOT EXISTS (SELECT 1 FROM pg_index x JOIN pg_class t ON t.oid = x.indrelid
        WHERE x.indexrelid = c.oid AND n.nspname = '${historySchema}'
          AND t.relname IN ${driverTables})
    ORDER BY 1, 2`,
  schemas: `
    -- The owner reads as absent when it is the running role, or the owner of a fresh public
    -- schema (ADR 0061 Decision 2.3).
    SELECT n.nspname AS name, ${namespaceOwnerRole("n")} AS role
    FROM pg_namespace n
    WHERE ${managedNamespace("n", scope)}
    ORDER BY 1`,
  // ADR 0073 Decision 13.5: one row per label of `pg_seclabel`, without OIDs (`argTypes` joined).
  securityLabels: `
    SELECT provider, label, kind, schema, name, "column", extension,
      array_to_string("argTypes", ',') AS "argTypes"
    FROM (${securityLabelQuery(full)}) found`,
  // Sequences without an identity dependency: type, parameters and owner by name (never the
  // current value, which is data).
  sequences: `
    SELECT n.nspname AS schema, c.relname AS name, format_type(s.seqtypid, NULL) AS type,
      s.seqstart AS start, s.seqincrement AS increment, s.seqmin AS min, s.seqmax AS max,
      s.seqcache AS cache, s.seqcycle AS cycle,
      o.schema AS "ownerSchema", o.name AS "ownerTable", o."column" AS "ownerColumn",
      ${ownerRole("c.relowner")} AS role
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_sequence s ON s.seqrelid = c.oid
    LEFT JOIN LATERAL (
      SELECT on_.nspname AS schema, oc.relname AS name, oa.attname AS "column"
      FROM pg_depend dep
      JOIN pg_class oc ON oc.oid = dep.refobjid
      JOIN pg_namespace on_ ON on_.oid = oc.relnamespace
      JOIN pg_attribute oa ON oa.attrelid = oc.oid AND oa.attnum = dep.refobjsubid
      WHERE dep.classid = 'pg_class'::regclass AND dep.objid = c.oid
        AND dep.refclassid = 'pg_class'::regclass AND dep.refobjsubid > 0 AND dep.deptype = 'a'
      LIMIT 1
    ) o ON true
    WHERE c.relkind = 'S' AND ${managedNamespace("n", scope)} AND NOT ${identityOwned("c")}
      AND ${notExtensionRelation("c")}
    ORDER BY 1, 2`,
  // ADR 0061 Decision 14.2: extended statistics. The terms are the columns and expressions as
  // `pg_get_statisticsobjdef_columns` deparses them, the kinds the letters of `stxkind`, the target
  // `stxstattarget` (NULL is the default) and the role the owner unless it is the running role.
  statistics: `
    SELECT n.nspname AS schema, s.stxname AS name, tn.nspname AS "tableSchema",
      c.relname AS "table", pg_get_statisticsobjdef_columns(s.oid) AS terms,
      array_to_string(s.stxkind, '') AS kinds, s.stxstattarget AS target,
      ${ownerRole("s.stxowner")} AS role
    FROM pg_statistic_ext s
    JOIN pg_namespace n ON n.oid = s.stxnamespace
    JOIN pg_class c ON c.oid = s.stxrelid
    JOIN pg_namespace tn ON tn.oid = c.relnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_statistic_ext", "s.oid")}
    ORDER BY 1, 2`,
  // ADR 0073 Decisions 2.1 and 12: the subscriptions of this database, from the columns every role
  // can read (`subconninfo` is readable by superusers only, and may hold a password, so it is not
  // in the fingerprint), as one detail.
  subscriptions: `
    SELECT s.subname::text AS name,
      concat_ws(' ',
        'enabled=' || s.subenabled::text,
        'slot=' || COALESCE(s.subslotname::text, '-'),
        'binary=' || s.subbinary::text,
        'streaming=' || s.substream::text,
        'twophase=' || s.subtwophasestate::text,
        'disableonerror=' || s.subdisableonerr::text,
        'passwordrequired=' || s.subpasswordrequired::text,
        'runasowner=' || s.subrunasowner::text,
        'failover=' || s.subfailover::text,
        'synchronouscommit=' || s.subsynccommit,
        'origin=' || s.suborigin,
        'publications=' || array_to_string(s.subpublications, ',')
      ) AS detail,
      ${ownerRole("s.subowner")} AS role
    FROM pg_subscription s
    WHERE s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())
      AND ${heldNames(objects, "subscriptions", "s.subname")}
    ORDER BY s.subname::text COLLATE "C"`,
  // ADR 0073 Decisions 2.1 and 7: user text search objects (managed schemas, not extension members),
  // as rows of a kind: the functions of a parser or template, the template and options of a
  // dictionary, the parser of a configuration and each mapping with its dictionaries in order, and
  // the owner of a dictionary or configuration unless it is the running role.
  textSearch: `
    SELECT 'parser' AS kind, n.nspname AS schema, o.prsname AS name,
      concat_ws(' ', o.prsstart::regproc::text, o.prstoken::regproc::text, o.prsend::regproc::text,
        o.prslextype::regproc::text, NULLIF(o.prsheadline::regproc::text, '-')) AS detail,
      NULL AS role
    FROM pg_ts_parser o
    JOIN pg_namespace n ON n.oid = o.prsnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_parser", "o.oid")}
    UNION ALL
    SELECT 'template', n.nspname, o.tmplname,
      concat_ws(' ', NULLIF(o.tmplinit::regproc::text, '-'), o.tmpllexize::regproc::text), NULL
    FROM pg_ts_template o
    JOIN pg_namespace n ON n.oid = o.tmplnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_template", "o.oid")}
    UNION ALL
    SELECT 'dictionary', n.nspname, o.dictname,
      concat_ws(' ', (SELECT tn.nspname || '.' || t.tmplname FROM pg_ts_template t
        JOIN pg_namespace tn ON tn.oid = t.tmplnamespace WHERE t.oid = o.dicttemplate),
        o.dictinitoption),
      ${ownerRole("o.dictowner")}
    FROM pg_ts_dict o
    JOIN pg_namespace n ON n.oid = o.dictnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_dict", "o.oid")}
    UNION ALL
    SELECT 'configuration', n.nspname, o.cfgname,
      concat_ws(' ', (SELECT pn.nspname || '.' || p.prsname FROM pg_ts_parser p
        JOIN pg_namespace pn ON pn.oid = p.prsnamespace WHERE p.oid = o.cfgparser),
        (SELECT string_agg(m.tokid || '=' || m.dicts, ' ' ORDER BY m.tokid) FROM (
          SELECT cm.maptokentype AS tokid,
            string_agg(dn.nspname || '.' || d.dictname, ',' ORDER BY cm.mapseqno) AS dicts
          FROM pg_ts_config_map cm
          JOIN pg_ts_dict d ON d.oid = cm.mapdict
          JOIN pg_namespace dn ON dn.oid = d.dictnamespace
          WHERE cm.mapcfg = o.oid GROUP BY cm.maptokentype) m)),
      ${ownerRole("o.cfgowner")}
    FROM pg_ts_config o
    JOIN pg_namespace n ON n.oid = o.cfgnamespace
    WHERE ${managedNamespace("n", scope)} AND ${notExtensionOwned("pg_ts_config", "o.oid")}
    ORDER BY 1, 2, 3`,
  // ADR 0073 Decision 2.1: user transforms (not extension members) by type and language, with their
  // functions as `schema.name` (NULL when absent).
  transforms: `
    SELECT format_type(tr.trftype, NULL) AS type, l.lanname AS language,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = tr.trffromsql) AS "fromSql",
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = tr.trftosql) AS "toSql"
    FROM pg_transform tr
    JOIN pg_language l ON l.oid = tr.trflang
    WHERE ${notExtensionOwned("pg_transform", "tr.oid")}
      AND ${heldPairs(texts.transforms, "format_type(tr.trftype, NULL)", "l.lanname::text")}
    ORDER BY format_type(tr.trftype, NULL) COLLATE "C", l.lanname COLLATE "C"`,
  // ADR 0027 Decision 5: no OIDs. The definition holds the `WHEN` text, the arguments, the `FROM`
  // table and the deferral options; `extensions` are those the trigger depends on (type x).
  triggers: `
    SELECT n.nspname AS schema, c.relname AS "table", t.tgname AS name,
      pg_get_triggerdef(t.oid) AS definition, t.tgenabled::text AS enabled,
      (SELECT string_agg(e.extname, ', ' ORDER BY e.extname COLLATE "C")
        FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
        WHERE d.classid = 'pg_trigger'::regclass AND d.objid = t.oid
          AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'x') AS extensions
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
      AND ${notExtensionRelation("c")}
    ORDER BY 1, 2, 3`,
  views: `
    SELECT n.nspname AS schema, c.relname AS name, pg_get_viewdef(c.oid) AS definition,
      -- ADR 0061 Decision 3: the options and the column defaults of a view.
      (SELECT string_agg(o, ', ' ORDER BY o COLLATE "C") FROM unnest(c.reloptions
        || ARRAY(SELECT 'toast.' || t FROM pg_class tc, unnest(tc.reloptions) t
          WHERE tc.oid = c.reltoastrelid)) o) AS options,
      (SELECT string_agg(a.attname || ' ' || pg_get_expr(d.adbin, d.adrelid), ', ' ORDER BY a.attnum)
        FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        WHERE d.adrelid = c.oid) AS defaults,
      -- ADR 0061 Decision 5, Keys: the properties of a materialized view, none for a plain view.
      CASE WHEN c.relkind = 'm' THEN (SELECT am.amname FROM pg_am am WHERE am.oid = c.relam) END
        AS method,
      CASE WHEN c.relkind = 'm' THEN ${tablespaceName("c")} END AS tablespace,
      CASE WHEN c.relkind = 'm' THEN (SELECT ci.relname FROM pg_index x
        JOIN pg_class ci ON ci.oid = x.indexrelid
        WHERE x.indrelid = c.oid AND x.indisclustered) END AS clustered,
      CASE WHEN c.relkind = 'm' THEN ${ownerRole("c.relowner")} END AS role,
      CASE WHEN c.relkind = 'm' THEN (SELECT string_agg(e.extname, ', ' ORDER BY e.extname COLLATE "C")
        FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'x') END AS extensions,
      CASE WHEN c.relkind = 'm' THEN (SELECT string_agg(a.attname || ' '
          || concat_ws(' ', CASE WHEN a.attstorage <> ty.typstorage THEN 'storage ' || a.attstorage::text END,
            CASE a.attcompression WHEN 'p' THEN 'compression pglz' WHEN 'l' THEN 'compression lz4' END,
            'statistics ' || a.attstattarget::text,
            'options ' || (SELECT string_agg(o, ',' ORDER BY o COLLATE "C")
              FROM unnest(a.attoptions) o WHERE o NOT LIKE 'pg\\_attver=%')), '; ' ORDER BY a.attnum)
        FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND (a.attstorage <> ty.typstorage OR a.attcompression IN ('p', 'l')
            OR a.attstattarget IS NOT NULL
            OR EXISTS (SELECT 1 FROM unnest(a.attoptions) o WHERE o NOT LIKE 'pg\\_attver=%')))
        END AS "columnProperties"
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND ${managedNamespace("n", scope)}
      AND ${notExtensionRelation("c")}
    ORDER BY 1, 2`,
});

/** The JSON value of one fingerprint entry. */
export type CatalogValue = string | number | boolean | null;

/** The catalog fingerprint: rows per entry, plain JSON values in a stable order. */
export type CatalogFingerprint = {
  readonly [K in keyof ReturnType<typeof queries>]: readonly Readonly<
    Record<string, CatalogValue>
  >[];
};

/** The items of an access list as one sorted text, without object identifiers. */
const itemsText = (value: unknown): string =>
  privilegeItems(value)
    .map(
      ({ grantable, grantee, grantor, privilege }) =>
        `${grantee}=${privilege}${grantable ? "*" : ""}/${grantor}`,
    )
    .join(", ") || "no privilege";

/** The `privileges` rows of the fingerprint. */
const listRows = (rows: readonly Readonly<Record<string, unknown>>[]) =>
  rows.map((row) => ({
    arguments: (row["argTypes"] as readonly string[] | null)?.join(", ") ?? null,
    column: row["column"] as string | null,
    items: itemsText(row["items"]),
    name: String(row["name"]),
    object: String(row["object"]),
    schema: row["schema"] as string | null,
  }));

/** The `defaultPrivileges` rows of the fingerprint. */
const defaultListRows = (rows: readonly Readonly<Record<string, unknown>>[]) =>
  rows.map((row) => ({
    items: itemsText(row["items"]),
    objects: String(row["objects"]),
    role: String(row["role"]),
    schema: row["schema"] as string | null,
  }));

const setting = (session: PostgresSession, sql: string) =>
  Effect.map(catalogQuery(session, "search_path", sql), (rows) => String(rows[0]?.["value"]));

/**
 * The catalog fingerprint of the managed namespaces `scope` of the database `session` is
 * connected to, without the objects extensions own. It runs inside the caller's
 * transaction with `search_path` set to `pg_catalog` (`SET LOCAL`), so that deparsed names are
 * always qualified the same way, and restores the previous value afterward. Outside a
 * transaction, it fails rather than read with another `search_path`.
 */
export const catalogFingerprint = (
  session: PostgresSession,
  scope: Scope,
): Effect.Effect<CatalogFingerprint, PostgresExecutionError> =>
  Effect.gen(function* () {
    const previous = yield* setting(session, "SELECT current_setting('search_path') AS value");
    yield* setting(session, "SELECT set_config('search_path', 'pg_catalog', true) AS value");
    const current = yield* setting(session, "SELECT current_setting('search_path') AS value");
    if (current !== "pg_catalog") {
      return yield* Effect.fail(
        new PostgresExecutionError({
          message: "The catalog fingerprint is read inside a transaction",
        }),
      );
    }
    const entries: Record<string, readonly Readonly<Record<string, CatalogValue>>[]> = {};
    const texts = yield* heldTypeTexts(session, scope);
    for (const [name, sql] of Object.entries(queries(scope, texts))) {
      const rows = yield* catalogQuery(session, name, sql);
      entries[name] =
        name === "privileges"
          ? listRows(heldPrivilegeRows(rows, scope.objects))
          : name === "defaultPrivileges"
            ? defaultListRows(heldDefaultPrivilegeRows(rows, scope.objects))
            : rows.map((row) => ({ ...row }) as Record<string, CatalogValue>);
    }
    yield* setting(
      session,
      `SELECT set_config('search_path', ${literal(previous)}, true) AS value`,
    );
    return entries as CatalogFingerprint;
  });
