"use client";

import { constVoid } from "effect/Function";
import { useReducer, useSyncExternalStore } from "react";
import { Skeleton } from "@techsio/ui-kit/atoms/skeleton";

import { StorefrontShell } from "@/components/storefront-shell";
import { useDictionary } from "@/ontos/market-context";

const subscribe = () => constVoid;
const inBrowser = () => true;
const onServer = () => false;
const keepFirst = (first: boolean) => first;

/**
 * The route's loading state. A client navigation replaces the whole page, header included, so in the browser the
 * skeleton keeps the full shell around it. The server streams this fallback into every document before the page
 * itself, where it only fills the moment until the page arrives: there it is a frame of the shell's size, not one
 * more copy of the header, catalogue sidebar and footer (about 64 kB of hidden HTML per loading boundary).
 * That streamed frame stays a frame when it hydrates: turning it into the full shell would show a second header
 * beside the page's streamed one, and a shopper typing into its search box would lose the text when the page
 * replaces it.
 */
export const RouteLoading = ({ message }: { message?: string } = {}) => {
  const cs = useDictionary();
  // Hydration reads the server snapshot (false); a client navigation renders it fresh in the browser (true).
  // The first answer is kept: the snapshot's later switch to true would turn a hydrated frame into a second shell.
  const firstRenderInBrowser = useSyncExternalStore(subscribe, inBrowser, onServer);
  const [browser] = useReducer(keepFirst, firstRenderInBrowser);
  // A route reached right after placing an order says what it opens, not a catalogue skeleton.
  const skeleton =
    message === undefined ? (
      <div className="grid gap-(--dimension-24)" data-route-loading="">
        <output aria-busy="true" aria-label={cs.notifications.loading} className="sr-only" />
        <Skeleton.Rectangle aria-hidden className="h-(--dimension-32) max-w-[60%] rounded-sm" />
        <div className="grid grid-cols-2 gap-(--dimension-16) md:grid-cols-4">
          {Array.from({ length: 8 }, (_, index) => (
            <Skeleton.Rectangle aria-hidden className="aspect-[3/4] rounded-sm" key={index} />
          ))}
        </div>
      </div>
    ) : (
      <output className="block py-12 text-center" data-route-loading="">
        {message}
      </output>
    );
  if (browser) {
    return <StorefrontShell>{skeleton}</StorefrontShell>;
  }
  return (
    <div className="sf-shell">
      <div aria-hidden="true" className="sf-route-loading__header" />
      <div className="sf-page-grid">
        <div aria-hidden="true" />
        <div className="sf-main">{skeleton}</div>
      </div>
    </div>
  );
};
