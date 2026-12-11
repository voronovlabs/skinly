// Test runner only. A suite may replace this with an explicit in-memory fixture.
// Never load this into production. PostgreSQL access is unaffected.
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return localFetch(input, init);
  throw Error("OFFLINE_TEST_EXTERNAL_HTTP_FORBIDDEN");
};
