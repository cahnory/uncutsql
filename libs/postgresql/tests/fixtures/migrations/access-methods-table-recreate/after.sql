CREATE FUNCTION am_handler1(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
CREATE FUNCTION am_handler2(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
CREATE ACCESS METHOD my_table TYPE TABLE HANDLER am_handler2;
CREATE TABLE kept (id integer) USING my_table;
CREATE TABLE leaves (id integer);
CREATE TABLE joins (id integer) USING my_table;
CREATE TABLE added (id integer) USING my_table;
CREATE MATERIALIZED VIEW kept_view USING my_table AS SELECT 1 AS id;
