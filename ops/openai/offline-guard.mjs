// Test runner only. A suite may replace this with an explicit in-memory fixture.
// Never load this into production. PostgreSQL access is unaffected.
globalThis.fetch = async () => { throw Error("OFFLINE_TEST_EXTERNAL_HTTP_FORBIDDEN"); };
