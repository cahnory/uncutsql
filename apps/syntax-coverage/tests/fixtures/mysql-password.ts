import type { Catalog } from "../../src/catalog.ts";

/**
 * Current-account password changes on a disposable own server. Each probe runs on a fresh copy of
 * the template, so the changed password dies with its server and never reaches the main cluster or
 * the template. After the probe the old root password no longer opens fresh connections, so the
 * harness reuses the probe's still-authenticated ownAdmin session for readiness and cleanup
 * (mysql-native.ts ownReadiness) and own.stop falls back to SIGTERM; the focused native test
 * expects zero failures.
 */
const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "ALTER USER root@localhost IDENTIFIED BY 'cov_own_password'",
          ownServer:
            "the new root password is server-wide state that must die with a disposable server, and it refuses fresh root connections afterwards",
          probes: ["ALTER USER root@localhost IDENTIFIED BY 'cov_own_password';"],
          reference: "https://dev.mysql.com/doc/refman/8.4/en/alter-user.html",
        },
        {
          form: "SET PASSWORD TO RANDOM",
          ownServer:
            "the random root password is server-wide state that must die with a disposable server, and it refuses fresh root connections afterwards",
          probes: ["SET PASSWORD TO RANDOM;"],
          reference: "https://dev.mysql.com/doc/refman/8.4/en/set-password.html",
        },
      ],
      title: "own server password changes",
    },
  ],
};

export default catalog;
