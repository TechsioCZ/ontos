"use client";

import { useEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useRouter } from "next/navigation";
import { Result, Schema } from "effect";
import { useDictionary, useStoreHref } from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";
import { Button } from "@techsio/ui-kit/atoms/button";
import StoreLink from "@/components/store-link";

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
const loadProgress = async (
  operation: Operation,
  copy: EnrollmentCopy,
  signal: AbortSignal,
): Promise<Progress> => {
  const options: RequestInit = { cache: "no-store", method: methods[operation], signal };
  if (operation === "resume" || operation === "restart") {
    options.body = "{}";
    options.headers = { "content-type": "application/json" };
  }
  const response = await fetch("/api/ontos/enrollment", options);
  if (!response.ok) {
    const refusal = decodeProgress(await response.json());
    if (Result.isFailure(refusal)) {
      throw refusal.failure;
    }
    throw new Error(refusal.success.message ?? copy.temporarilyUnavailable);
  }
  const decoded = decodeProgress(await response.json());
  if (Result.isFailure(decoded)) {
    throw decoded.failure;
  }
  return decoded.success;
};

const admissionRechecks = 10;
const admissionRecheckDelay = 1000;
const pendingRechecks = 20;
const pendingRecheckDelay = 5000;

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
  signal: AbortSignal;
}
interface RecheckPolicy {
  delay: number;
  remaining: number;
  state: string;
}
const observeProgress = async (
  result: Progress,
  policy: RecheckPolicy,
  observer: ProgressObserver,
): Promise<Progress> => {
  if (result.state !== policy.state || policy.remaining === 0) {
    return result;
  }
  await waitForProgressRecheck(observer.signal, policy.delay);
  const next = await loadProgress("read", observer.copy, observer.signal);
  observer.signal.throwIfAborted();
  observer.setProgress(next);
  return await observeProgress(next, { ...policy, remaining: policy.remaining - 1 }, observer);
};

interface ProgressCheck {
  copy: EnrollmentCopy;
  request: RefObject<EnrollmentCheck | null>;
  router: ReturnType<typeof useRouter>;
  setError: Dispatch<SetStateAction<string>>;
  setPending: Dispatch<SetStateAction<boolean>>;
  setProgress: Dispatch<SetStateAction<Progress>>;
  storeHref: ReturnType<typeof useStoreHref>;
}

// Each check owns its cancellation and publishes only while its request is current.
class EnrollmentCheck {
  readonly controller = new AbortController();
  readonly check: ProgressCheck;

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
    const observer = { copy: check.copy, setProgress: check.setProgress, signal };
    try {
      let result = await loadProgress(operation, check.copy, signal);
      signal.throwIfAborted();
      // Keep confirmed progress and its recovery controls if the following request fails.
      check.setProgress(result);
      let resumed = false;
      // Login may resume once. Reconciliation and terminal Attempts never replay automatically.
      if (
        afterLogin &&
        (result.state === "IN_PROGRESS" || result.state === "VERIFICATION_REQUIRED")
      ) {
        result = await loadProgress("resume", check.copy, signal);
        signal.throwIfAborted();
        check.setProgress(result);
        resumed = true;
      }
      // An accepted resume may leave the hosted worker in charge. Observe, never replay.
      // Enter this phase only here, not after a later COMPLETE regresses to IN_PROGRESS.
      if (operation === "resume" || resumed) {
        result = await observeProgress(
          result,
          { delay: pendingRecheckDelay, remaining: pendingRechecks, state: "IN_PROGRESS" },
          observer,
        );
        signal.throwIfAborted();
      }
      if ((operation !== "read" || resumed) && result.state === "COMPLETE") {
        result = await loadProgress("read", check.copy, signal);
        signal.throwIfAborted();
      }
      check.setProgress(result);
      // COMPLETE does not distinguish pending admission from denial. Only bounded real GETs
      // can establish ADMITTED; an error or any other owner state stops these read-only checks.
      result = await observeProgress(
        result,
        { delay: admissionRecheckDelay, remaining: admissionRechecks, state: "COMPLETE" },
        observer,
      );
      signal.throwIfAborted();
      if (result.state === "ADMITTED") {
        check.router.replace(check.storeHref("/muj-ucet"));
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
    case undefined:
    case null: {
      return copy.intro;
    }
    default: {
      return copy.intro;
    }
  }
};

export const EnrollmentProgress = () => {
  const router = useRouter();
  const storeHref = useStoreHref();
  const copy = useDictionary().auth.enrollment;
  const [progress, setProgress] = useState<Progress>({});
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const request = useRef<EnrollmentCheck | null>(null);

  useEffect(() => {
    const check = new EnrollmentCheck({
      copy,
      request,
      router,
      setError,
      setPending,
      setProgress,
      storeHref,
    });
    void check.run("read", true);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [copy, router, storeHref]);

  const refresh = (operation: Operation) => {
    if (request.current !== null) {
      return;
    }
    setPending(true);
    setError("");
    const check = new EnrollmentCheck({
      copy,
      request,
      router,
      setError,
      setPending,
      setProgress,
      storeHref,
    });
    void check.run(operation, false);
  };

  return (
    <div className="sf-auth-form">
      <output>{progressMessage(progress, pending, copy)}</output>
      {error && <p role="alert">{error}</p>}
      <Button
        disabled={pending}
        onClick={() => {
          refresh("read");
        }}
        severity="primary"
      >
        {pending ? copy.checking : copy.check}
      </Button>
      {!terminal(progress.state) && Boolean(progress.state) && progress.state !== "ADMITTED" && (
        <Button
          disabled={pending}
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
          disabled={pending}
          onClick={() => {
            refresh("restart");
          }}
          severity="secondary"
        >
          {copy.restart}
        </Button>
      )}
      <StoreLink href="/prihlaseni">{copy.logIn}</StoreLink>
    </div>
  );
};
