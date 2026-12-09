"use client";

import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Cache, Effect, Match, Result, Schema } from "effect";
import { HttpApiClient } from "effect/http-api";
import { CheckoutApi, CheckoutRequestSchema } from "@/ontos/checkout";
import type { CheckoutResult } from "@/ontos/checkout";
import type { CheckoutOptions } from "@/ontos/checkout-server";
import type { CartQuoteRequest, CartScope } from "@/ontos/cart-quote";
import { clientRuntime } from "@/ontos/client-runtime";
import { useCart } from "./cart-provider";
import {
  cartLineSnapshot,
  checkoutGuardKey,
  markCheckoutCompleted,
  readCheckoutGuard,
  removeCheckoutGuard,
  sameCheckoutLines,
  saveCheckoutGuard,
  withCheckoutLock,
} from "./checkout-guard";
import type { CheckoutGuard, CheckoutGuardStorage, CheckoutLockManager } from "./checkout-guard";
import type { CartEntry } from "./cart-state";
import { advanceQuoteSelection } from "./cart-quote-state";
import type { QuoteSelection } from "./cart-quote-state";
import { usePortalAuth } from "./auth-view";
import { observeCheckoutSession } from "./checkout-session-observation";
import { CheckoutQuoteCacheContext } from "./use-cart-quote";

type ReadyOptions = Extract<CheckoutOptions, { state: "ready" }>;
type Notice =
  | "invalid"
  | "forbidden"
  | "scope-mismatch"
  | "unavailable"
  | "uncertain"
  | "storage"
  | "cart-preserved";
const checkoutClient = HttpApiClient.make(CheckoutApi);
class CheckoutDraftFailure extends Schema.TaggedError<CheckoutDraftFailure>()(
  "CheckoutDraftFailure",
  { reason: Schema.Literals(["invalid", "storage"]) },
) {}
const sendCheckout = (payload: typeof CheckoutRequestSchema.Type) =>
  checkoutClient.pipe(
    Effect.flatMap((api) => api.checkout.execute({ payload })),
    Effect.timeout("65 seconds"),
  );
const definitiveRefusal = (error: Effect.Error<ReturnType<typeof sendCheckout>>) =>
  Match.value(error).pipe(
    Match.tag(
      "CheckoutInvalidProblem",
      "CheckoutForbiddenProblem",
      "CheckoutScopeProblem",
      "CheckoutUnavailableProblem",
      () => true,
    ),
    Match.orElse(() => false),
  );

/** IO and generators live outside React Compiler's hook bodies. */
export const submitCheckoutProgram = ({
  fields,
  isCurrentSession,
  lines,
  locale,
  locks,
  method,
  placing,
  scope,
  storage,
}: {
  fields: FormData;
  isCurrentSession: () => boolean;
  lines: CartQuoteRequest["lines"];
  locale: string;
  /** The tabs' Web Locks; the browser's `navigator.locks` when absent. */
  locks?: CheckoutLockManager | undefined;
  method: ReadyOptions["shippingMethods"][number];
  placing: boolean;
  scope: CartScope;
  /** Where the submission guard is kept; the browser's `localStorage` when absent. */
  storage?: CheckoutGuardStorage | undefined;
}) =>
  Effect.gen(function* submitGuestCheckout() {
    const clientRequestId = yield* Effect.try({
      catch: () => new CheckoutDraftFailure({ reason: "storage" }),
      try: () => crypto.randomUUID(),
    });
    const request = yield* Schema.decodeUnknownEffect(CheckoutRequestSchema, {
      onExcessProperty: "error",
    })({
      address: {
        city: fields.get("city"),
        country: fields.get("country"),
        postalCode: fields.get("postalCode"),
        street: fields.get("street"),
      },
      clientRequestId,
      contact: {
        email: fields.get("email"),
        firstName: fields.get("firstName"),
        lastName: fields.get("lastName"),
        phone: fields.get("phone"),
      },
      expectedShippingPriceMinor: method.priceMinor,
      lines,
      locale,
      mode: placing ? "place" : "quote",
      scope,
      shippingMethod: method.id,
    }).pipe(Effect.mapError(() => new CheckoutDraftFailure({ reason: "invalid" })));
    const guard: CheckoutGuard = {
      clientRequestId,
      lines: request.lines,
      scope: request.scope,
      version: 1,
    };
    const send = sendCheckout(request);
    if (!placing) {
      return { guard, result: yield* send };
    }
    const result = yield* withCheckoutLock(
      scope,
      Effect.gen(function* guardedPlacement() {
        yield* saveCheckoutGuard(guard, storage);
        const outcome = yield* Effect.result(send);
        if (Result.isFailure(outcome)) {
          if (isCurrentSession() && definitiveRefusal(outcome.failure)) {
            yield* removeCheckoutGuard(guard, storage);
          }
          return yield* Effect.fail(outcome.failure);
        }
        if (isCurrentSession() && outcome.success.outcome === "REJECTED") {
          yield* removeCheckoutGuard(guard, storage);
        }
        return outcome.success;
      }),
      locks,
    );
    return { guard, result };
  });
