/** Owner identifiers are UUIDs, so one is the same identity whatever the case it is spelled in; this is its one spelling. */
export const canonicalIdentity = (identifier: string): string => identifier.toLowerCase();

export const sameIdentity = (left: string, right: string): boolean =>
  canonicalIdentity(left) === canonicalIdentity(right);
