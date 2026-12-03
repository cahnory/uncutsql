CREATE TABLE public."User" (
  uid TEXT NOT NULL,
  "displayName" TEXT,
  email TEXT,
  "photoURL" TEXT,
  "isAdmin" BOOLEAN NOT NULL DEFAULT FALSE,
  "refreshToken" TEXT,
  "currentRESTSession" JSONB,
  "currentGQLSession" JSONB,
  "createdOn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastLoggedOn" TIMESTAMP(3) WITH TIME ZONE,
  "lastActiveOn" TIMESTAMP(3) WITH TIME ZONE,
  "authUserId" UUID,
  CONSTRAINT "User_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES auth.users (id),
  CONSTRAINT "User_pkey" PRIMARY KEY (uid)
);
CREATE UNIQUE INDEX "User_email_key" ON public."User" (email);