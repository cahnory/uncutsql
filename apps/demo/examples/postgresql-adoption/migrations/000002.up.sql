-- uncutsql-chain v1 66451e626ab135336aebc0a8c5e828b6f8c9bb6d76e869e537f81ecaa5db12f4 87db49f7f496ac345e3a2be159ee027cd78347b3b185c9a107a4ae79824193f7
BEGIN;
ALTER TABLE public."User" ADD COLUMN "authUserId" UUID;
ALTER TABLE public."User" ADD CONSTRAINT "User_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES auth.users (id);
COMMIT;
