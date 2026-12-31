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
interface SessionAccount {
  cartOwner?: string;
  email: string | null;
  id?: string;
}
let current: Session | null = null;
let checkoutAccount: SessionAccount | null = null;
let initialRead: ReturnType<typeof startRead> | null = null;

/** How long a read may keep a returning shopper waiting for its answer before the next return asks again. */
const READ_LIMIT_MS = 10_000;
let reading: { controller: AbortController; since: number } | null = null;
// Reads are numbered as they start: an answer older than the one on screen says nothing any more.
let started = 0;
let answered = 0;

const beginRead = () => {
  const read = { controller: new AbortController(), since: performance.now() };
  reading = read;
  started += 1;
  const order = started;
  return {
    end: () => {
      if (reading === read) {
        reading = null;
      }
    },
    signal: read.controller.signal,
    /** Whether this answer may still be shown; it then outdates every read that started earlier. */
    speaks: () => {
      if (read.controller.signal.aborted || order < answered) {
        return false;
      }
      answered = order;
      return true;
    },
  };
};
/** Who is signed in changes here and now: no read that started before knows about it. */
const voidReads = () => {
  reading?.controller.abort();
  reading = null;
  answered = started + 1;
};

export const pendingInitialAdmission = () => initialRead;

const notify = (session: Session | null, account?: Partial<SessionAccount>) => {
  initialRead = null;
  const signedIn = session === "authenticated" ? account : undefined;
  checkoutAccount = {
    cartOwner: signedIn?.cartOwner,
    email: signedIn?.email === "" ? null : (signedIn?.email ?? null),
    id: signedIn?.id,
  };
  current = session;
  for (const listener of listeners) {
    listener();
  }
};

/**
 * Whose checkout this tab keeps. It lies beside the draft in the tab's own storage, so a page loaded after somebody
 * else signed in still knows that the draft is not theirs. It only ever decides what to drop, never what to show.
 */
const personKey = "sf-tab-person";
const enrolling = "enrollment";
const personOf = (session: Session, id?: string) =>
  session === "authenticated" ? `account:${id ?? ""}` : session;
const readPerson = () => {
  try {
    return window.sessionStorage.getItem(personKey);
  } catch {
    // Without tab storage there is no draft either.
    return null;
  }
};
const writePerson = (person: string | null) => {
  try {
    if (person === null) {
      window.sessionStorage.removeItem(personKey);
    } else {
      window.sessionStorage.setItem(personKey, person);
    }
  } catch {
    // As above.
  }
};

/**
 * Drops the cart and checkout of the person this tab knew when somebody else is here now, before anything of theirs is
 * shown. A guest who signs in keeps both, as the sign-in promises. The browser's shared storage stays: it may already
 * hold the next guest's cart. Returns whether a signed-in person left.
 */
const admitPerson = (session: Session, id: string | undefined, sameSession: boolean) => {
  const previous = readPerson();
  const person = personOf(session, id);
  writePerson(person);
  const left =
    previous !== null &&
    previous !== "anonymous" &&
    previous !== person &&
    !(sameSession && previous === enrolling);
  if (left) {
    resetCustomerData(null);
  }
  return left;
};

/** The caller has dealt with the previous person's data; `null` leaves the next read to say who is here. */
export const publishHeaderSession = (session: Session | null) => {
  voidReads();
  writePerson(session === null ? null : personOf(session));
  notify(session);
};

const startRead = (fromCart: boolean, sameSession: boolean) => {
  voidReads();
  initialRead = null;
  const read = beginRead();
  const { signal } = read;
  const load = async () => {
    let session = null;
    try {
      if (fromCart) {
        const id = await admitFromCart(signal);
        if (signal.aborted) {
          return null;
        }
        if (id) {
          if (read.speaks()) {
            admitPerson("authenticated", id, sameSession);
            notify("authenticated", { cartOwner: id, id });
          }
          return id;
        }
        // A refusal could mean an expired cookie or unfinished enrollment; only the portal knows.
      }
      session = await readSession(signal);
    } catch {
      // A failed admission stays unknown, never anonymous.
    } finally {
      read.end();
    }
    if (signal.aborted) {
      return null;
    }
    if (read.speaks()) {
      if (session !== null) {
        admitPerson(session.state, session.account?.id, sameSession);
      }
      notify(session?.state ?? null, session?.account ?? undefined);
    }
    return session?.state === "authenticated" ? (session.account?.id ?? null) : null;
  };
  return { accountId: load(), fromCart, signal };
};

/** This tab has just signed in or finished a registration: reads who that is, for every mounted header entry. */
export const refreshHeaderSession = (fromCart = false) => startRead(fromCart, true);

/** Browser only: the header of a cart check made while the page shows a customer. */
export const customerCartHeaders = (): Record<string, string> =>
  current === "authenticated" ? { [CUSTOMER_CART_HEADER]: "1" } : {};

/** `left`: a signed-in person is gone, so nothing they typed or saw may stay on the page. */
type PersonListener = (left: boolean) => void;
const personListeners = new Set<PersonListener>();
/** Somebody else turned out to be signed in than the open page was made for. */
export const onPersonChange = (listener: PersonListener): (() => void) => {
  personListeners.add(listener);
  return () => {
    personListeners.delete(listener);
  };
};

const accept = ({ account, state }: NonNullable<Awaited<ReturnType<typeof readSession>>>) => {
  const id = account?.id;
  if (state === current && id === checkoutAccount?.id) {
    // The same person: nothing on the page moves.
    return;
  }
  const left = admitPerson(state, id, false);
  notify(state, account ?? undefined);
  for (const listener of personListeners) {
    listener(left);
  }
};

/** Asks who is signed in now, whoever the page shows. A failed read tells nothing and changes nothing. */
const recheck = async () => {
  if (reading !== null && performance.now() - reading.since < READ_LIMIT_MS) {
    // Its answer serves this question as well. It may be a sign-in's own read, so it is never cut short.
    return;
  }
  const read = beginRead();
  try {
    const session = await readSession(read.signal);
    if (session !== null && read.speaks()) {
      accept(session);
    }
  } catch {
    // Asked again on the next return.
  } finally {
    read.end();
  }
};

/** The owner just refused this browser's session: a header still showing a customer asks again who is signed in. */
export const recheckRefusedSession = () => {
  if (current === "authenticated") {
    void recheck();
  }
};

/** Cookies are shared: another tab may have signed out, in or over since the shopper last looked at this one. */
const returned = () => {
  if (document.visibilityState === "visible") {
    void recheck();
  }
};
/** A page restored by the back button is as old as the visit, and a read frozen with it may never answer. */
const restored = (event: PageTransitionEvent) => {
  if (event.persisted) {
    reading = null;
    void recheck();
  }
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    window.addEventListener("pageshow", restored);
    if (document.body.dataset.sfGuest === undefined) {
      initialRead = startRead(document.body.dataset.sfCartAdmission !== undefined, false);
    } else {
      // The document's request carried no session: the account route could only repeat that. It speaks for this first
      // read alone, never for a later sign-in.
      delete document.body.dataset.sfGuest;
      admitPerson("anonymous", undefined, false);
      notify("anonymous");
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
      window.removeEventListener("pageshow", restored);
      voidReads();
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
  if (session === null) {
    notify(null);
  } else if (session.state === "authenticated" && session.account?.id === owner) {
    notify("authenticated", session.account);
  } else {
    // The other tab may have changed accounts. Never join a new email to the old cart.
    accept(session);
  }
};
