"use client";

import { useSyncExternalStore } from "react";
import { Result, Schema } from "effect";

/** Who is signed in here: a customer, a person whose registration is not finished yet, or nobody. */
export type Session = "anonymous" | "enrollment" | "authenticated";

const decodeSession = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({ state: Schema.Literals(["anonymous", "enrollment", "authenticated"]) }),
  ),
);

/** `null` when it could not be read: unknown is never taken for "nobody signed in". */
const readSession = async (signal: AbortSignal): Promise<Session | null> => {
  const response = await fetch("/api/ontos/account", { cache: "no-store", signal });
  if (!response.ok) {
    return null;
  }
  const decoded = decodeSession(await response.text());
  return Result.isSuccess(decoded) ? decoded.success.state : null;
};

const loadSession = async (signal: AbortSignal, receive: (session: Session | null) => void) => {
  let session: Session | null = null;
  try {
    session = await readSession(signal);
  } catch {
    // Unknown: the header offers sign-in, and a sign-in from an unknown state keeps nothing of this browser.
  }
  if (!signal.aborted) {
    receive(session);
  }
};

/**
 * The header's sign-in state in every account state: a signed-in person whose account is not a customer yet still sees
 * that they are signed in, where their registration stands, and a way to sign out. One read serves every header entry;
 * a sign-in, a finished registration and a sign-out publish the change.
 */
const listeners = new Set<() => void>();
let current: Session | null = null;
let reading: AbortController | null = null;

export const publishHeaderSession = (session: Session | null) => {
  current = session;
  for (const listener of listeners) {
    listener();
  }
};

/** Reads who is signed in again, for every mounted header entry. */
export const refreshHeaderSession = () => {
  reading?.abort();
  reading = new AbortController();
  void loadSession(reading.signal, publishHeaderSession);
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (listeners.size === 1) {
    refreshHeaderSession();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      reading?.abort();
      reading = null;
      current = null;
    }
  };
};

/**
 * Whether this browser is known to have been a guest's: a sign-in then keeps the guest's carts and checkout. Anything
 * else (a signed-in person, or a state that could not be read) is somebody else's data for the person signing in.
 */
export const browserIsGuest = (): boolean => current === "anonymous";

/** `null` until the first read answers, and on the server. */
export const useHeaderSession = (): Session | null =>
  useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
