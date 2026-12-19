CREATE FUNCTION fa(internal) RETURNS internal LANGUAGE internal STABLE AS 'int4abs';
CREATE FUNCTION tb(internal) RETURNS integer LANGUAGE internal STABLE AS 'int4abs';
CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal), TO SQL WITH FUNCTION tb(internal));
CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE integer AS 'begin return 1; end';
