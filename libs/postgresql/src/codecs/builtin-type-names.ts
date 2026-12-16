/*
 * The names of the types in PostgreSQL 18.7's `pg_catalog`, without array types: each array type
 * is `_` and its element's name (ADR 0028 Decision 1). The lists split them as ADR 0057
 * Decision 4 does: a column type is every type whose `typtype` is not `p`, system catalog row
 * types included; a pseudo-type (`typtype = 'p'`) is refused as a column type and stays valid as a
 * cast target. A native test asserts that the two lists together equal `pg_type`, and that the
 * pseudo-types are exactly the `typtype = 'p'` ones. A name in either list never reads as a user
 * type.
 */

const words = (text: string): readonly string[] => Object.freeze(text.trim().split(/\s+/));

/** The `pg_catalog` pseudo-types (`typtype = 'p'`), without `_record` and the other arrays. */
export const pseudoTypes = Object.freeze([
  "any",
  "anyarray",
  "anycompatible",
  "anycompatiblearray",
  "anycompatiblemultirange",
  "anycompatiblenonarray",
  "anycompatiblerange",
  "anyelement",
  "anyenum",
  "anymultirange",
  "anynonarray",
  "anyrange",
  "cstring",
  "event_trigger",
  "fdw_handler",
  "index_am_handler",
  "internal",
  "language_handler",
  "pg_ddl_command",
  "record",
  "table_am_handler",
  "trigger",
  "tsm_handler",
  "unknown",
  "void",
] as const);

export type PseudoTypeKey = (typeof pseudoTypes)[number];

/**
 * The row types of the system catalogs and views (`pg_class`, `pg_stat_activity`, …). Each is a
 * column type whose value the model does not interpret and whose attributes it does not hold.
 */
export const catalogRowTypes = Object.freeze([
  "pg_aggregate",
  "pg_aios",
  "pg_am",
  "pg_amop",
  "pg_amproc",
  "pg_attrdef",
  "pg_attribute",
  "pg_auth_members",
  "pg_authid",
  "pg_available_extension_versions",
  "pg_available_extensions",
  "pg_backend_memory_contexts",
  "pg_cast",
  "pg_class",
  "pg_collation",
  "pg_config",
  "pg_constraint",
  "pg_conversion",
  "pg_cursors",
  "pg_database",
  "pg_db_role_setting",
  "pg_default_acl",
  "pg_depend",
  "pg_description",
  "pg_enum",
  "pg_event_trigger",
  "pg_extension",
  "pg_file_settings",
  "pg_foreign_data_wrapper",
  "pg_foreign_server",
  "pg_foreign_table",
  "pg_group",
  "pg_hba_file_rules",
  "pg_ident_file_mappings",
  "pg_index",
  "pg_indexes",
  "pg_inherits",
  "pg_init_privs",
  "pg_language",
  "pg_largeobject",
  "pg_largeobject_metadata",
  "pg_locks",
  "pg_matviews",
  "pg_namespace",
  "pg_opclass",
  "pg_operator",
  "pg_opfamily",
  "pg_parameter_acl",
  "pg_partitioned_table",
  "pg_policies",
  "pg_policy",
  "pg_prepared_statements",
  "pg_prepared_xacts",
  "pg_proc",
  "pg_publication",
  "pg_publication_namespace",
  "pg_publication_rel",
  "pg_publication_tables",
  "pg_range",
  "pg_replication_origin",
  "pg_replication_origin_status",
  "pg_replication_slots",
  "pg_rewrite",
  "pg_roles",
  "pg_rules",
  "pg_seclabel",
  "pg_seclabels",
  "pg_sequence",
  "pg_sequences",
  "pg_settings",
  "pg_shadow",
  "pg_shdepend",
  "pg_shdescription",
  "pg_shmem_allocations",
  "pg_shmem_allocations_numa",
  "pg_shseclabel",
  "pg_stat_activity",
  "pg_stat_all_indexes",
  "pg_stat_all_tables",
  "pg_stat_archiver",
  "pg_stat_bgwriter",
  "pg_stat_checkpointer",
  "pg_stat_database",
  "pg_stat_database_conflicts",
  "pg_stat_gssapi",
  "pg_stat_io",
  "pg_stat_progress_analyze",
  "pg_stat_progress_basebackup",
  "pg_stat_progress_cluster",
  "pg_stat_progress_copy",
  "pg_stat_progress_create_index",
  "pg_stat_progress_vacuum",
  "pg_stat_recovery_prefetch",
  "pg_stat_replication",
  "pg_stat_replication_slots",
  "pg_stat_slru",
  "pg_stat_ssl",
  "pg_stat_subscription",
  "pg_stat_subscription_stats",
  "pg_stat_sys_indexes",
  "pg_stat_sys_tables",
  "pg_stat_user_functions",
  "pg_stat_user_indexes",
  "pg_stat_user_tables",
  "pg_stat_wal",
  "pg_stat_wal_receiver",
  "pg_stat_xact_all_tables",
  "pg_stat_xact_sys_tables",
  "pg_stat_xact_user_functions",
  "pg_stat_xact_user_tables",
  "pg_statio_all_indexes",
  "pg_statio_all_sequences",
  "pg_statio_all_tables",
  "pg_statio_sys_indexes",
  "pg_statio_sys_sequences",
  "pg_statio_sys_tables",
  "pg_statio_user_indexes",
  "pg_statio_user_sequences",
  "pg_statio_user_tables",
  "pg_statistic",
  "pg_statistic_ext",
  "pg_statistic_ext_data",
  "pg_stats",
  "pg_stats_ext",
  "pg_stats_ext_exprs",
  "pg_subscription",
  "pg_subscription_rel",
  "pg_tables",
  "pg_tablespace",
  "pg_timezone_abbrevs",
  "pg_timezone_names",
  "pg_transform",
  "pg_trigger",
  "pg_ts_config",
  "pg_ts_config_map",
  "pg_ts_dict",
  "pg_ts_parser",
  "pg_ts_template",
  "pg_type",
  "pg_user",
  "pg_user_mapping",
  "pg_user_mappings",
  "pg_views",
  "pg_wait_events",
] as const);

