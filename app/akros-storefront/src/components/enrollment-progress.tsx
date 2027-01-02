"use client";

import { useEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useRouter } from "next/navigation";
import { Result, Schema } from "effect";
import { useDictionary, useStoreHref } from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";
import { Button } from "@techsio/ui-kit/atoms/button";
import { refreshHeaderSession } from "@/features/account/header-session";
import { staffSessionHeaders } from "@/lib/staff-session";
import StoreLink from "@/components/store-link";
import { withReturn } from "@/ontos/return-address";

type Operation = "read" | "resume" | "restart";
type EnrollmentCopy = Dictionary["auth"]["enrollment"];
const progressSchema = Schema.Struct({
  message: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
});
type Progress = typeof progressSchema.Type;
const decodeProgress = Schema.decodeUnknownResult(progressSchema);
const terminal = (state: Progress["state"]) =>
  state === "FAILED" || state === "TERMINATED" || state === "COMPLETE";

const methods = { read: "GET", restart: "PUT", resume: "POST" };

/** Why one progress request was refused: its status and the wait the server asked for when it throttled. */
const refusalSchema = Schema.Struct({
  retryAfterMs: Schema.optional(Schema.Number),
  status: Schema.Number,
});
const isRefusal = Schema.is(refusalSchema);

const retryAfterOf = (response: Response): number | undefined => {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : undefined;
};
const loadProgress = async (
  operation: Operation,
  copy: EnrollmentCopy,
  signal: AbortSignal,
): Promise<Progress> => {
  const options: RequestInit = { cache: "no-store", method: methods[operation], signal };
  if (operation === "resume" || operation === "restart") {
    options.body = "{}";
    options.headers = { "content-type": "application/json", ...staffSessionHeaders() };
  }
  const response = await fetch("/api/ontos/enrollment", options);
  if (!response.ok) {
    const refusal = decodeProgress(await response.json());
    if (Result.isFailure(refusal)) {
      throw refusal.failure;
    }
    const retryAfterMs = retryAfterOf(response);
    throw new Error(refusal.success.message ?? copy.temporarilyUnavailable, {
      cause:
        retryAfterMs === undefined
          ? { status: response.status }
          : { retryAfterMs, status: response.status },
    });
  }
  const decoded = decodeProgress(await response.json());
  if (Result.isFailure(decoded)) {
    throw decoded.failure;
  }
  return decoded.success;
};

const admissionRechecks = 10;
const admissionRecheckDelay = 1000;
/**
 * Waiting for the hosted worker backs off: quick while a registration usually finishes, then rarely, about 100 s in
 * all. A fixed fast cadence for minutes made the page's own polling the thing that was throttled.
 */
const pendingRecheckDelays = [2000, 3000, 5000, 10_000, 20_000, 30_000, 30_000];

