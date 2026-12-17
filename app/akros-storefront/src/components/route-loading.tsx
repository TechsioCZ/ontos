"use client";

import { constVoid } from "effect/Function";
import { useReducer, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { Skeleton } from "@techsio/ui-kit/atoms/skeleton";

import { StorefrontShell, StorefrontWideShell } from "@/components/storefront-shell";
import { useDictionary } from "@/ontos/market-context";

const subscribe = () => constVoid;
const inBrowser = () => true;
const onServer = () => false;
const keepFirst = (first: boolean) => first;

const CatalogSkeleton = () => (
  <>
    <Skeleton.Rectangle aria-hidden className="h-(--dimension-32) max-w-[60%] rounded-sm" />
    <div className="grid grid-cols-2 gap-(--dimension-16) md:grid-cols-4">
      {Array.from({ length: 8 }, (_, index) => (
        <Skeleton.Rectangle aria-hidden className="aspect-[3/4] rounded-sm" key={index} />
      ))}
    </div>
  </>
);

const RouteBar = ({
  className,
  severity,
}: {
  className?: string;
  severity?: "primary" | "secondary";
}) => (
  <Skeleton.Rectangle aria-hidden className={`rounded-sm ${className ?? ""}`} severity={severity} />
);

const LoadingHeaderSkeleton = () => (
  <header
    aria-hidden="true"
    className="sf-header sf-route-loading__header"
    data-route-loading-header=""
  >
    <div className="sf-header__utility-bar">
      <div className="sf-header__utility h-(--dimension-40)">
        <div className="sf-header__utility-links flex items-center gap-3">
          <RouteBar className="h-3.5 w-20" />
          <RouteBar className="h-3.5 w-16" />
          <RouteBar className="h-3.5 w-14" />
          <RouteBar className="h-3.5 w-24" />
          <RouteBar className="h-3.5 w-20" />
        </div>
        <RouteBar className="h-7 w-24 rounded-none" />
      </div>
    </div>
    <div className="sf-header__main">
      <div className="sf-header__top-row">
        <div className="sf-header__mobile-menu">
          <RouteBar className="size-(--dimension-44)" />
        </div>
        <div className="sf-brand">
          <RouteBar className="h-8 w-(--sf-header-logo-width) max-lg:w-[150px]" />
        </div>
        <div className="sf-header__cart-actions flex shrink-0 items-center gap-3">
          <div className="sf-header__personal-navigation flex items-center gap-3">
            <RouteBar className="size-10" />
            <RouteBar className="size-10" />
          </div>
          <RouteBar className="h-(--sf-header-control-height) w-(--sf-header-cart-width) max-lg:w-16" />
        </div>
      </div>
      <div className="sf-header__search">
        <RouteBar className="h-(--sf-header-control-height) w-full" />
      </div>
    </div>
  </header>
);

const LoadingSidebarSkeleton = () => (
  <aside aria-hidden="true" className="sf-sidebar hidden lg:block">
    <div className="grid gap-2 rounded-sm bg-base p-3 shadow-(--shadow-md)">
      <RouteBar className="h-10 w-full" />
      {Array.from({ length: 14 }, (_, index) => (
        <div className="flex items-center justify-between gap-3 py-1" key={index}>
          <RouteBar className={`h-4 ${index % 5 === 0 ? "w-36" : "w-28"}`} />
          {index % 3 === 0 && <RouteBar className="h-4 w-3" />}
        </div>
      ))}
    </div>
  </aside>
);

const LoadingFooterSkeleton = () => (
  <footer aria-hidden="true" className="sf-footer">
    <div className="sf-footer__inner">
      <div className="grid gap-8 sm:grid-cols-2 lg:grid-cols-[161px_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <div className="grid content-start gap-4">
          <RouteBar className="h-10 w-40" />
          <RouteBar className="h-4 w-24" />
          <RouteBar className="h-4 w-32" />
          <RouteBar className="h-4 w-36" />
        </div>
        {Array.from({ length: 3 }, (_, column) => (
          <div className="grid content-start gap-3" key={column}>
            <RouteBar className="h-5 w-36" />
            <RouteBar className="h-4 w-28" />
            <RouteBar className="h-4 w-36" />
            <RouteBar className="h-4 w-32" />
            <RouteBar className="h-4 w-24" />
          </div>
        ))}
      </div>
    </div>
  </footer>
);

/**
 * The route's loading state. A client navigation replaces the whole page, header included, so in the browser the
 * skeleton keeps the full shell around it. The server streams this fallback into every document before the page
 * itself, where it only fills the moment until the page arrives: there it is a frame of the shell's size, not one
 * more copy of the header, catalogue sidebar and footer (about 64 kB of hidden HTML per loading boundary).
 * That streamed frame stays a frame when it hydrates: turning it into the full shell would show a second header
 * beside the page's streamed one, and a shopper typing into its search box would lose the text when the page
 * replaces it.
 */
export const RouteLoading = ({
  children,
  wide = false,
}: {
  children?: ReactNode;
  wide?: boolean;
}) => {
  const cs = useDictionary();
  // Hydration reads the server snapshot (false); a client navigation renders it fresh in the browser (true).
  // The first answer is kept: the snapshot's later switch to true would turn a hydrated frame into a second shell.
  const firstRenderInBrowser = useSyncExternalStore(subscribe, inBrowser, onServer);
  const [browser] = useReducer(keepFirst, firstRenderInBrowser);
  const skeleton = (
    <div className="grid gap-(--dimension-24)" data-route-loading="">
      <output aria-busy="true" aria-label={cs.notifications.loading} className="sr-only" />
      {children ?? <CatalogSkeleton />}
    </div>
  );
  if (browser) {
    return wide ? (
      <StorefrontWideShell>{skeleton}</StorefrontWideShell>
    ) : (
      <StorefrontShell>{skeleton}</StorefrontShell>
    );
  }
  return (
    <div className="sf-shell">
      <LoadingHeaderSkeleton />
      {wide ? (
        <div className="sf-wide-main">{skeleton}</div>
      ) : (
        <div className="sf-page-grid">
          <LoadingSidebarSkeleton />
          <div className="sf-main">{skeleton}</div>
        </div>
      )}
      <LoadingFooterSkeleton />
    </div>
  );
};
