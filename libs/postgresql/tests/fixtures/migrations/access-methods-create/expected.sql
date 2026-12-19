BEGIN;
CREATE ACCESS METHOD my_index TYPE INDEX HANDLER pg_catalog.bthandler;
CREATE ACCESS METHOD my_table TYPE TABLE HANDLER pg_catalog.heap_tableam_handler;
CREATE TABLE public.u (
  b INTEGER
) USING my_table;
COMMIT;