const recoverCheckoutProgram = (
  guard: CheckoutGuard,
  locale: string,
  locks?: CheckoutLockManager,
) =>
  withCheckoutLock(
    guard.scope,
    checkoutClient.pipe(
      Effect.flatMap((api) =>
        api.checkout.status({
          payload: {
            clientRequestId: guard.clientRequestId,
            locale: locale === "en" ? "en" : "cs",
            scope: guard.scope,
          },
        }),
      ),
      Effect.timeout("65 seconds"),
    ),
    locks,
  );

/** Restore only the still-current persisted intent; only confirmed results can retire its local guard. */
export const recoverStoredCheckoutProgram = ({
  guard,
  isCurrent,
  locale,
  locks,
  onConfirmed,
  onUnavailable,
  storage,
}: {
  guard: CheckoutGuard;
  isCurrent: () => boolean;
  locale: string;
  locks?: CheckoutLockManager | undefined;
  onConfirmed: (result: CheckoutResult) => Effect.Effect<void>;
  onUnavailable: () => void;
  storage?: CheckoutGuardStorage | undefined;
}) =>
  Effect.suspend(() => {
    if (!isCurrent()) {
      return Effect.void;
    }
    return recoverCheckoutProgram(guard, locale, locks).pipe(
      Effect.flatMap((recovered) =>
        readCheckoutGuard(guard.scope, storage).pipe(
          Effect.map((stored) => ({ recovered, stored })),
        ),
      ),
      Effect.matchEffect({
        onFailure: () =>
          Effect.sync(() => {
            if (isCurrent()) {
              onUnavailable();
            }
          }),
        onSuccess: ({ recovered, stored }) => {
          if (!isCurrent()) {
            return Effect.void;
          }
          if (
            stored !== null &&
            stored.clientRequestId === guard.clientRequestId &&
            sameCheckoutLines(stored.lines, guard.lines) &&
            recovered.state === "confirmed" &&
            checkoutGuardKey(recovered.result.scope) === checkoutGuardKey(guard.scope)
          ) {
            return onConfirmed(recovered.result);
          }
          return Effect.sync(onUnavailable);
        },
      }),
    );
  });

/** Enrich an acknowledged placement once; a failed read never changes its committed outcome. */
export const recoverConfirmedCheckoutProgram = ({
  expected,
  guard,
  isCurrent,
  locale,
  locks,
  onConfirmed,
  onUnavailable,
}: {
  expected: CheckoutResult;
  guard: CheckoutGuard;
  isCurrent: () => boolean;
  locale: string;
  locks?: CheckoutLockManager | undefined;
  onConfirmed: (result: CheckoutResult) => void;
  onUnavailable: () => void;
}) =>
  Effect.suspend(() => {
    if (
      !isCurrent() ||
      (expected.outcome !== "PLACED" && expected.outcome !== "REPLAYED") ||
      (expected.receipt !== null && expected.receipt !== undefined)
    ) {
      return Effect.void;
    }
    if (
      expected.orderId === null ||
      expected.orderNumber === null ||
      checkoutGuardKey(expected.scope) !== checkoutGuardKey(guard.scope)
    ) {
      onUnavailable();
      return Effect.void;
    }
    return recoverCheckoutProgram(guard, locale, locks).pipe(
      Effect.match({
        onFailure: () => {
          if (isCurrent()) {
            onUnavailable();
          }
        },
        onSuccess: (recovered) => {
          if (!isCurrent()) {
            return;
          }
          if (
            recovered.state === "confirmed" &&
            recovered.result.orderId === expected.orderId &&
            recovered.result.orderNumber === expected.orderNumber &&
            checkoutGuardKey(recovered.result.scope) === checkoutGuardKey(guard.scope) &&
            recovered.result.receipt !== null &&
            recovered.result.receipt !== undefined
          ) {
            onConfirmed(recovered.result);
          } else {
            onUnavailable();
          }
        },
      }),
    );
  });
