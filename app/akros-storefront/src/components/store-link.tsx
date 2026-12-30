"use client";
import { Schema } from "effect";
import NextLink from "next/link";
import type { ComponentProps } from "react";
import { useStoreHref } from "@/ontos/market-context";
import { startNavigationProgress } from "@/components/navigation-start";

type Href = ComponentProps<typeof NextLink>["href"];

/** Internal hrefs stay inside the current market: `/kosik` → `/cs/kosik`. */
const isHrefString = Schema.is(Schema.String);
const marketHref = (href: Href, storeHref: (href: string) => string): Href => {
  if (isHrefString(href)) {
    return storeHref(href);
  }
  if (isHrefString(href.pathname)) {
    return { ...href, pathname: storeHref(href.pathname) };
  }
  return href;
};

/** Catalog pages carry fresh prices and stock: fetch on navigation, never prefetch a price-bearing RSC. */
const StoreLink = ({ href, onNavigate, ...props }: ComponentProps<typeof NextLink>) => {
  const target = marketHref(href, useStoreHref());
  return (
    <NextLink
      {...props}
      href={target}
      onNavigate={(event) => {
        onNavigate?.(event);
        // The article breadcrumb and back link should return to the actual
        // listing (including pagination), never an unrelated previous site.
        if (
          href === "/blog" &&
          isHrefString(target) &&
          window.location.pathname.startsWith(`${target}/`)
        ) {
          const current = window.navigation?.currentEntry;
          const previous = current && window.navigation.entries()[current.index - 1];
          if (isHrefString(previous?.url) && new URL(previous.url).pathname === target) {
            event.preventDefault();
            window.history.back();
            return;
          }
        }
        startNavigationProgress(isHrefString(target) ? target : undefined);
      }}
      prefetch={false}
    />
  );
};

export default StoreLink;
