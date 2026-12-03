CREATE TABLE public."VerificationToken" (
  "deviceIdentifier" TEXT NOT NULL,
  token TEXT NOT NULL,
  "userUid" TEXT NOT NULL,
  "expiresOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL,
  CONSTRAINT "VerificationToken_userUid_fkey" FOREIGN KEY ("userUid") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "VerificationToken_deviceIdentifier_token_key" ON public."VerificationToken" ("deviceIdentifier", token);
CREATE UNIQUE INDEX "VerificationToken_token_key" ON public."VerificationToken" (token);