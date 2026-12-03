"use client";

import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { Exit, Fiber } from "effect";
import type { Effect } from "effect";
import type { HttpClient } from "effect/http";
import { clientRuntime } from "@/ontos/client-runtime";
import type { CustomerAddressesView } from "@/ontos/customer-addresses-client";
import type { CustomerOrdersView } from "@/ontos/customer-orders";
import type { CustomerProfilePageState } from "@/ontos/customer-profile";

const retentionMs = 60_000;
const loading = { state: "loading" } as const;
interface ReadResult {
  state: string;
}
type Read<T> = () => Effect.Effect<T, never, HttpClient.HttpClient>;
interface Entry<T> {
  readAt: number;
  result: T;
  seed: T | undefined;
}

const createReads = <T extends ReadResult>(unavailable: T) => {
  const entries = new Map<string, Entry<T>>();
  const inFlight = new Map<string, Fiber.Fiber<T>>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const fresh = (key: string) => {
    const entry = entries.get(key);
    return entry?.result.state === "ready" && Date.now() - entry.readAt < retentionMs
      ? entry.result
      : null;
  };
  const retainsReady = (key: string, result: T) =>
    result.state === "unavailable" && entries.get(key)?.result.state === "ready";
  const interrupt = (key: string) => {
    const fiber = inFlight.get(key);
    if (fiber !== undefined) {
      inFlight.delete(key);
      clientRuntime.runFork(Fiber.interrupt(fiber));
    }
  };
  const store = (key: string, result: T, seed = entries.get(key)?.seed) => {
    entries.delete(key);
    entries.set(key, { readAt: Date.now(), result, seed });
    const oldest = entries.keys().next();
    if (entries.size > 24 && oldest.done === false) {
      entries.delete(oldest.value);
    }
    notify();
  };
  const start = (key: string, read: Read<T>, force = false) => {
    if (!force && (inFlight.has(key) || fresh(key) !== null)) {
      return;
    }
    interrupt(key);
    const fiber = clientRuntime.runFork(read());
    inFlight.set(key, fiber);
    fiber.addObserver((exit) => {
      if (inFlight.get(key) === fiber) {
        inFlight.delete(key);
        const result = Exit.isSuccess(exit) ? exit.value : unavailable;
        if (!retainsReady(key, result)) {
          store(key, result);
        }
      }
    });
  };
  return {
    clear: () => {
      for (const key of inFlight.keys()) {
        interrupt(key);
      }
      entries.clear();
      notify();
    },
    fresh,
    get: (key: string) => entries.get(key)?.result ?? null,
    seed: (key: string, result: T) => {
      if (entries.get(key)?.seed === result || retainsReady(key, result)) {
        return false;
      }
      interrupt(key);
      store(key, result, result);
      return true;
    },
    start,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export const createAccountReads = () => {
  const profile = createReads<CustomerProfilePageState>({ state: "unavailable" });
  const addresses = createReads<CustomerAddressesView>({ state: "unavailable" });
  const orders = createReads<CustomerOrdersView>({ state: "unavailable" });
  return {
    addresses,
    clear: () => {
      profile.clear();
      addresses.clear();
      orders.clear();
    },
    orders,
    profile,
  };
};

export const useAccountRead = <T extends ReadResult>(
  cache: ReturnType<typeof createReads<T>>,
  key: string,
  active: boolean,
  read: Read<T>,
  seed?: T,
) => {
  const [origin, setOrigin] = useState({ cache, seed });
  const newSeed = seed !== undefined && origin.seed !== seed;
  if (newSeed) {
    setOrigin({ cache, seed });
  }
  const ownedSeed = newSeed || origin.cache === cache ? (seed ?? null) : null;
  const cached = useSyncExternalStore(
    cache.subscribe,
    () => cache.get(key),
    () => null,
  );
  const load = useEffectEvent((currentCache: typeof cache, readKey: string, initial: T | null) => {
    if (initial === null || !currentCache.seed(readKey, initial)) {
      currentCache.start(readKey, read);
    }
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      if (active) {
        load(cache, key, ownedSeed);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [active, cache, key, ownedSeed]);
  return {
    refresh: () => cache.start(key, read, true),
    state: cached ?? ownedSeed ?? loading,
  };
};