const dismissReceiptProgram = (guard: CheckoutGuard, locks?: CheckoutLockManager) =>
  withCheckoutLock(
    guard.scope,
    Effect.gen(function* dismissConfirmedReceipt() {
      const current = yield* readCheckoutGuard(guard.scope);
      if (current?.clientRequestId === guard.clientRequestId) {
        yield* removeCheckoutGuard(guard);
      }
    }),
    locks,
  );
const failureNotice = (
  error: Effect.Error<ReturnType<typeof submitCheckoutProgram>>,
  placing: boolean,
): Notice =>
  Match.value(error).pipe(
    Match.tag("CheckoutGuardFailure", (value): Notice =>
      value.reason === "exists" || value.reason === "busy" ? "uncertain" : "storage",
    ),
    Match.tag("CheckoutDraftFailure", (draftFailure): Notice => draftFailure.reason),
    Match.tag("CheckoutInvalidProblem", (): Notice => "invalid"),
    Match.tag("CheckoutForbiddenProblem", (): Notice => "forbidden"),
    Match.tag("CheckoutScopeProblem", (): Notice => "scope-mismatch"),
    Match.tag("CheckoutUnavailableProblem", (): Notice => "unavailable"),
    Match.orElse((): Notice => (placing ? "uncertain" : "unavailable")),
  );
interface GuardObservation {
  error: boolean;
  guard: CheckoutGuard | null;
  key: string;
  loaded: boolean;
}
const observeGuard = (
  scope: CartScope,
  observationKey: string,
  accept: (value: GuardObservation) => void,
) =>
  readCheckoutGuard(scope).pipe(
    Effect.match({
      onFailure: () => accept({ error: true, guard: null, key: observationKey, loaded: true }),
      onSuccess: (guard) => accept({ error: false, guard, key: observationKey, loaded: true }),
    }),
  );

/** Observe only the in-memory shared Portal session; credentials never enter durable intent state. */
const useCheckoutSession = () => {
  const auth = usePortalAuth({ mode: "login" });
  // A new admission fences pending work even when its serialized customer data is identical.
  // Server admission remains the authority for every request.
  const [previousSession, setPreviousSession] = useState(() => observeCheckoutSession(null, auth));
  const observed = observeCheckoutSession(previousSession, auth);
  const { generation: sessionGeneration, identity, receiptGeneration } = observed;
  if (observed !== previousSession) {
    setPreviousSession(observed);
  }
  const currentSession = useRef(sessionGeneration);
  useLayoutEffect(() => {
    currentSession.current = sessionGeneration;
    return () => {
      // Also fence callbacks after this checkout unmounts.
      currentSession.current = -1;
    };
  }, [sessionGeneration]);
  // Completed quotes can survive a refresh of the same server-confirmed customer.
  // Pending operations remain fenced by the strict admission generation above.
  let quoteCustomerKey = `admission:${sessionGeneration}`;
  if (auth.outcome.state === "anonymous") {
    quoteCustomerKey = "guest";
  } else if (auth.outcome.state === "admitted" && auth.outcome.customerKey !== undefined) {
    quoteCustomerKey = `customer:${auth.outcome.customerKey}`;
  }
  const passiveReceiptRefresh =
    !auth.submitting && (auth.outcome.state === "anonymous" || identity?.customerKey !== undefined);
  const receiptVisible = auth.loaded && (!auth.pending || passiveReceiptRefresh);
  return {
    currentSession,
    invalidateOrders: auth.accountReads.orders.clear,
    ordersAvailable: receiptVisible && identity !== null,
    quoteCustomerKey,
    ready: auth.loaded && !auth.pending,
    receiptGeneration,
    receiptVisible,
    sessionGeneration,
  };
};

