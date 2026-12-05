-- WARNING: Dropping column public.User.authUserId removes its data.
BEGIN;
LOCK TABLE public."User" IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.User.authUserId contains data', 1 FROM public."User" WHERE "authUserId" IS NOT NULL LIMIT 1;
DROP TABLE pg_temp."__uncutsql_drop_guard";
ALTER TABLE public."User" DROP CONSTRAINT "User_authUserId_fkey";
ALTER TABLE public."User" DROP COLUMN "authUserId";
COMMIT;