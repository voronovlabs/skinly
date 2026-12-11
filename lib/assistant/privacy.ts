/** Last-mile minimization before an external model call. Original DB text stays local. */
const PRIVATE_KEYS = new Set([
  "userid", "anonymousid", "guestid", "email", "phone", "phonenumber",
  "fullname", "username", "password", "passwordhash", "token", "accesstoken",
  "refreshtoken", "authorization", "apikey", "sessionid", "factid", "stack",
]);

export function redactOutboundText(text: string): string {
  return text
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email removed]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[secret removed]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[token removed]")
    .replace(/\+\d[\d ()-]{8,24}\d/g, "[phone removed]");
}

export function minimizeToolData(value: unknown): unknown {
  if (typeof value === "string") return redactOutboundText(value);
  if (Array.isArray(value)) return value.map(minimizeToolData);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) =>
      !PRIVATE_KEYS.has(key.replace(/[_-]/g, "").toLowerCase()),
    ).map(([key, item]) => [key, minimizeToolData(item)]));
  }
  return value;
}

export function minimizeToolOutput(text: string): string {
  try { return JSON.stringify(minimizeToolData(JSON.parse(text))); }
  catch { return redactOutboundText(text); }
}
