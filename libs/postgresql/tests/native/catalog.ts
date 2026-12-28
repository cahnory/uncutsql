// Catalog snapshot of the user objects of a database, for the native tests only (ADR 0003,
// Decision 6). Live introspection into a model belongs to the DIA-05 driver; this snapshot only
// compares two databases. Object identifiers are left out, so equal schemas give equal snapshots.
import type pg from "pg";

/** User schemas: everything but `pg_*` and `information_schema`. */
const userSchema = (column: string) =>
  `${column} NOT LIKE 'pg\\_%' AND ${column} <> 'information_schema'`;

/**
 * An access list as a sorted set of items; the running role reads as an empty name.
 * `aclexplode` refuses an empty list.
 */
const accessItems = (list: string) => `
  ARRAY(SELECT format('%s=%s%s/%s',
      CASE WHEN x.grantee = 0 THEN 'public'
        ELSE coalesce(NULLIF(pg_get_userbyid(x.grantee), current_user), '') END,
      x.privilege_type, CASE WHEN x.is_grantable THEN '*' ELSE '' END,
      coalesce(NULLIF(pg_get_userbyid(x.grantor), current_user), '')) AS item
    FROM aclexplode(CASE WHEN cardinality(${list}) > 0 THEN ${list} END) x ORDER BY 1)`;

/**
 * The objects of one catalog whose access list differs from `acldefault`, which null stands for.
 * Objects of `initdb` with initial privileges are rows in every database.
 */
const accessRows = (catalog: string, acl: string, fallback: string, sub = "0", from = catalog) => `
  SELECT pg_describe_object('${catalog}'::regclass, o.oid, ${sub}) AS object,
    ${accessItems(`o.${acl}`)} AS items
  FROM ${from} o
  WHERE o.${acl} IS NOT NULL AND ${accessItems(`o.${acl}`)} IS DISTINCT FROM ${accessItems(fallback)}`;

