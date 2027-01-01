import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/kill.html";

/**
 * KILL against a real second session, so no probe names a known-invalid id. The harness recognizes
 * {{secondConnectionId}} in the setup: per statement it opens a disposable target connection on the
 * same server and database, reads its numeric CONNECTION_ID(), starts SELECT SLEEP(60) on it and
 * polls INFORMATION_SCHEMA.PROCESSLIST until the query is visible, then renders the token to that
 * id. The setup stashes the id in a user variable and each probe kills the live target query or
 * connection; the harness destroys the target and awaits its query in finally, so no session leaks.
 * Whether 8.4 accepts a user variable as the KILL id is confirmed by the focused native test.
 */
const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "KILL [CONNECTION | QUERY] @cov_kill_id",
          probes: [
            "KILL QUERY @cov_kill_id;",
            "KILL @cov_kill_id;",
            "KILL CONNECTION @cov_kill_id;",
          ],
          reference,
          setup: "SET @cov_kill_id = {{secondConnectionId}};",
        },
      ],
      title: "kill second session",
    },
  ],
};

export default catalog;
