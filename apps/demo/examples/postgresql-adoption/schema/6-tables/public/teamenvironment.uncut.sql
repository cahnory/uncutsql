CREATE TABLE public."TeamEnvironment" (
  id TEXT NOT NULL,
  "teamID" TEXT NOT NULL,
  name TEXT NOT NULL,
  variables JSONB NOT NULL,
  CONSTRAINT "TeamEnvironment_pkey" PRIMARY KEY (id),
  CONSTRAINT "TeamEnvironment_teamID_fkey" FOREIGN KEY ("teamID") REFERENCES public."Team" (id) ON DELETE CASCADE ON UPDATE CASCADE
);