/** A repeated market is a new lifecycle; StrictMode replay keeps the same context. */
const useCheckoutContext = (
  key: string,
  sessionGeneration: number,
  receiptGeneration: number,
  locale: string,
) => {
  const [previousScope, setPreviousScope] = useState<QuoteSelection>({ generation: 0, key });
  const scopeSelection = advanceQuoteSelection(previousScope, key);
  if (scopeSelection !== previousScope) {
    setPreviousScope(scopeSelection);
  }
  const contextKey = JSON.stringify([key, scopeSelection.generation, sessionGeneration, locale]);
  const receiptKey = JSON.stringify([key, scopeSelection.generation, receiptGeneration, locale]);
  const currentScope = useRef<string | null>(contextKey);
  const currentReceiptScope = useRef<string | null>(receiptKey);
  useLayoutEffect(() => {
    currentScope.current = contextKey;
    return () => {
      currentScope.current = null;
    };
  }, [contextKey, currentScope]);
  useLayoutEffect(() => {
    currentReceiptScope.current = receiptKey;
    return () => {
      currentReceiptScope.current = null;
    };
  }, [receiptKey]);
  return { contextKey, currentReceiptScope, currentScope, receiptKey };
};

interface ReceiptPresentation {
  context: string;
  restored: boolean;
}

const receiptForContext = (
  receipt: CheckoutResult | null,
  presentation: ReceiptPresentation | null,
  context: string,
  key: string,
) =>
  receipt !== null && presentation?.context === context && checkoutGuardKey(receipt.scope) === key
    ? { currentReceipt: receipt, restoredReceipt: presentation.restored }
    : { currentReceipt: null, restoredReceipt: false };

