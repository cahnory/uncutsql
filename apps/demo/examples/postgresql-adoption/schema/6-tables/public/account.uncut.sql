CREATE TABLE public."Account" (
  id TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  provider TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  "providerRefreshToken" TEXT,
  "providerAccessToken" TEXT,
  "providerScope" TEXT,
  "loggedIn" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Account_pkey" PRIMARY KEY (id),
  CONSTRAINT "Account_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User" (uid) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Account_provider_providerAccountId_key" ON public."Account" (provider, "providerAccountId");