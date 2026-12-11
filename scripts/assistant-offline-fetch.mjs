// Test preload: never sends model/user data outside the local machine.
const localFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("Offline test: external HTTP disabled");
  }
  return localFetch(input, init);
};
