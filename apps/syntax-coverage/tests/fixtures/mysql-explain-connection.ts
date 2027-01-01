import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/explain-for-connection.html";

/**
 * EXPLAIN | DESCRIBE | DESC FOR CONNECTION against the proven second session, replacing the
 * catalog's literal-id probe. The serial native run proved a user-variable id is rejected (errno
 * 1064 near '@cov_explain_connection'), so the token sits inline in each probe and no setup is
 * needed: statementNeedsSecondConnection detects it in the statement itself, the native runner
 * renders the real numeric id into the probe, and analyze.ts renders the safe static literal 1
 * before parse and replay so the analyzer never sees the token. Each of the three alias probes gets
 * its own fresh target, destroyed in finally as for KILL. The focused native test and
 * administration validate run10 confirmed all three aliases against a running SELECT SLEEP(60).
 */
const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "{EXPLAIN | DESCRIBE | DESC} FOR CONNECTION connection_id",
          probes: [
            "EXPLAIN FOR CONNECTION {{secondConnectionId}};",
            "DESCRIBE FOR CONNECTION {{secondConnectionId}};",
            "DESC FOR CONNECTION {{secondConnectionId}};",
          ],
          reference,
        },
      ],
      title: "explain for connection second session",
    },
  ],
};

export default catalog;