export type CatalogRowType = (typeof catalogRowTypes)[number];

/** The `pg_catalog` names of the non-pseudo types that are not system catalog row types. */
const baseColumnTypes: readonly string[] = words(`
  aclitem bit bool box bpchar bytea char cid cidr circle date float4 float8 gtsvector inet int2
  int2vector int4 int8 interval json jsonb jsonpath line lseg macaddr macaddr8 money name numeric
  oid oidvector path pg_brin_bloom_summary pg_brin_minmax_multi_summary pg_dependencies pg_lsn
  pg_mcv_list pg_ndistinct pg_node_tree pg_snapshot point polygon refcursor regclass regcollation
  regconfig regdictionary regnamespace regoper regoperator regproc regprocedure regrole regtype
  text tid time timestamp timestamptz timetz tsquery tsvector txid_snapshot uuid varbit varchar
  xid xid8 xml
  int4range int8range numrange tsrange tstzrange daterange int4multirange int8multirange
  nummultirange tsmultirange tstzmultirange datemultirange
`);

/** The `pg_catalog` names of the column types: every type that is not a pseudo-type. */
export const columnBuiltinTypes: readonly string[] = Object.freeze([
  ...baseColumnTypes,
  ...catalogRowTypes,
]);

/** The `pg_catalog` names of the pseudo-types, refused as column types. */
export const pseudoBuiltinTypes: readonly string[] = pseudoTypes;

/** The types that have no array type: PostgreSQL refuses `pg_node_tree[]` and `void[]`. */
export const typesWithoutArray: readonly string[] = words(`
  any anyarray anycompatible anycompatiblearray anycompatiblemultirange anycompatiblenonarray
  anycompatiblerange anyelement anyenum anymultirange anynonarray anyrange event_trigger
  fdw_handler index_am_handler internal language_handler pg_brin_bloom_summary
  pg_brin_minmax_multi_summary pg_ddl_command pg_dependencies pg_mcv_list pg_ndistinct
  pg_node_tree table_am_handler trigger tsm_handler unknown void
`);
