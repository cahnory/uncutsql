CREATE TABLE public."MockServerActivity" (
  id TEXT NOT NULL,
  "mockServerID" TEXT NOT NULL,
  action public."MockServerAction" NOT NULL,
  "performedBy" TEXT,
  "performedAt" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MockServerActivity_mockServerID_fkey" FOREIGN KEY ("mockServerID") REFERENCES public."MockServer" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MockServerActivity_pkey" PRIMARY KEY (id)
);
CREATE INDEX "MockServerActivity_mockServerID_idx" ON public."MockServerActivity" ("mockServerID");