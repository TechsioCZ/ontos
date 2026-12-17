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

/**
 * The route's loading state. A client navigation replaces the whole page, header included, so in the browser the
 * skeleton keeps the full shell around it. The server streams this fallback into every document before the page
 * itself, where it only fills the moment until the page arrives: there it is a frame of the shell's size, not one
 * more copy of the header, catalogue sidebar and footer (about 64 kB of hidden HTML per loading boundary).
 * That streamed frame stays a frame when it hydrates: turning it into the full shell would show a second header
 * beside the page's streamed one, and a shopper typing into its search box would lose the text when the page
 * replaces it.
 * A `wide` route (no catalogue sidebar) gets the wide shell and its own skeleton of what it will show.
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
      <div aria-hidden="true" className="sf-route-loading__header" />
      {wide ? (
        <div className="sf-wide-main">{skeleton}</div>
      ) : (
        <div className="sf-page-grid">
          <div aria-hidden="true" />
          <div className="sf-main">{skeleton}</div>
        </div>
      )}
    </div>
  );
};
