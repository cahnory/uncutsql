CREATE TABLE public."MockServerLog" (
  id TEXT NOT NULL,
  "mockServerID" TEXT NOT NULL,
  "requestMethod" TEXT NOT NULL,
  "requestPath" TEXT NOT NULL,
  "requestHeaders" JSONB NOT NULL,
  "requestBody" JSONB,
  "requestQuery" JSONB,
  "responseStatus" INTEGER NOT NULL,
  "responseHeaders" JSONB NOT NULL,
  "responseBody" JSONB,
  "responseTime" INTEGER NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "executedAt" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MockServerLog_mockServerID_fkey" FOREIGN KEY ("mockServerID") REFERENCES public."MockServer" (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MockServerLog_pkey" PRIMARY KEY (id)
);
CREATE INDEX "MockServerLog_mockServerID_executedAt_idx" ON public."MockServerLog" ("mockServerID", "executedAt");
CREATE INDEX "MockServerLog_mockServerID_idx" ON public."MockServerLog" ("mockServerID");