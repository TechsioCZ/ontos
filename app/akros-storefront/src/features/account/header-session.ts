"use client";

import { resetCustomerData } from "@/features/cart/reset-customer-data";
import { admitFromCart } from "@/features/cart/account-carts";
import { CUSTOMER_CART_HEADER } from "@/lib/opening-quote";
import { useSyncExternalStore } from "react";
import { Result, Schema } from "effect";

/** Who is signed in here: a customer, a person whose registration is not finished yet, or nobody. */
export type Session = "anonymous" | "enrollment" | "authenticated";

const decodeSession = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      account: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            email: Schema.optionalKey(Schema.String),
            id: Schema.String.check(Schema.isMinLength(1)),
          }),
        ),
      ),
      state: Schema.Literals(["anonymous", "enrollment", "authenticated"]),
    }),
  ),
);

/** `null` when it could not be read: unknown is never taken for "nobody signed in". */
const readSession = async (signal: AbortSignal) => {
  const response = await fetch("/api/ontos/account", { cache: "no-store", signal });
  if (!response.ok) {
    return null;
  }
  const decoded = decodeSession(await response.text());
  return Result.isSuccess(decoded) ? decoded.success : null;
};

/**
 * The header's sign-in state in every account state: a signed-in person whose account is not a customer yet still sees
 * that they are signed in, where their registration stands, and a way to sign out. One read serves every header entry;
 * a sign-in, a finished registration and a sign-out publish the change.
 */
const listeners = new Set<() => void>();
let current: Session | null = null;
let reading: AbortController | null = null;
let rechecking = false;
let checkoutAccount: { cartOwner?: string; email: string | null } | null = null;
let initialRead: ReturnType<typeof refreshHeaderSession> | null = null;

export const pendingInitialAdmission = () => initialRead;

const notify = (session: Session | null, accountEmail?: string, cartOwner?: string) => {
  initialRead = null;
  checkoutAccount = {
    cartOwner,
    email: session === "authenticated" && accountEmail !== "" ? (accountEmail ?? null) : null,
  };
  current = session;
  for (const listener of listeners) {
    listener();
  }
};

export const publishHeaderSession = (session: Session | null) => {
  reading?.abort();
  reading = null;
  notify(session);
};

/** Reads who is signed in again, for every mounted header entry. */
export const refreshHeaderSession = (fromCart = false) => {
  reading?.abort();
  initialRead = null;
  reading = new AbortController();
  const { signal } = reading;
  const load = async () => {
    let session = null;
    try {
      if (fromCart) {
        const id = await admitFromCart(signal);
        if (signal.aborted) {
          return null;
        }
        if (id) {
          notify("authenticated", undefined, id);
          return id;
        }
        // A refusal could mean an expired cookie or unfinished enrollment; only the portal knows.
      }
      session = await readSession(signal);
    } catch {
      // A failed admission stays unknown, never anonymous.
    }
    if (signal.aborted) {
      return null;
    }
    notify(session?.state ?? null, session?.account?.email);
    return session?.state === "authenticated" ? (session.account?.id ?? null) : null;
  };
  return { accountId: load(), fromCart, signal };
};

/** Browser only: the header of a cart check made while the page shows a customer. */
export const customerCartHeaders = (): Record<string, string> =>
  current === "authenticated" ? { [CUSTOMER_CART_HEADER]: "1" } : {};

/** The owner just refused this browser's session: a header still showing a customer asks again who is signed in. */
export const recheckRefusedSession = () => {
  if (current === "authenticated") {
    refreshHeaderSession();
  }
};

/**
 * A guest who comes back to this tab may have signed in in another one. A failed read tells nothing and changes nothing.
 * A customer's tab needs no such look: the owner refuses a session that ended (`recheckRefusedSession`).
 */
const recheckGuest = async () => {
  if (document.visibilityState !== "visible" || current !== "anonymous" || rechecking) {
    return;
  }
  rechecking = true;
  reading?.abort();
  reading = new AbortController();
  const { signal } = reading;
  try {
    const session = await readSession(signal);
    if (!signal.aborted && session !== null && session.state !== "anonymous") {
      notify(session.state, session.account?.email);
    }
  } catch {
    // Asked again on the next return.
  } finally {
    rechecking = false;
  }
};
const returned = () => {
  void recheckGuest();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    if (document.body.dataset.sfGuest === undefined) {
      initialRead = refreshHeaderSession(document.body.dataset.sfCartAdmission !== undefined);
    } else {
      // The document's request carried no session: the account route could only repeat that. It speaks for this first
      // read alone, never for a later sign-in.
      delete document.body.dataset.sfGuest;
      notify("anonymous");
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
      reading?.abort();
      reading = null;
      current = null;
      initialRead = null;
      checkoutAccount = null;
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

/** The checkout and header observe the same admission, including changes on login/logout. */
export const useCheckoutAccount = () =>
  useSyncExternalStore(
    subscribe,
    () => checkoutAccount,
    () => null,
  );

// A soft navigation from a catalogue page needs the email only when checkout opens.
export const loadCheckoutEmail = async (owner: string, signal: AbortSignal) => {
  let session = null;
  try {
    session = await readSession(signal);
  } catch {
    /* No admission. */
  }
  if (signal.aborted || checkoutAccount?.cartOwner !== owner) {
    return;
  }
  if (session?.state === "authenticated" && session.account?.id === owner) {
    notify("authenticated", session.account.email);
    return;
  }
  // The other tab may have changed accounts. Never join a new email to the old cart.
  if (session) {
    resetCustomerData();
  }
  notify(session?.state === "authenticated" ? null : (session?.state ?? null));
};
