"use client";

import { cartCollectionStorageKey } from "./cart-collection";

/**
 * What one customer leaves in this browser: carts with their (possibly customer-group) prices in every market, and
 * the checkout's draft, pending order and guest confirmation. A sign-in or a sign-out drops all of it, so the next
 * person on the device never sees the previous one's lines, prices, address or order.
 */
const localPrefixes = [cartCollectionStorageKey, "akros-demo-cart-v3"] as const;
/** Checkout keys of `checkout-provider.tsx` and `guest-order-confirmation.tsx`, every market and cart. */
const sessionPrefixes = [
  "sf-checkout-v2",
  "sf-checkout-guest",
  "akros-ontos-pending:",
  "sf-guest-order",
] as const;

const removeByPrefix = (storage: Storage, prefixes: readonly string[]) => {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null && prefixes.some((prefix) => key.startsWith(prefix))) {
      keys.push(key);
    }
  }
  for (const key of keys) {
    storage.removeItem(key);
  }
};

const listeners = new Set<() => void>();

/** A mounted cart provider empties its carts in memory too; its next save then writes only empty carts. */
export const onCustomerDataReset = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Drops the previous customer's carts and checkout from this browser and from every mounted cart provider. */
export const resetCustomerData = (
  local: Storage | null = window.localStorage,
  session: Storage | null = window.sessionStorage,
) => {
  if (local !== null) {
    removeByPrefix(local, localPrefixes);
  }
  if (session !== null) {
    removeByPrefix(session, sessionPrefixes);
  }
  for (const listener of listeners) {
    listener();
  }
};