/** Unresolved intents survive reloads; confirmed recovery can release a newly filled cart. */
export const useCheckout = (options: ReadyOptions, locale: string, locks?: CheckoutLockManager) => {
  const cart = useCart();
  const retainedQuotes = useContext(CheckoutQuoteCacheContext);
  const {
    currentSession,
    invalidateOrders,
    ordersAvailable,
    quoteCustomerKey,
    ready: sessionReady,
    receiptGeneration,
    receiptVisible,
    sessionGeneration,
  } = useCheckoutSession();
  const key = checkoutGuardKey(options.scope);
  const { contextKey, currentReceiptScope, currentScope, receiptKey } = useCheckoutContext(
    key,
    sessionGeneration,
    receiptGeneration,
    locale,
  );
  const [editVersion, setEditVersion] = useState(0);
  const [progress, setProgress] = useState<"idle" | "quote" | "place" | "recovery">("idle");
  const busy = useRef(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [quoteSnapshot, setQuoteSnapshot] = useState<
    (QuoteSelection & { result: CheckoutResult }) | null
  >(null);
  const [receipt, setReceipt] = useState<CheckoutResult | null>(null);
  const [receiptPresentation, setReceiptPresentation] = useState<ReceiptPresentation | null>(null);
  const receiptGuard = useRef<CheckoutGuard | null>(null);
  const automaticAttempts = useRef(new Set<string>());
  const [receiptEntries, setReceiptEntries] = useState<readonly CartEntry[]>([]);
  const [guardState, setGuardState] = useState<GuardObservation | null>(null);
  const lines = cartLineSnapshot(cart?.entries ?? []);
  const selectionKey = JSON.stringify([
    key,
    locale,
    options.countryCodes,
    options.shippingMethods,
    lines,
    editVersion,
    quoteCustomerKey,
  ]);
  const { currentReceipt, restoredReceipt } = receiptForContext(
    receiptVisible ? receipt : null,
    receiptPresentation,
    receiptKey,
    key,
  );
  const [previousSelection, setPreviousSelection] = useState<QuoteSelection>({
    generation: 0,
    key: selectionKey,
  });
  const selection = advanceQuoteSelection(previousSelection, selectionKey);
  if (selection !== previousSelection) {
    setPreviousSelection(selection);
  }
  const quote =
    quoteSnapshot?.key === selectionKey && quoteSnapshot.generation === selection.generation
      ? quoteSnapshot.result
      : null;
  const activeGuard = guardState?.key === contextKey ? guardState : null;
  const isCurrentReceipt = (guard: CheckoutGuard) =>
    currentReceiptScope.current === receiptKey &&
    receiptGuard.current?.clientRequestId === guard.clientRequestId &&
    checkoutGuardKey(guard.scope) === key;
  const restore = () => {
    if (currentSession.current === sessionGeneration && currentScope.current === contextKey) {
      clientRuntime.runSync(observeGuard(options.scope, contextKey, setGuardState));
    }
  };
  const complete = (
    result: CheckoutResult,
    submitted: CheckoutGuard,
    generation: number,
    restored: boolean,
  ) => {
    if (
      currentSession.current !== generation ||
      currentScope.current !== contextKey ||
      key !== checkoutGuardKey(submitted.scope)
    ) {
      restore();
      return false;
    }
    if (cart !== null && cart.entries.length > 0) {
      setReceiptEntries(cart.entries);
    }
    invalidateOrders();
    if (retainedQuotes !== null) {
      clientRuntime.runSync(Cache.invalidateAll(retainedQuotes));
    }
    setReceipt(result);
    setReceiptPresentation({ context: receiptKey, restored });
    receiptGuard.current = submitted;
    // A restored receipt cannot tell the submitted cart apart from a new cart with identical lines.
    const cleared = !restored && (cart?.clearSubmitted(submitted.lines) ?? false);
    if (cart !== null && cart.entries.length > 0 && !cleared) {
      setNotice("cart-preserved");
    }
    // Keep the nonce until receipt dismissal so refresh can recover canonical details.
    restore();
    return cleared;
  };
  const finish = () => {
    busy.current = false;
    // Busy excludes newer operations; the mounted checkout must leave pending even after a scope/session change.
    if (currentSession.current !== -1 && currentScope.current !== null) {
      setProgress("idle");
    }
  };
  const submit = (
    fields: FormData,
    method: ReadyOptions["shippingMethods"][number] | undefined,
  ) => {
    if (
      busy.current ||
      !sessionReady ||
      (activeGuard?.guard !== null && activeGuard?.guard !== undefined) ||
      activeGuard?.error === true ||
      activeGuard?.loaded !== true
    ) {
      return;
    }
    if (
      cart === null ||
      !cart.loaded ||
      cart.error ||
      cart.scope === null ||
      checkoutGuardKey(cart.scope) !== key ||
      method === undefined
    ) {
      setNotice("invalid");
      return;
    }
    const requestKey = selectionKey;
    const requestGeneration = selection.generation;
    const requestSession = sessionGeneration;
    busy.current = true;
    setProgress("place");
    setNotice(null);
    clientRuntime.runFork(
      submitCheckoutProgram({
        fields,
        isCurrentSession: () => currentSession.current === requestSession,
        lines: cartLineSnapshot(cart.entries),
        locale,
        locks,
        method,
        placing: true,
        scope: options.scope,
      }).pipe(
        Effect.matchEffect({
          onFailure: (error) => {
            if (currentSession.current === requestSession && currentScope.current === contextKey) {
              setNotice(failureNotice(error, true));
            }
            restore();
            return Effect.void;
          },
          onSuccess: ({ guard, result }) => {
            if (currentSession.current !== requestSession || currentScope.current !== contextKey) {
              restore();
              return Effect.void;
            }
            if (result.outcome === "PLACED" || result.outcome === "REPLAYED") {
              const cleared = complete(result, guard, requestSession, false);
              // If the marker cannot be written, the retained guard still requires visible recovery.
              const recordCompletion = cleared
                ? withCheckoutLock(guard.scope, markCheckoutCompleted(guard), locks).pipe(
                    Effect.ignore,
                  )
                : Effect.void;
              if (result.receipt === null || result.receipt === undefined) {
                setProgress("recovery");
                return recordCompletion.pipe(
                  Effect.andThen(
                    recoverConfirmedCheckoutProgram({
                      expected: result,
                      guard,
                      isCurrent: () => isCurrentReceipt(guard),
                      locale,
                      locks,
                      // The placement has already cleared its submitted lines. Only enrich the receipt.
                      onConfirmed: setReceipt,
                      onUnavailable: () => {
                        // Keep the committed success. Returning to idle exposes the explicit read retry.
                      },
                    }),
                  ),
                );
              }
              return recordCompletion;
            }
            setQuoteSnapshot({ generation: requestGeneration, key: requestKey, result });
            if (result.outcome === "REJECTED") {
              setNotice("invalid");
            }
            restore();
            return Effect.void;
          },
        }),
        Effect.ensuring(Effect.sync(finish)),
      ),
    );
  };
  const recover = (observedGuard?: CheckoutGuard) => {
    const guard =
      observedGuard ?? (currentReceipt === null ? activeGuard?.guard : receiptGuard.current);
    if (
      busy.current ||
      !sessionReady ||
      guard === null ||
      guard === undefined ||
      checkoutGuardKey(guard.scope) !== key
    ) {
      return;
    }
    busy.current = true;
    const requestSession = sessionGeneration;
    setProgress("recovery");
    setNotice(null);
    if (currentReceipt !== null) {
      const isCurrent = () => isCurrentReceipt(guard);
      clientRuntime.runFork(
        recoverConfirmedCheckoutProgram({
          expected: currentReceipt,
          guard,
          isCurrent,
          locale,
          locks,
          // A receipt retry must not clear a cart refilled after the original placement.
          onConfirmed: setReceipt,
          onUnavailable: () => {
            if (isCurrent()) {
              setNotice("unavailable");
            }
          },
        }).pipe(Effect.ensuring(Effect.sync(finish))),
      );
      return;
    }
    clientRuntime.runFork(
      recoverStoredCheckoutProgram({
        guard,
        isCurrent: () =>
          currentSession.current === requestSession && currentScope.current === contextKey,
        locale,
        locks,
        onConfirmed: (result) =>
          observedGuard?.completed === true && cart?.loaded === true && cart.entries.length > 0
            ? dismissReceiptProgram(guard, locks).pipe(
                Effect.match({
                  onFailure: () => {
                    setNotice("storage");
                    restore();
                  },
                  onSuccess: restore,
                }),
              )
            : Effect.sync(() => {
                complete(result, guard, requestSession, true);
              }),
        onUnavailable: () => {
          setNotice("uncertain");
          restore();
        },
      }).pipe(Effect.ensuring(Effect.sync(finish))),
    );
  };
  const observeStoredIntent = useEffectEvent((scope: CartScope, observedContext: string) => {
    clientRuntime.runFork(
      observeGuard(scope, observedContext, (observed) => {
        if (
          !sessionReady ||
          cart?.loaded !== true ||
          currentSession.current !== sessionGeneration ||
          currentScope.current !== observedContext
        ) {
          return;
        }
        setGuardState(observed);
        if (busy.current || currentReceipt !== null || observed.error || observed.guard === null) {
          return;
        }
        const attempt = JSON.stringify([observedContext, observed.guard.clientRequestId]);
        if (!automaticAttempts.current.has(attempt)) {
          automaticAttempts.current.add(attempt);
          recover(observed.guard);
        }
      }),
    );
  });
  useEffect(() => {
    if (cart?.loaded === true) {
      observeStoredIntent(options.scope, contextKey);
    }
    const changed = (event: StorageEvent) => {
      if (cart?.loaded === true && (event.key === key || event.key === null)) {
        observeStoredIntent(options.scope, contextKey);
      }
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [cart?.loaded, contextKey, key, options.scope]);
  const dismiss = (onDone?: () => void) => {
    if (busy.current || currentReceipt === null || receiptGuard.current === null) {
      return;
    }
    busy.current = true;
    clientRuntime.runFork(
      dismissReceiptProgram(receiptGuard.current, locks).pipe(
        Effect.match({
          onFailure: () => setNotice("storage"),
          onSuccess: () => {
            restore();
            if (
              currentSession.current !== sessionGeneration ||
              currentScope.current !== contextKey
            ) {
              return;
            }
            setReceipt(null);
            setReceiptPresentation(null);
            setReceiptEntries([]);
            setQuoteSnapshot(null);
            setNotice(null);
            receiptGuard.current = null;
            onDone?.();
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            busy.current = false;
          }),
        ),
      ),
    );
  };
  return {
    cart,
    dismiss,
    guarded: activeGuard?.guard !== null && activeGuard?.guard !== undefined,
    guardLoaded: activeGuard?.loaded ?? false,
    handleEdit: () => {
      setEditVersion((previous) => previous + 1);
      setNotice(null);
    },
    notice: activeGuard?.error === true ? "storage" : notice,
    ordersAvailable,
    progress,
    quote,
    receipt: currentReceipt,
    receiptEntries: currentReceipt === null ? [] : receiptEntries,
    recover,
    restoredReceipt,
    sessionReady,
    submit,
  };
};