const queries = {
  // Access lists (ADR 0074 Decision 5): relations, columns, routines, schemas, types, languages,
  // wrappers and servers.
  accessLists:
    [
      accessRows(
        "pg_class",
        "relacl",
        `acldefault(CASE WHEN o.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, o.relowner)`,
      ),
      // A column has no privilege until one is granted.
      accessRows(
        "pg_class",
        "attacl",
        "'{}'::aclitem[]",
        "o.attnum",
        "(SELECT attrelid AS oid, attnum, attacl FROM pg_attribute WHERE NOT attisdropped)",
      ),
      accessRows("pg_proc", "proacl", "acldefault('f', o.proowner)"),
      accessRows("pg_namespace", "nspacl", "acldefault('n', o.nspowner)"),
      accessRows("pg_type", "typacl", "acldefault('T', o.typowner)"),
      accessRows("pg_language", "lanacl", "acldefault('l', o.lanowner)"),
      accessRows("pg_foreign_data_wrapper", "fdwacl", "acldefault('F', o.fdwowner)"),
      accessRows("pg_foreign_server", "srvacl", "acldefault('S', o.srvowner)"),
    ].join(" UNION ALL ") + " ORDER BY 1",
  // User access methods (ADR 0073 Decision 2.1): not built in, not extension members; the kind and
  // the handler as `schema.name`.
  accessMethods: `
    SELECT am.amname AS name, am.amtype AS kind,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = am.amhandler::oid) AS handler
    FROM pg_am am
    WHERE am.oid >= 16384 AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_am'::regclass AND d.objid = am.oid AND d.deptype = 'e')
    ORDER BY 1`,
  // Aggregates (ADR 0061 Decision 9): the signature, kind, support functions, state type and
  // initial values of `pg_aggregate`, whatever the syntax that created them.
  aggregates: `
    SELECT n.nspname AS schema, p.proname AS name,
      pg_get_function_identity_arguments(p.oid) AS signature,
      pg_get_function_result(p.oid) AS result, a.aggkind AS kind, a.aggnumdirectargs AS direct,
      a.aggtransfn::regproc::text AS sfunc, a.aggfinalfn::regproc::text AS finalfunc,
      a.aggcombinefn::regproc::text AS combinefunc, a.aggserialfn::regproc::text AS serialfunc,
      a.aggdeserialfn::regproc::text AS deserialfunc, a.aggmtransfn::regproc::text AS msfunc,
      a.aggminvtransfn::regproc::text AS minvfunc, a.aggmfinalfn::regproc::text AS mfinalfunc,
      a.aggfinalextra AS "finalExtra", a.aggfinalmodify AS "finalModify",
      a.aggmfinalextra AS "mfinalExtra", a.aggmfinalmodify AS "mfinalModify",
      a.aggsortop::regoperator::text AS sortop, a.aggtranstype::regtype::text AS stype,
      a.aggtransspace AS sspace, a.aggmtranstype::regtype::text AS mstype,
      a.aggmtransspace AS msspace, a.agginitval AS initcond, a.aggminitval AS minitcond,
      p.proparallel AS parallel
    FROM pg_aggregate a
    JOIN pg_proc p ON p.oid = a.aggfnoid
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  // User casts (ADR 0073 Decision 2.1): not built in (OID >= 16384), not extension members or range casts; the types,
  // the function as `schema.name(arguments)`, the context, the method and the comment.
  casts: `
    SELECT format_type(c.castsource, NULL) AS source, format_type(c.casttarget, NULL) AS target,
      c.castfunc::regprocedure::text AS function, c.castcontext AS context,
      c.castmethod AS method, obj_description(c.oid, 'pg_cast') AS comment
    FROM pg_cast c
    WHERE c.oid >= 16384 AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_cast'::regclass AND d.objid = c.oid AND d.deptype IN ('e', 'i'))
    ORDER BY 1, 2`,
  // Collations (ADR 0057 Decision 8): provider, locale and the options, not the version, which is
  // the server's.
  collations: `
    SELECT n.nspname AS schema, c.collname AS name, c.collprovider AS provider,
      c.collisdeterministic AS deterministic, c.collcollate AS "lcCollate", c.collctype AS "lcCtype",
      c.colllocale AS locale, c.collicurules AS rules
    FROM pg_collation c
    JOIN pg_namespace n ON n.oid = c.collnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  columns: `
    SELECT n.nspname AS schema, c.relname AS relation,
      -- Ordinal, not attnum: a table with a dropped column equals a fresh one.
      row_number() OVER (PARTITION BY a.attrelid ORDER BY a.attnum)::integer AS position,
      a.attname AS name,
      format_type(a.atttypid, a.atttypmod) AS type, a.attndims AS dimensions,
      a.attnotnull AS "notNull", a.attidentity AS identity, a.attgenerated AS generated,
      CASE WHEN a.attcollation = 0 THEN NULL
        ELSE quote_ident(cn.nspname) || '.' || quote_ident(co.collname) END AS collation,
      pg_get_expr(d.adbin, d.adrelid) AS "default",
      -- The column properties (ADR 0056 Decision 2), null at their defaults: the storage of the
      -- type, no compression, the default statistics target and no attribute options. The
      -- server's own pg_attver option is not one.
      NULLIF(a.attstorage, ty.typstorage) AS storage, NULLIF(a.attcompression, '') AS compression,
      a.attstattarget AS statistics,
      NULLIF(ARRAY(SELECT o FROM unnest(a.attoptions) o WHERE o NOT LIKE 'pg\\_attver=%'
        ORDER BY o COLLATE "C"), '{}') AS options,
      -- Inheritance (ADR 0056 Decision 4.6): declared by the table, and the parents that give it.
      a.attislocal AS local, a.attinhcount AS "inheritCount"
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_type ty ON ty.oid = a.atttypid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_collation co ON co.oid = a.attcollation
    LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    -- Composite types (relkind c) keep their attributes in pg_attribute too (ADR 0057 Decision 5).
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'c')
      AND ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  // The comment of every object that initdb did not create (an oid from FirstNormalObjectId) (ADR 0061 Decision 14.1), by the object as
  // PostgreSQL describes it. Extensions and their members are left out: their comments come from the
  // extension script, and a recreated extension (plpgsql) gets a new oid.
  comments: `
    SELECT pg_describe_object(d.classoid, d.objoid, d.objsubid) AS object, d.description AS comment
    FROM pg_description d
    WHERE d.objoid >= 16384
      AND d.classoid <> 'pg_extension'::regclass
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend m
        WHERE m.classid = d.classoid AND m.objid = d.objoid AND m.deptype = 'e')
    ORDER BY 1`,
  constraints: `
    -- Validity, enforcement and inheritability (ADR 0056 Decisions 2.4 and 8): NOT NULL constraints
    -- (type n) are rows too, with their names.
    SELECT n.nspname AS schema, c.relname AS "table", con.conname AS name, con.contype AS type,
      con.convalidated AS valid, con.conenforced AS enforced, con.connoinherit AS "noInherit",
      -- Temporal keys and PERIOD foreign keys (conperiod), and the referencing columns that
      -- ON DELETE SET NULL | SET DEFAULT (columns) writes (confdelsetcols), by column name.
      con.conperiod AS period,
      ARRAY(SELECT a.attname::text FROM unnest(con.confdelsetcols) WITH ORDINALITY u(n, i)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.n
        ORDER BY u.i) AS "deleteSetColumns",
      pg_get_constraintdef(con.oid) AS definition,
      -- The operators of an exclusion constraint (type x), in element order.
      ARRAY(SELECT o::regoperator::text FROM unnest(con.conexclop) WITH ORDINALITY u(o, i)
        ORDER BY u.i) AS operators,
      -- Inheritance (ADR 0056 Decision 4.6), for CHECK and NOT NULL constraints.
      con.conislocal AS local, con.coninhcount AS "inheritCount"
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  // User conversions (ADR 0073 Decision 2.1), outside pg_catalog and not extension members: the
  // canonical encoding names, the default flag, the function as `schema.name`, the owner and the
  // comment.
  conversions: `
    SELECT n.nspname AS schema, co.conname AS name,
      pg_encoding_to_char(co.conforencoding) AS source,
      pg_encoding_to_char(co.contoencoding) AS destination, co.condefault AS "default",
      (SELECT fn.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace fn ON fn.oid = p.pronamespace WHERE p.oid = co.conproc) AS function,
      NULLIF(pg_get_userbyid(co.conowner), current_user) AS owner,
      obj_description(co.oid, 'pg_conversion') AS comment
    FROM pg_conversion co
    JOIN pg_namespace n ON n.oid = co.connamespace
    WHERE n.nspname <> 'pg_catalog' AND ${userSchema("n.nspname")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_conversion'::regclass AND d.objid = co.oid AND d.deptype = 'e')
    ORDER BY 1, 2`,
  // Default privileges (ADR 0074 Decision 6.1): the role, empty for the running one, the schema,
  // the kind and the items.
  defaultAccessLists: `
    SELECT coalesce(NULLIF(pg_get_userbyid(d.defaclrole), current_user), '') AS role,
      n.nspname AS schema, d.defaclobjtype AS kind, ${accessItems("d.defaclacl")} AS items
    FROM pg_default_acl d
    LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
    ORDER BY 1, 2 NULLS FIRST, 3`,
  // Domains (ADR 0057 Decision 7): base type, collation, default, NOT NULL and each constraint with
  // its validity, from pg_type and pg_constraint (the NOT NULL constraint is a row of type n).
  domains: `
    SELECT n.nspname AS schema, t.typname AS name,
      format_type(t.typbasetype, t.typtypmod) AS "baseType", t.typnotnull AS "notNull",
      CASE WHEN t.typcollation = b.typcollation THEN NULL
        ELSE quote_ident(cn.nspname) || '.' || quote_ident(co.collname) END AS collation,
      pg_get_expr(t.typdefaultbin, 0) AS "default",
      ARRAY(SELECT json_build_object('name', c.conname, 'type', c.contype, 'valid', c.convalidated,
          'definition', pg_get_constraintdef(c.oid))::text
        FROM pg_constraint c WHERE c.contypid = t.oid ORDER BY c.conname COLLATE "C") AS constraints
    FROM pg_type t
    JOIN pg_type b ON b.oid = t.typbasetype
    JOIN pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_collation co ON co.oid = t.typcollation
    LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
    WHERE t.typtype = 'd' AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // Enum types with their labels in sort order.
  enums: `
    SELECT n.nspname AS schema, t.typname AS name,
      ARRAY(SELECT e.enumlabel::text FROM pg_enum e
        WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS labels
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype = 'e' AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // Event triggers (ADR 0061 Decision 10.3): event, tags, function, state and owner.
  eventTriggers: `
    SELECT e.evtname AS name, e.evtevent AS event, e.evttags AS tags, e.evtenabled AS enabled,
      n.nspname || '.' || p.proname AS function, pg_get_userbyid(e.evtowner) AS owner
    FROM pg_event_trigger e
    JOIN pg_proc p ON p.oid = e.evtfoid
    JOIN pg_namespace n ON n.oid = p.pronamespace
    ORDER BY 1`,
  // The members of every extension (ADR 0061 Decision 13.3): `pg_depend` rows of type e, as
  // `ALTER EXTENSION … ADD | DROP` and `SET SCHEMA` change them.
  extensionMembers: `
    SELECT e.extname AS extension, pg_describe_object(d.classid, d.objid, d.objsubid) AS object
    FROM pg_depend d
    JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass
    WHERE d.deptype = 'e'
    ORDER BY 1, 2`,
  // Foreign data (ADR 0073 Decisions 2.1 and 8): the wrappers, servers and user mappings that no
  // extension owns, with the handler and validator as `schema.name`, the options sorted, the owner
  // when it is not the connected role, and the comment.
  foreignDataWrappers: `
    SELECT w.fdwname AS name,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = w.fdwhandler) AS handler,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = w.fdwvalidator) AS validator,
      (SELECT array_agg(o ORDER BY o COLLATE "C") FROM unnest(w.fdwoptions) o) AS options,
      NULLIF(pg_get_userbyid(w.fdwowner), current_user) AS owner,
      obj_description(w.oid, 'pg_foreign_data_wrapper') AS comment
    FROM pg_foreign_data_wrapper w
    WHERE NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_foreign_data_wrapper'::regclass AND d.objid = w.oid AND d.deptype = 'e')
    ORDER BY 1`,
  // The clones of foreign keys (ADR 0056 Decision 5.8): every foreign key with its target, the
  // marks and the parent constraint (`conparentid`), on the table that holds it.
  foreignKeyClones: `
    SELECT n.nspname AS schema, t.relname AS "table", con.conname AS name,
      con.conislocal AS local, con.coninhcount AS "inheritCount", f.relname AS target,
      (SELECT pc.conname FROM pg_constraint pc WHERE pc.oid = con.conparentid) AS parent,
      (SELECT r.relname FROM pg_constraint pc JOIN pg_class r ON r.oid = pc.conrelid
        WHERE pc.oid = con.conparentid) AS "parentTable"
    FROM pg_constraint con
    JOIN pg_class t ON t.oid = con.conrelid
    JOIN pg_class f ON f.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE con.contype = 'f' AND ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  foreignServers: `
    SELECT s.srvname AS name, w.fdwname AS wrapper, s.srvtype AS type, s.srvversion AS version,
      (SELECT array_agg(o ORDER BY o COLLATE "C") FROM unnest(s.srvoptions) o) AS options,
      NULLIF(pg_get_userbyid(s.srvowner), current_user) AS owner,
      obj_description(s.oid, 'pg_foreign_server') AS comment
    FROM pg_foreign_server s
    JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw
    WHERE NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_foreign_server'::regclass AND d.objid = s.oid AND d.deptype = 'e')
    ORDER BY 1`,
  // Foreign tables (ADR 0073 Decision 9): the server and options of `pg_foreign_table`, and the
  // `attfdwoptions` of the columns that have some, the options sorted.
  foreignTables: `
    SELECT n.nspname AS schema, c.relname AS name, s.srvname AS server,
      (SELECT array_agg(o ORDER BY o COLLATE "C") FROM unnest(ft.ftoptions) o) AS options,
      (SELECT array_agg(a.attname || ':' || (SELECT string_agg(o, ',' ORDER BY o COLLATE "C")
          FROM unnest(a.attfdwoptions) o) ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attfdwoptions IS NOT NULL) AS "columnOptions"
    FROM pg_foreign_table ft
    JOIN pg_class c ON c.oid = ft.ftrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_foreign_server s ON s.oid = ft.ftserver
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // Functions declared by CREATE FUNCTION. The body is `prosrc`, which PostgreSQL stores unchanged
  // (ADR 0023 Decision 4), and the arguments carry their names, modes and default expressions.
  functions: `
    SELECT n.nspname AS schema, p.proname AS name,
      pg_get_function_identity_arguments(p.oid) AS signature,
      pg_get_function_arguments(p.oid) AS arguments, pg_get_function_result(p.oid) AS result,
      l.lanname AS language, p.provolatile AS volatility, p.proisstrict AS strict,
      p.prosecdef AS definer, p.proparallel AS parallel, p.procost AS cost, p.prorows AS rows,
      p.proretset AS "returnsSet", p.proconfig AS configuration, p.prosrc AS body,
      p.prokind AS kind, p.proleakproof AS leakproof, p.prosupport::regproc::text AS support,
      pg_get_function_sqlbody(p.oid) AS "sqlBody",
      (SELECT array_agg(t.oid::regtype::text ORDER BY k.ordinality)
        FROM unnest(p.protrftypes) WITH ORDINALITY AS k(oid, ordinality)
        JOIN pg_type t ON t.oid = k.oid) AS transforms
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_language l ON l.oid = p.prolang
    WHERE p.prokind IN ('f', 'p', 'w') AND ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  identitySequences: `
    SELECT n.nspname AS schema, c.relname AS "table", a.attname AS "column",
      s.seqtypid::regtype::text AS type, s.seqstart AS start, s.seqincrement AS increment,
      s.seqmin AS min, s.seqmax AS max, s.seqcache AS cache, s.seqcycle AS cycle,
      sc.relpersistence AS persistence
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_sequence s ON s.seqrelid =
      pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname)::regclass
    JOIN pg_class sc ON sc.oid = s.seqrelid
    WHERE a.attidentity <> '' AND NOT a.attisdropped AND ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  // Partitioned indexes and their attachments (ADR 0056 Decision 5.7): every index with its relkind
  // (`I` for the index of a partitioned table), `indisvalid` and the index it is attached to
  // (`pg_inherits` on indexes).
  indexAttachments: `
    SELECT n.nspname AS schema, t.relname AS "table", i.relname AS name, i.relkind AS kind,
      x.indisvalid AS valid,
      (SELECT p.relname FROM pg_inherits h JOIN pg_class p ON p.oid = h.inhparent
        WHERE h.inhrelid = i.oid) AS parent
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  indexes: `
    SELECT n.nspname AS schema, t.relname AS "table", i.relname AS name,
      pg_get_indexdef(i.oid) AS definition, x.indnullsnotdistinct AS "nullsNotDistinct",
      (SELECT array_agg(o ORDER BY o) FROM unnest(i.reloptions) o) AS parameters,
      (SELECT s.spcname FROM pg_tablespace s WHERE s.oid = i.reltablespace) AS tablespace,
      (SELECT json_agg(json_build_object('column', a.attnum, 'options', a.attoptions) ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = i.oid AND a.attoptions IS NOT NULL) AS "columnOptions",
      -- The statistics target of each column that has one (ALTER INDEX … SET STATISTICS) and the
      -- extensions the index depends on (ALTER INDEX … DEPENDS ON EXTENSION, pg_depend type x).
      (SELECT json_agg(json_build_object('column', a.attnum, 'target', a.attstattarget) ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = i.oid AND a.attstattarget IS NOT NULL) AS statistics,
      (SELECT array_agg(e.extname::text ORDER BY e.extname) FROM pg_depend d
        JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass
        WHERE d.classid = 'pg_class'::regclass AND d.objid = i.oid AND d.deptype = 'x') AS "dependsOn"
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  // The parents of each table in `INHERITS` order (`inhseqno`).
  inherits: `
    SELECT n.nspname AS schema, c.relname AS "table", pn.nspname AS "parentSchema",
      p.relname AS parent,
      -- The rank: PostgreSQL keeps the inhseqno of the parents that stay after a NO INHERIT.
      row_number() OVER (PARTITION BY i.inhrelid ORDER BY i.inhseqno)::integer AS position
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace pn ON pn.oid = p.relnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2, 5`,
  // The internal triggers of constraints by the constraint (their names derive from an OID): a
  // foreign key's check side on the referencing table and its action side on the referenced
  // table, and the recheck trigger of a deferrable key.
  internalTriggers: `
    SELECT n.nspname AS schema, c.relname AS relation, k.conname AS "constraint",
      CASE WHEN k.contype <> 'f' THEN 'recheck'
        WHEN (SELECT proname FROM pg_proc WHERE oid = t.tgfoid) LIKE 'RI\\_FKey\\_check%' THEN 'check' ELSE 'action' END AS side,
      string_agg(DISTINCT t.tgenabled::text, '') AS enabled
    FROM pg_trigger t
    JOIN pg_constraint k ON k.oid = t.tgconstraint
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE t.tgisinternal AND ${userSchema("n.nspname")}
    GROUP BY 1, 2, 3, 4
    ORDER BY 1, 2, 3, 4`,
  // The clones of the keys of a partitioned table (ADR 0056 Decision 5.8): the constraints that back
  // an index, with `conislocal`, `coninhcount` and the parent constraint (`conparentid`).
  keyClones: `
    SELECT n.nspname AS schema, t.relname AS "table", con.conname AS name, con.contype AS type,
      con.conislocal AS local, con.coninhcount AS "inheritCount",
      (SELECT pc.conname FROM pg_constraint pc WHERE pc.oid = con.conparentid) AS parent
    FROM pg_constraint con
    JOIN pg_class t ON t.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE con.contype IN ('p', 'u', 'x') AND ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  // User languages (ADR 0073 Decision 2.1): not built in, not extension members; the functions
  // as `schema.name`, the trusted flag, the owner and the comment.
  languages: `
    SELECT l.lanname AS name, l.lanpltrusted AS trusted,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = l.lanplcallfoid) AS handler,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = l.laninline) AS inline,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = l.lanvalidator) AS validator,
      NULLIF(pg_get_userbyid(l.lanowner), current_user) AS owner,
      obj_description(l.oid, 'pg_language') AS comment
    FROM pg_language l
    WHERE l.oid >= 16384 AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_language'::regclass AND d.objid = l.oid AND d.deptype = 'e')
    ORDER BY 1`,
  // The properties of a materialized view (ADR 0061 Decision 5.1): owner (null for the role that
  // runs the statements), access method, storage parameters, tablespace and clustered index, as for
  // a table. Its column properties are rows of `columns` and its indexes rows of `indexes`.
  materializedViews: `
    SELECT n.nspname AS schema, c.relname AS name,
      CASE WHEN c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        THEN NULL ELSE pg_get_userbyid(c.relowner) END AS owner,
      (SELECT i.relname FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
        WHERE x.indrelid = c.oid AND x.indisclustered) AS "clusterOn",
      am.amname AS "accessMethod",
      ARRAY(SELECT o FROM unnest(coalesce(c.reloptions, '{}')) AS o ORDER BY o COLLATE "C")
        AS parameters,
      ts.spcname AS tablespace,
      (SELECT array_agg(e.extname::text ORDER BY e.extname) FROM pg_depend d
        JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'x') AS "dependsOn"
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_am am ON am.oid = c.relam
    LEFT JOIN pg_tablespace ts ON ts.oid = c.reltablespace
    WHERE c.relkind = 'm' AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // User operator families, classes and their members (ADR 0073 Decision 4), outside pg_catalog and
  // not extension members; no object identifier is read. Each row of `pg_opfamily` and `pg_opclass`
  // has its method, owner and comment, a class its family, types and default flag; a member row of
  // `pg_amop` or `pg_amproc` the operator or function, its types, purpose and sort family, and the
  // class it belongs to (the `INTERNAL` dependency), if any.
  operatorClasses: `
    SELECT n.nspname AS schema, c.opcname AS name, am.amname AS method,
      fn.nspname || '.' || f.opfname AS family, format_type(c.opcintype, NULL) AS type,
      c.opcdefault AS "default", NULLIF(format_type(c.opckeytype, NULL), '-') AS storage,
      NULLIF(pg_get_userbyid(c.opcowner), current_user) AS owner,
      obj_description(c.oid, 'pg_opclass') AS comment
    FROM pg_opclass c
    JOIN pg_namespace n ON n.oid = c.opcnamespace
    JOIN pg_am am ON am.oid = c.opcmethod
    JOIN pg_opfamily f ON f.oid = c.opcfamily
    JOIN pg_namespace fn ON fn.oid = f.opfnamespace
    WHERE ${userSchema("n.nspname")} AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_opclass'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    ORDER BY 1, 2, 3`,
  operatorFamilies: `
    SELECT n.nspname AS schema, f.opfname AS name, am.amname AS method,
      NULLIF(pg_get_userbyid(f.opfowner), current_user) AS owner,
      obj_description(f.oid, 'pg_opfamily') AS comment
    FROM pg_opfamily f
    JOIN pg_namespace n ON n.oid = f.opfnamespace
    JOIN pg_am am ON am.oid = f.opfmethod
    WHERE ${userSchema("n.nspname")} AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_opfamily'::regclass AND d.objid = f.oid AND d.deptype = 'e')
    ORDER BY 1, 2, 3`,
  operatorFamilyFunctions: `
    SELECT n.nspname AS schema, f.opfname AS family, am.amname AS method,
      a.amprocnum AS support, format_type(a.amproclefttype, NULL) AS "left",
      format_type(a.amprocrighttype, NULL) AS "right", a.amproc::regprocedure::text AS function,
      (SELECT cn.nspname || '.' || oc.opcname FROM pg_depend d
        JOIN pg_opclass oc ON oc.oid = d.refobjid JOIN pg_namespace cn ON cn.oid = oc.opcnamespace
        WHERE d.classid = 'pg_amproc'::regclass AND d.objid = a.oid
          AND d.refclassid = 'pg_opclass'::regclass AND d.deptype = 'i') AS class
    FROM pg_amproc a
    JOIN pg_opfamily f ON f.oid = a.amprocfamily
    JOIN pg_namespace n ON n.oid = f.opfnamespace
    JOIN pg_am am ON am.oid = f.opfmethod
    WHERE ${userSchema("n.nspname")} AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_opfamily'::regclass AND d.objid = f.oid AND d.deptype = 'e')
    ORDER BY 1, 2, 3, 4, 5, 6`,
  operatorFamilyOperators: `
    SELECT n.nspname AS schema, f.opfname AS family, am.amname AS method,
      a.amopstrategy AS strategy, format_type(a.amoplefttype, NULL) AS "left",
      format_type(a.amoprighttype, NULL) AS "right", a.amopopr::regoperator::text AS operator,
      a.amoppurpose AS purpose,
      (SELECT sn.nspname || '.' || sf.opfname FROM pg_opfamily sf
        JOIN pg_namespace sn ON sn.oid = sf.opfnamespace WHERE sf.oid = a.amopsortfamily) AS "sortFamily",
      (SELECT cn.nspname || '.' || oc.opcname FROM pg_depend d
        JOIN pg_opclass oc ON oc.oid = d.refobjid JOIN pg_namespace cn ON cn.oid = oc.opcnamespace
        WHERE d.classid = 'pg_amop'::regclass AND d.objid = a.oid
          AND d.refclassid = 'pg_opclass'::regclass AND d.deptype = 'i') AS class
    FROM pg_amop a
    JOIN pg_opfamily f ON f.oid = a.amopfamily
    JOIN pg_namespace n ON n.oid = f.opfnamespace
    JOIN pg_am am ON am.oid = f.opfmethod
    WHERE ${userSchema("n.nspname")} AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_opfamily'::regclass AND d.objid = f.oid AND d.deptype = 'e')
    ORDER BY 1, 2, 3, 4, 5, 6`,
  // User operators (ADR 0073 Decision 2.1), shells included (oprcode = 0), outside pg_catalog and
  // not extension members: operands, function, links, estimators, flags, owner and comment.
  operators: `
    SELECT n.nspname AS schema, o.oprname AS name,
      CASE WHEN o.oprleft = 0 THEN NULL ELSE format_type(o.oprleft, NULL) END AS "left",
      format_type(o.oprright, NULL) AS "right", o.oprcode::oid::regproc::text AS function,
      o.oprcom::regoperator::text AS commutator, o.oprnegate::regoperator::text AS negator,
      o.oprrest::oid::regproc::text AS restrict, o.oprjoin::oid::regproc::text AS "join",
      o.oprcanmerge AS merges, o.oprcanhash AS hashes,
      NULLIF(pg_get_userbyid(o.oprowner), current_user) AS owner,
      obj_description(o.oid, 'pg_operator') AS comment
    FROM pg_operator o
    JOIN pg_namespace n ON n.oid = o.oprnamespace
    WHERE n.nspname <> 'pg_catalog' AND ${userSchema("n.nspname")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_operator'::regclass AND d.objid = o.oid AND d.deptype = 'e')
    ORDER BY 1, 2, 3, 4`,
  // The partition key of each partitioned table (ADR 0056 Decision 5.7): strategy, the column of
  // each key element (null for an expression), the expressions as PostgreSQL deparses them, and the
  // collation and operator class of each element.
  partitioned: `
    SELECT n.nspname AS schema, c.relname AS "table", p.partstrat AS strategy,
      (SELECT array_agg(a.attname::text ORDER BY k.position) FROM unnest(p.partattrs::int2[])
        WITH ORDINALITY k(attnum, position)
        LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum) AS columns,
      pg_get_expr(p.partexprs, p.partrelid) AS expressions,
      (SELECT array_agg(coalesce(o.collname::text, '-') ORDER BY k.position) FROM unnest(p.partcollation::oid[])
        WITH ORDINALITY k(oid, position) LEFT JOIN pg_collation o ON o.oid = k.oid) AS collations,
      (SELECT array_agg(o.opcname::text ORDER BY k.position) FROM unnest(p.partclass::oid[])
        WITH ORDINALITY k(oid, position) JOIN pg_opclass o ON o.oid = k.oid) AS "operatorClasses"
    FROM pg_partitioned_table p
    JOIN pg_class c ON c.oid = p.partrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // The partitions: the parent and the bound as PostgreSQL deparses it (ADR 0056 Decision 5.7).
  partitions: `
    SELECT n.nspname AS schema, c.relname AS "table", pn.nspname AS "parentSchema",
      p.relname AS parent, pg_get_expr(c.relpartbound, c.oid) AS bound
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace pn ON pn.oid = p.relnamespace
    WHERE c.relispartition AND c.relkind IN ('r', 'p') AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // The policies, as PostgreSQL deparses their expressions (ADR 0061 Decision 12).
  policies: `
    SELECT schemaname AS schema, tablename AS relation, policyname AS name, permissive,
      roles::text AS roles, cmd, qual, with_check
    FROM pg_policies
    WHERE ${userSchema("schemaname")}
    ORDER BY 1, 2, 3`,
  // Publications (ADR 0073 Decisions 2.1 and 11): the parameters, the owner when it is not the
  // connected role, and the comment; then the members with their column list and row filter, and the
  // schemas.
  publications: `
    SELECT p.pubname AS name, p.puballtables AS all_tables, p.pubinsert AS insert,
      p.pubupdate AS update, p.pubdelete AS delete, p.pubtruncate AS truncate,
      p.pubviaroot AS via_root, p.pubgencols::text AS generated_columns,
      NULLIF(pg_get_userbyid(p.pubowner), current_user) AS owner,
      obj_description(p.oid, 'pg_publication') AS comment
    FROM pg_publication p
    ORDER BY 1`,
  publicationSchemas: `
    SELECT p.pubname AS publication, n.nspname AS schema
    FROM pg_publication_namespace pn
    JOIN pg_publication p ON p.oid = pn.pnpubid
    JOIN pg_namespace n ON n.oid = pn.pnnspid
    ORDER BY 1, 2`,
  publicationTables: `
    SELECT p.pubname AS publication, n.nspname AS schema, c.relname AS name,
      (SELECT array_agg(a.attname ORDER BY a.attname COLLATE "C")
        FROM unnest(r.prattrs) k JOIN pg_attribute a ON a.attrelid = r.prrelid AND a.attnum = k)
        AS columns,
      pg_get_expr(r.prqual, r.prrelid) AS filter
    FROM pg_publication_rel r
    JOIN pg_publication p ON p.oid = r.prpubid
    JOIN pg_class c ON c.oid = r.prrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    ORDER BY 1, 2, 3`,
  relations: `
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
      c.relpersistence AS persistence
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // The rules of relations but the `"_RETURN"` rule of a view (which is its query), as PostgreSQL
  // deparses them, with their event, `INSTEAD` flag and `ev_enabled` state (ADR 0061 Decision 11).
  rules: `
    SELECT n.nspname AS schema, c.relname AS relation, r.rulename AS name, r.ev_type AS event,
      r.is_instead AS instead, r.ev_enabled AS enabled, pg_get_ruledef(r.oid) AS definition
    FROM pg_rewrite r
    JOIN pg_class c ON c.oid = r.ev_class
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE r.rulename <> '_RETURN' AND ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  schemas: `
    -- The owner is null for the role that runs the statements.
    SELECT nspname AS name,
      CASE WHEN nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        THEN NULL ELSE pg_get_userbyid(nspowner) END AS owner
    FROM pg_namespace
    WHERE ${userSchema("nspname")}
    ORDER BY nspname`,
  // Sequences declared by CREATE SEQUENCE: those of identity columns have their own query. The
  // owner is the column the sequence depends on automatically (OWNED BY).
  sequences: `
    SELECT n.nspname AS schema, c.relname AS name, s.seqtypid::regtype::text AS type,
      s.seqstart AS start, s.seqincrement AS increment, s.seqmin AS min, s.seqmax AS max,
      s.seqcache AS cache, s.seqcycle AS cycle, c.relpersistence AS persistence,
      CASE WHEN c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        THEN NULL ELSE pg_get_userbyid(c.relowner) END AS "role",
      oc.relname AS "ownerTable", oa.attname AS "ownerColumn"
    FROM pg_sequence s
    JOIN pg_class c ON c.oid = s.seqrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_depend o ON o.classid = 'pg_class'::regclass AND o.objid = s.seqrelid
      AND o.refclassid = 'pg_class'::regclass AND o.deptype = 'a'
    LEFT JOIN pg_class oc ON oc.oid = o.refobjid
    LEFT JOIN pg_attribute oa ON oa.attrelid = o.refobjid AND oa.attnum = o.refobjsubid
    WHERE NOT EXISTS (SELECT 1 FROM pg_depend i WHERE i.classid = 'pg_class'::regclass
        AND i.objid = s.seqrelid AND i.deptype = 'i')
      AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // Extended statistics: the definition as PostgreSQL prints it (names, kinds and expressions),
  // the statistics target and the owner (null for the role that runs the statements).
  statistics: `
    SELECT n.nspname AS schema, e.stxname AS name, pg_get_statisticsobjdef(e.oid) AS definition,
      e.stxstattarget AS target,
      CASE WHEN e.stxowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        THEN NULL ELSE pg_get_userbyid(e.stxowner) END AS owner
    FROM pg_statistic_ext e
    JOIN pg_namespace n ON n.oid = e.stxnamespace
    WHERE ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // Subscriptions (ADR 0073 Decisions 2.1 and 12) of this database: every stored parameter, the
  // owner when it is not the connected role, and the comment (PostgreSQL 18.7 keeps it in pg_description).
  subscriptions: `
    SELECT s.subname::text AS name, s.subconninfo AS connection, s.subenabled AS enabled,
      s.subbinary AS binary, s.substream::text AS streaming, s.subtwophasestate::text AS two_phase,
      s.subdisableonerr AS disable_on_error, s.subpasswordrequired AS password_required,
      s.subrunasowner AS run_as_owner, s.subfailover AS failover, s.subslotname::text AS slot_name,
      s.subsynccommit AS synchronous_commit, s.suborigin AS origin,
      array_to_string(s.subpublications, ',') AS publications,
      NULLIF(pg_get_userbyid(s.subowner), current_user) AS owner,
      obj_description(s.oid, 'pg_subscription') AS comment
    FROM pg_subscription s
    WHERE s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())
    ORDER BY 1`,
  // The structural properties of a table: persistence, access method, storage parameters (those of
  // its TOAST table prefixed `toast.`, all sorted), tablespace (null for the database's default),
  // owner (null for the role that runs the statements), the effective replica identity (null for
  // the default; an `i` with no `indisreplident` index behaves as nothing) the clustered index, and the row security flags (null when off).
  tables: `
    SELECT n.nspname AS schema, c.relname AS name, c.relpersistence AS persistence,
      CASE WHEN c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        THEN NULL ELSE pg_get_userbyid(c.relowner) END AS owner,
      CASE c.relreplident WHEN 'd' THEN NULL WHEN 'f' THEN 'full' WHEN 'n' THEN 'nothing'
        ELSE coalesce((SELECT 'index ' || i.relname FROM pg_index x
          JOIN pg_class i ON i.oid = x.indexrelid
          WHERE x.indrelid = c.oid AND x.indisreplident), 'nothing') END AS "replicaIdentity",
      (SELECT i.relname FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
        WHERE x.indrelid = c.oid AND x.indisclustered) AS "clusterOn",
      CASE WHEN c.relrowsecurity THEN true END AS "rowSecurity",
      CASE WHEN c.relforcerowsecurity THEN true END AS "forceRowSecurity",
      am.amname AS "accessMethod",
      ARRAY(SELECT o FROM unnest(
        coalesce(c.reloptions, '{}') ||
        ARRAY(SELECT 'toast.' || t FROM unnest(coalesce(r.reloptions, '{}')) t)) AS o
        ORDER BY o COLLATE "C") AS parameters,
      ts.spcname AS tablespace
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_am am ON am.oid = c.relam
    LEFT JOIN pg_class r ON r.oid = c.reltoastrelid AND c.reltoastrelid <> 0
    LEFT JOIN pg_tablespace ts ON ts.oid = c.reltablespace
    WHERE c.relkind IN ('r', 'p') AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // User text search objects (ADR 0073 Decisions 2.1 and 7), outside pg_catalog and not extension
  // members: the parser and template functions, the template and options of a dictionary, the
  // parser and owner of a configuration, and each mapping by token alias and position.
  textSearchConfigurations: `
    SELECT n.nspname AS schema, c.cfgname AS name,
      (SELECT pn.nspname || '.' || p.prsname FROM pg_ts_parser p
        JOIN pg_namespace pn ON pn.oid = p.prsnamespace WHERE p.oid = c.cfgparser) AS parser,
      NULLIF(pg_get_userbyid(c.cfgowner), current_user) AS owner,
      obj_description(c.oid, 'pg_ts_config') AS comment
    FROM pg_ts_config c
    JOIN pg_namespace n ON n.oid = c.cfgnamespace
    WHERE n.nspname <> 'pg_catalog' AND ${userSchema("n.nspname")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_ts_config'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    ORDER BY 1, 2`,
  textSearchDictionaries: `
    SELECT n.nspname AS schema, d.dictname AS name,
      (SELECT tn.nspname || '.' || t.tmplname FROM pg_ts_template t
        JOIN pg_namespace tn ON tn.oid = t.tmplnamespace WHERE t.oid = d.dicttemplate) AS template,
      d.dictinitoption AS options, NULLIF(pg_get_userbyid(d.dictowner), current_user) AS owner,
      obj_description(d.oid, 'pg_ts_dict') AS comment
    FROM pg_ts_dict d
    JOIN pg_namespace n ON n.oid = d.dictnamespace
    WHERE n.nspname <> 'pg_catalog' AND ${userSchema("n.nspname")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend x
        WHERE x.classid = 'pg_ts_dict'::regclass AND x.objid = d.oid AND x.deptype = 'e')
    ORDER BY 1, 2`,
  textSearchMappings: `
    SELECT n.nspname AS schema, c.cfgname AS configuration,
      (SELECT t.alias FROM ts_token_type(c.cfgparser) t WHERE t.tokid = m.maptokentype) AS token,
      m.mapseqno AS position,
      (SELECT dn.nspname || '.' || d.dictname FROM pg_ts_dict d
        JOIN pg_namespace dn ON dn.oid = d.dictnamespace WHERE d.oid = m.mapdict) AS dictionary
    FROM pg_ts_config_map m
    JOIN pg_ts_config c ON c.oid = m.mapcfg
    JOIN pg_namespace n ON n.oid = c.cfgnamespace
    WHERE n.nspname <> 'pg_catalog' AND ${userSchema("n.nspname")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend x
        WHERE x.classid = 'pg_ts_config'::regclass AND x.objid = c.oid AND x.deptype = 'e')
    ORDER BY 1, 2, m.maptokentype, 4`,
  textSearchParsers: `
    SELECT n.nspname AS schema, p.prsname AS name, p.prsstart::regproc::text AS start,
      p.prstoken::regproc::text AS gettoken, p.prsend::regproc::text AS "end",
      p.prslextype::regproc::text AS lextypes, p.prsheadline::regproc::text AS headline,
      obj_description(p.oid, 'pg_ts_parser') AS comment
    FROM pg_ts_parser p
    JOIN pg_namespace n ON n.oid = p.prsnamespace
    WHERE n.nspname <> 'pg_catalog' AND ${userSchema("n.nspname")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend x
        WHERE x.classid = 'pg_ts_parser'::regclass AND x.objid = p.oid AND x.deptype = 'e')
    ORDER BY 1, 2`,
  textSearchTemplates: `
    SELECT n.nspname AS schema, t.tmplname AS name, t.tmplinit::regproc::text AS init,
      t.tmpllexize::regproc::text AS lexize, obj_description(t.oid, 'pg_ts_template') AS comment
    FROM pg_ts_template t
    JOIN pg_namespace n ON n.oid = t.tmplnamespace
    WHERE n.nspname <> 'pg_catalog' AND ${userSchema("n.nspname")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend x
        WHERE x.classid = 'pg_ts_template'::regclass AND x.objid = t.oid AND x.deptype = 'e')
    ORDER BY 1, 2`,
  // Transforms (ADR 0073 Decision 2.1): the type, the language and the two functions as
  // `schema.name`; a routine's `protrftypes` is the `transforms` column of `functions`.
  transforms: `
    SELECT tr.trftype::regtype::text AS type, l.lanname AS language,
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = tr.trffromsql) AS "fromSql",
      (SELECT n.nspname || '.' || p.proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = tr.trftosql) AS "toSql",
      obj_description(tr.oid, 'pg_transform') AS comment
    FROM pg_transform tr
    JOIN pg_language l ON l.oid = tr.trflang
    WHERE NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_transform'::regclass AND d.objid = tr.oid AND d.deptype = 'e')
    ORDER BY 1, 2`,
  // The triggers with their link to the parent trigger (`tgparentid`) and their state, by table:
  // user triggers by name, the foreign-key sides as `table.constraint:check | action` (their names
  // derive from an OID).
  triggerLinks: `
    WITH named AS (
      SELECT t.oid, t.tgrelid, t.tgenabled, t.tgparentid,
        CASE WHEN NOT t.tgisinternal THEN t.tgname
          WHEN k.contype = 'f' THEN (SELECT cc.relname FROM pg_class cc WHERE cc.oid = k.conrelid)
            || '.' || k.conname || ':'
            || CASE WHEN p.proname LIKE 'RI\\_FKey\\_check%' THEN 'check' ELSE 'action' END
        END AS label
      FROM pg_trigger t
      LEFT JOIN pg_constraint k ON k.oid = t.tgconstraint
      LEFT JOIN pg_proc p ON p.oid = t.tgfoid)
    SELECT n.nspname AS schema, c.relname AS "table", x.label AS name,
      string_agg(DISTINCT x.tgenabled::text, '') AS enabled, min(pl.label) AS parent,
      min(pc.relname) AS "parentTable"
    FROM named x
    JOIN pg_class c ON c.oid = x.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN named pl ON pl.oid = x.tgparentid
    LEFT JOIN pg_class pc ON pc.oid = pl.tgrelid
    WHERE x.label IS NOT NULL AND ${userSchema("n.nspname")}
    GROUP BY 1, 2, 3
    ORDER BY 1, 2, 3`,
  // Every trigger but those of constraints, as PostgreSQL deparses it (`FROM` and the deferral
  // included), with its `tgenabled` state and the extensions it depends on (type x).
  triggers: `
    SELECT n.nspname AS schema, c.relname AS relation, t.tgname AS name, t.tgenabled AS enabled,
      pg_get_triggerdef(t.oid) AS definition,
      (SELECT array_agg(e.extname::text ORDER BY e.extname) FROM pg_depend d
        JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass
        WHERE d.classid = 'pg_trigger'::regclass AND d.objid = t.oid AND d.deptype = 'x') AS "dependsOn"
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND ${userSchema("n.nspname")}
    ORDER BY 1, 2, 3`,
  // The typed tables and the composite type each one is of (ADR 0057 Decision 5.8).
  typedTables: `
    SELECT n.nspname AS schema, c.relname AS name, c.reloftype::regtype::text AS type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.reloftype <> 0 AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  // Composite, shell, range, multirange and base types (ADR 0057 Decision 5): the kind, whether the
  // type is complete and its storage. The attributes of a composite type are rows of `columns`; a
  // range type has its `pg_range` row (subtype, collation, operator class, functions, multirange
  // type), a multirange type the range type it belongs to; a base type its `base` properties (an
  // extension's base types are not the schema's, and an array type belongs to its element).
  types: `
    SELECT n.nspname AS schema, t.typname AS name, t.typtype AS kind, t.typisdefined AS defined,
      t.typstorage AS storage, r.rngsubtype::regtype::text AS subtype,
      (SELECT collname FROM pg_collation WHERE oid = r.rngcollation) AS collation,
      (SELECT opcname FROM pg_opclass WHERE oid = r.rngsubopc) AS opclass,
      NULLIF(r.rngcanonical::regproc::text, '-') AS canonical,
      NULLIF(r.rngsubdiff::regproc::text, '-') AS subdiff,
      (SELECT m.typname FROM pg_type m WHERE m.oid = r.rngmultitypid) AS multirange,
      (SELECT rt.typname FROM pg_range rr JOIN pg_type rt ON rt.oid = rr.rngtypid
        WHERE rr.rngmultitypid = t.oid) AS range,
      CASE WHEN t.typtype = 'b' THEN json_build_object('length', t.typlen, 'byvalue', t.typbyval,
        'align', t.typalign, 'category', t.typcategory, 'preferred', t.typispreferred,
        'default', t.typdefault, 'delimiter', t.typdelim, 'collatable', t.typcollation <> 0,
        'element', t.typelem::regtype::text, 'input', t.typinput::regproc::text,
        'output', t.typoutput::regproc::text, 'receive', NULLIF(t.typreceive::regproc::text, '-'),
        'send', NULLIF(t.typsend::regproc::text, '-'),
        'typmodin', NULLIF(t.typmodin::regproc::text, '-'),
        'typmodout', NULLIF(t.typmodout::regproc::text, '-'),
        'analyze', NULLIF(t.typanalyze::regproc::text, '-'),
        'subscript', NULLIF(t.typsubscript::regproc::text, '-'),
        'array', t.typarray::regtype::text) END AS base
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_range r ON r.rngtypid = t.oid
    WHERE (NOT t.typisdefined OR t.typtype IN ('r', 'm') OR EXISTS (SELECT 1 FROM pg_class c
        WHERE c.oid = t.typrelid AND c.relkind = 'c')
        OR (t.typtype = 'b' AND t.typarray <> 0 AND NOT EXISTS (SELECT 1 FROM pg_depend d
          WHERE d.objid = t.oid AND d.deptype = 'e')))
      AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
  userMappings: `
    SELECT m.srvname AS server, m.usename AS role,
      (SELECT array_agg(o ORDER BY o COLLATE "C") FROM unnest(m.umoptions) o) AS options
    FROM pg_user_mappings m
    ORDER BY 1, 2`,
  views: `
    SELECT n.nspname AS schema, c.relname AS name, pg_get_viewdef(c.oid) AS definition,
      -- ADR 0061 Decision 3.1: check_option, security_barrier and security_invoker.
      (SELECT array_agg(o ORDER BY o COLLATE "C") FROM unnest(c.reloptions) o) AS options
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND ${userSchema("n.nspname")}
    ORDER BY 1, 2`,
} as const;

export type CatalogSnapshot = { readonly [K in keyof typeof queries]: readonly object[] };

/** Reads the catalog snapshot of the database `client` is connected to. */
export const catalogSnapshot = async (client: pg.Client): Promise<CatalogSnapshot> => {
  const entries: [string, readonly object[]][] = [];
  for (const [name, sql] of Object.entries(queries)) {
    // Plain objects, so that deepEqual compares values only.
    entries.push([name, (await client.query(sql)).rows.map((row: object) => ({ ...row }))]);
  }
  return Object.fromEntries(entries) as CatalogSnapshot;
};
