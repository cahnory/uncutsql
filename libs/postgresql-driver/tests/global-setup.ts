// One embedded PostgreSQL server for the whole test run, shared by the test files (see globalSetup).
export { globalSetup, globalTeardown } from "@uncutsql/postgresql/native-testing";
