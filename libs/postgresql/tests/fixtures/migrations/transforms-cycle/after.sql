CREATE FUNCTION fa(internal) RETURNS internal LANGUAGE internal STABLE AS 'int4abs';
CREATE TRANSFORM FOR integer LANGUAGE internal (FROM SQL WITH FUNCTION fa(internal));
CREATE OR REPLACE FUNCTION fa(internal) RETURNS internal LANGUAGE internal STABLE TRANSFORM FOR TYPE integer AS 'int4abs';
CREATE TABLE t (a integer);
