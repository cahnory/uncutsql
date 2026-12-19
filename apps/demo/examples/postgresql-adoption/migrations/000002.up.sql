-- uncutsql-chain v1 5b6d537d5535f712935f0f197757d40535a8404dd2566236677fff36c837fd45 4c411680dc80f411fd377a2d55bf8b072fe115ce5ae2fdedb46cb5a1dcbcd98e
BEGIN;
ALTER TABLE public."User" ADD COLUMN "authUserId" UUID;
ALTER TABLE public."User" ADD CONSTRAINT "User_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES auth.users (id);
COMMIT;
