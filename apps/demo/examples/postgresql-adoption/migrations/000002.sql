-- uncutsql-chain v1 b64c282e2d1e0fe6417729840eb2e70f18067be2a7062cd148f805e7b715ac46 87db49f7f496ac345e3a2be159ee027cd78347b3b185c9a107a4ae79824193f7
-- uncutsql-down v1
-- | -- WARNING: Dropping column public.User.authUserId removes its data.
-- | BEGIN;
-- | LOCK TABLE public."User" IN ACCESS EXCLUSIVE MODE;
-- | CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
-- | INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.User.authUserId contains data', 1 FROM public."User" WHERE "authUserId" IS NOT NULL LIMIT 1;
-- | DROP TABLE pg_temp."__uncutsql_drop_guard";
-- | ALTER TABLE public."User" DROP CONSTRAINT "User_authUserId_fkey";
-- | ALTER TABLE public."User" DROP COLUMN "authUserId";
-- | COMMIT;
-- uncutsql-up
BEGIN;
ALTER TABLE public."User" ADD COLUMN "authUserId" UUID;
ALTER TABLE public."User" ADD CONSTRAINT "User_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES auth.users (id);
COMMIT;
