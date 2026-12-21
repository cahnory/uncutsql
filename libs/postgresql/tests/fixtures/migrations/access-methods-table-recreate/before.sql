CREATE FUNCTION am_handler1(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
CREATE ACCESS METHOD my_table TYPE TABLE HANDLER am_handler1;
CREATE TABLE kept (id integer) USING my_table;
CREATE TABLE leaves (id integer) USING my_table;
CREATE TABLE joins (id integer);
CREATE MATERIALIZED VIEW kept_view USING my_table AS SELECT 1 AS id;
