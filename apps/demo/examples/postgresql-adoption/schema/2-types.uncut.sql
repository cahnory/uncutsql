CREATE TYPE public."MockServerAction" AS ENUM ('CREATED', 'DELETED', 'ACTIVATED', 'DEACTIVATED');
CREATE TYPE public."ReqType" AS ENUM ('REST', 'GQL');
CREATE TYPE public."TeamAccessRole" AS ENUM ('OWNER', 'VIEWER', 'EDITOR');
CREATE TYPE public."WorkspaceType" AS ENUM ('USER', 'TEAM');