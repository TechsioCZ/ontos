/** A Host header's name alone: lower case, without its port or trailing dot. */
export const hostname = (host: string) =>
  host.trim().toLowerCase().replace(/:\d+$/u, "").replace(/\.$/u, "");
