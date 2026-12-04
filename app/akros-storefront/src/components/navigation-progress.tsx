"use client";

import { Schema } from "effect";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";

import { NAVIGATION_START as START } from "@/components/navigation-start";
import { useDictionary } from "@/ontos/market-context";

const SLOW_MS = 12_000;

const isHref = Schema.is(Schema.String);

type Pending = { href?: string; slow: boolean } | null;

export const NavigationProgress = () => {
  const cs = useDictionary();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [state, setState] = useState<Pending>(null);
  const [route, setRoute] = useState({ pathname, search });

  if (route.pathname !== pathname || route.search !== search) {
    setRoute({ pathname, search });
    setState(null);
  }

  useEffect(() => {
    const isForm = Schema.is(Schema.instanceOf(HTMLFormElement));
    const onStart = (event: Event) => {
      const detail = "detail" in event ? event.detail : undefined;
      setState({ href: isHref(detail) ? detail : undefined, slow: false });
    };
    const onSubmit = (event: SubmitEvent) => {
      const form = event.target;
      if (event.defaultPrevented || !isForm(form) || form.method.toLowerCase() !== "get") {
        return;
      }
      setState({ href: form.action, slow: false });
    };
    const onPageShow = () => setState(null);
    window.addEventListener(START, onStart);
    window.addEventListener("submit", onSubmit);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener(START, onStart);
      window.removeEventListener("submit", onSubmit);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);

  useEffect(() => {
    const timer =
      state !== null && !state.slow
        ? window.setTimeout(
            () => setState((current) => (current ? { ...current, slow: true } : current)),
            SLOW_MS,
          )
        : undefined;
    return () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
  }, [state]);

  if (!state) {
    return null;
  }
  return (
    <>
      <progress
        aria-label={cs.notifications.loading}
        className="pointer-events-none fixed inset-x-0 top-0 z-[1000] h-(--dimension-4) w-full appearance-none border-0 bg-(--color-primary) motion-safe:animate-pulse [&::-moz-progress-bar]:bg-transparent [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:bg-transparent"
        data-route-progress=""
      />
      {state.slow && (
        <div
          className="fixed inset-x-0 top-(--dimension-4) z-[1000] flex flex-wrap items-center justify-center gap-(--dimension-12) bg-(--color-fill-surface) p-(--dimension-12) shadow-md"
          data-route-slow=""
          role="alert"
        >
          <strong>{cs.errorPages.unavailableTitle}</strong>
          <Button
            onClick={() => window.location.assign(state.href ?? window.location.href)}
            size="sm"
          >
            {cs.errorPages.retry}
          </Button>
        </div>
      )}
    </>
  );
};
