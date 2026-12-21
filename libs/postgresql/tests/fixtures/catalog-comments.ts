// One object of each catalog kind that `COMMENT ON` names, and a comment on each.

export const catalog = `
CREATE FUNCTION obj_from_sql(internal) RETURNS internal LANGUAGE internal IMMUTABLE STRICT AS 'int4recv';
CREATE FUNCTION obj_to_sql(internal) RETURNS int LANGUAGE internal IMMUTABLE STRICT AS 'int4recv';
CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal), TO SQL WITH FUNCTION obj_to_sql(internal));
CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler;
CREATE TYPE obj_enum AS ENUM ('a');
CREATE CAST (obj_enum AS int) WITH INOUT;
CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8;
CREATE FOREIGN DATA WRAPPER obj_fdw;
CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw;
CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv;
CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int);
CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS OPERATOR 1 <;
CREATE OPERATOR FAMILY obj_opf USING btree;
CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler;
CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER = default);
CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple);
CREATE TEXT SEARCH PARSER obj_prs (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);
CREATE TEXT SEARCH TEMPLATE obj_tmpl (LEXIZE = dsimple_lexize);
`;

export const catalogComments = `${catalog}
COMMENT ON ACCESS METHOD obj_am IS 'access method';
COMMENT ON CAST (obj_enum AS int) IS 'cast';
COMMENT ON CONVERSION obj_conv IS 'conversion';
COMMENT ON FOREIGN DATA WRAPPER obj_fdw IS 'wrapper';
COMMENT ON FOREIGN TABLE obj_ft IS 'foreign table';
COMMENT ON COLUMN obj_ft.a IS 'foreign column';
COMMENT ON OPERATOR ===(int, int) IS 'operator';
COMMENT ON OPERATOR CLASS obj_opc USING btree IS 'class';
COMMENT ON OPERATOR FAMILY obj_opf USING btree IS 'family';
COMMENT ON PROCEDURAL LANGUAGE obj_lang IS 'language';
COMMENT ON SERVER obj_srv IS 'server';
COMMENT ON TEXT SEARCH CONFIGURATION obj_cfg IS 'configuration';
COMMENT ON TEXT SEARCH DICTIONARY obj_dict IS 'dictionary';
COMMENT ON TEXT SEARCH PARSER obj_prs IS 'parser';
COMMENT ON TEXT SEARCH TEMPLATE obj_tmpl IS 'template';
COMMENT ON TRANSFORM FOR int LANGUAGE plpgsql IS 'transform';
`;
