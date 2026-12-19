CREATE TABLE t (a integer);
CREATE ACCESS METHOD my_index TYPE INDEX HANDLER bthandler;
CREATE ACCESS METHOD my_table TYPE TABLE HANDLER heap_tableam_handler;
CREATE TABLE u (b integer) USING my_table;