const waitForProgressRecheck = async (signal: AbortSignal, delay: number): Promise<void> => {
  signal.throwIfAborted();
  const waiting = Promise.withResolvers<null>();
  const timer = setTimeout(() => {
    waiting.resolve(null);
  }, delay);
  const onAbort = () => {
    clearTimeout(timer);
    waiting.resolve(null);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  await waiting.promise;
  signal.removeEventListener("abort", onAbort);
  signal.throwIfAborted();
};

interface ProgressObserver {
  copy: EnrollmentCopy;
  setProgress: Dispatch<SetStateAction<Progress>>;
  /** Only a request in flight holds the controls; waiting between automatic checks never does. */
  setWaiting: (waiting: boolean) => void;
  signal: AbortSignal;
}
interface RecheckPolicy {
  delays: readonly number[];
  state: string;
}
const observeProgress = async (
  result: Progress,
  policy: RecheckPolicy,
  observer: ProgressObserver,
): Promise<Progress> => {
  const [delay, ...later] = policy.delays;
  if (result.state !== policy.state || delay === undefined) {
    return result;
  }
  observer.setWaiting(true);
  await waitForProgressRecheck(observer.signal, delay);
  observer.setWaiting(false);
  let next: Progress;
  try {
    next = await loadProgress("read", observer.copy, observer.signal);
  } catch (error) {
    // A throttled automatic check is not the shopper's error: wait as asked and keep observing.
    const refusal = Error.isError(error) && isRefusal(error.cause) ? error.cause : undefined;
    if (refusal?.status === 429 && later.length > 0) {
      const [following, ...rest] = later;
      return await observeProgress(
        result,
        { ...policy, delays: [Math.max(refusal.retryAfterMs ?? 0, following ?? 0), ...rest] },
        observer,
      );
    }
    throw error;
  }
  observer.signal.throwIfAborted();
  observer.setProgress(next);
  return await observeProgress(next, { ...policy, delays: later }, observer);
};

interface ProgressCheck {
  copy: EnrollmentCopy;
  request: RefObject<EnrollmentCheck | null>;
  returnTo: string | undefined;
  router: ReturnType<typeof useRouter>;
  setError: Dispatch<SetStateAction<string>>;
  setPending: Dispatch<SetStateAction<boolean>>;
  setProgress: Dispatch<SetStateAction<Progress>>;
  setWaiting: Dispatch<SetStateAction<boolean>>;
  storeHref: ReturnType<typeof useStoreHref>;
}

// Each check owns its cancellation and publishes only while its request is current.
class EnrollmentCheck {
  readonly controller = new AbortController();
  readonly check: ProgressCheck;
  /** True only while it waits between automatic checks: a shopper's action may then replace it. */
  waiting = false;

  constructor(check: ProgressCheck) {
    this.check = check;
  }

  abort() {
    this.controller.abort();
  }

  async run(operation: Operation, afterLogin: boolean) {
    const { check } = this;
    if (check.request.current !== null) {
      return;
    }
    check.request.current = this;
    const { signal } = this.controller;
    const observer: ProgressObserver = {
      copy: check.copy,
      setProgress: check.setProgress,
      setWaiting: (waiting) => {
        this.waiting = waiting;
        check.setWaiting(waiting);
      },
      signal,
    };
    try {
      let result = await loadProgress(operation, check.copy, signal);
      signal.throwIfAborted();
      // Keep confirmed progress and its recovery controls if the following request fails.
      check.setProgress(result);
      let resumed = false;
      // Only an unverified registration needs the login wake resumed here. Accepted IN_PROGRESS
      // work belongs to the hosted continuation worker; the page observes it without another write.
      if (afterLogin && result.state === "VERIFICATION_REQUIRED") {
        result = await loadProgress("resume", check.copy, signal);
        signal.throwIfAborted();
        check.setProgress(result);
        resumed = true;
      }
      // An accepted registration is observed while the hosted worker finishes it; a manual read
      // stays a single check. Never send a write while observing.
      if (operation !== "read" || resumed || (afterLogin && result.state === "IN_PROGRESS")) {
        result = await observeProgress(
          result,
          { delays: pendingRecheckDelays, state: "IN_PROGRESS" },
          observer,
        );
        signal.throwIfAborted();
        if (result.state === "COMPLETE") {
          result = await loadProgress("read", check.copy, signal);
          signal.throwIfAborted();
        }
      }
      check.setProgress(result);
      // COMPLETE does not distinguish pending admission from denial. Only bounded real GETs
      // can establish ADMITTED; an error or any other owner state stops these read-only checks.
      result = await observeProgress(
        result,
        {
          delays: Array.from({ length: admissionRechecks }, () => admissionRecheckDelay),
          state: "COMPLETE",
        },
        observer,
      );
      signal.throwIfAborted();
      if (result.state === "ADMITTED") {
        refreshHeaderSession();
        check.router.replace(check.storeHref(check.returnTo ?? "/muj-ucet"));
        // The finished registration may have made the person a company's buyer.
        check.router.refresh();
      }
    } catch (error) {
      if (!signal.aborted) {
        check.setError(Error.isError(error) ? error.message : check.copy.unavailable);
      }
    } finally {
      if (check.request.current === this) {
        check.request.current = null;
        if (!signal.aborted) {
          check.setPending(false);
          check.setWaiting(false);
        }
      }
    }
  }
}

const progressMessage = (progress: Progress, pending: boolean, copy: EnrollmentCopy) => {
  switch (progress.state) {
    case "FAILED": {
      return copy.failed;
    }
    case "TERMINATED": {
      return copy.terminated;
    }
    case "COMPLETE": {
      return pending ? copy.completeChecking : copy.completeDenied;
    }
    case "ADMITTED": {
      return copy.admitted;
    }
    case "IN_PROGRESS": {
      return copy.intro;
    }
    case "RECONCILIATION_REQUIRED": {
      return copy.reconciliation.text;
    }
    case undefined:
    case null: {
      return copy.intro;
    }
    default: {
      return copy.intro;
    }
  }
};

/** `returnTo`: where an admitted customer continues, an address checked by `returnAddress`; the account without one. */
export const EnrollmentProgress = ({ returnTo }: { returnTo?: string }) => {
  const router = useRouter();
  const storeHref = useStoreHref();
  const copy = useDictionary().auth.enrollment;
  const [progress, setProgress] = useState<Progress>({});
  const [pending, setPending] = useState(true);
  const [waiting, setWaiting] = useState(false);
  // Controls are held only while a request is in flight, never while the page waits for its next automatic check.
  const busy = pending && !waiting;
  const [error, setError] = useState("");
  const request = useRef<EnrollmentCheck | null>(null);

  useEffect(() => {
    const check = new EnrollmentCheck({
      copy,
      request,
      returnTo,
      router,
      setError,
      setPending,
      setProgress,
      setWaiting,
      storeHref,
    });
    void check.run("read", true);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [copy, returnTo, router, storeHref]);

  const refresh = (operation: Operation) => {
    if (request.current?.waiting === true) {
      // The shopper acts between two automatic checks: their request replaces the observation.
      request.current.abort();
      request.current = null;
    }
    if (request.current !== null) {
      return;
    }
    setPending(true);
    setWaiting(false);
    setError("");
    const check = new EnrollmentCheck({
      copy,
      request,
      returnTo,
      router,
      setError,
      setPending,
      setProgress,
      setWaiting,
      storeHref,
    });
    void check.run(operation, false);
  };

  const reconciliation = progress.state === "RECONCILIATION_REQUIRED";
  return (
    <div className="sf-auth-form">
      {reconciliation && <h2 className="m-0 text-xl font-bold">{copy.reconciliation.title}</h2>}
      <output>{progressMessage(progress, pending, copy)}</output>
      {error && <p role="alert">{error}</p>}
      <Button
        disabled={busy}
        onClick={() => {
          refresh("read");
        }}
        severity="primary"
      >
        {busy ? copy.checking : copy.check}
      </Button>
      {!terminal(progress.state) &&
        Boolean(progress.state) &&
        progress.state !== "ADMITTED" &&
        progress.state !== "RECONCILIATION_REQUIRED" && (
          <Button
            disabled={busy}
            onClick={() => {
              refresh("resume");
            }}
            severity="secondary"
          >
            {copy.resume}
          </Button>
        )}
      {progress.state === "FAILED" && (
        <Button
          data-sf-enrollment-restart=""
          disabled={busy}
          onClick={() => {
            refresh("restart");
          }}
          severity="secondary"
        >
          {copy.restart}
        </Button>
      )}
      <StoreLink href={withReturn("/prihlaseni", returnTo)}>{copy.logIn}</StoreLink>
    </div>
  );
};
