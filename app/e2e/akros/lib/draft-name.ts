/**
 * Names of the draft carts this suite makes in the shared customer account. The shop stores no creation time for a cart,
 * so the name carries it: `AKROS-E2E-<time, base 36>-<token>`.
 */
const HOUR_MS = 3_600_000;
const NAME = /^AKROS-E2E-(?<time>[0-9a-z]{8})-[0-9a-f]{10}$/u;
/** The form without a time. Only versions of the suite from before this file made it, so no running test owns one. */
const UNTIMED_NAME = /^AKROS-E2E-[0-9a-f]{10}$/u;

export const draftName = (token: string, now = Date.now()): string => `AKROS-E2E-${now.toString(36)}-${token}`;

export function isOldDraft(name: string, now = Date.now()): boolean {
  const time = NAME.exec(name)?.groups?.['time'];
  return time === undefined ? UNTIMED_NAME.test(name) : now - Number.parseInt(time, 36) > HOUR_MS;
}

interface Collection {
  activeCartId: string;
  carts: { id: string; name: string }[];
}

/** The account's carts without this suite's old drafts; everything else stays as it is. Null when there is none. */
export function withoutOldDrafts<T extends Collection>(collection: T, now = Date.now()): T | null {
  const carts = collection.carts.filter(({ name }) => !isOldDraft(name, now));
  const [first] = carts;
  if (carts.length === collection.carts.length) return null;
  if (!first) throw new Error('The account holds only old test carts, and the shop requires one cart to stay');
  const activeCartId = carts.some(({ id }) => id === collection.activeCartId) ? collection.activeCartId : first.id;
  return { ...collection, activeCartId, carts };
}
