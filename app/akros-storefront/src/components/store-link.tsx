"use client";
import { Schema } from "effect";
import NextLink from "next/link";
import type { ComponentProps } from "react";
import { useMarket } from "@/ontos/market-context";
import { localizeHref } from "@/ontos/market-locale";
import { startNavigationProgress } from "@/components/navigation-start";

type Href = ComponentProps<typeof NextLink>["href"];

/** Internal hrefs stay inside the current market: `/kosik` → `/sk/kosik`. */
const isHrefString = Schema.is(Schema.String);
const marketHref = (href: Href, locale: string | undefined): Href => {
  if (isHrefString(href)) {
    return localizeHref(href, locale);
  }
  if (isHrefString(href.pathname)) {
    return { ...href, pathname: localizeHref(href.pathname, locale) };
  }
  return href;
};

/** Catalog pages carry fresh prices and stock: fetch on navigation, never prefetch a price-bearing RSC. */
const StoreLink = ({ href, onNavigate, ...props }: ComponentProps<typeof NextLink>) => {
  const target = marketHref(href, useMarket()?.locale);
  return (
    <NextLink
      {...props}
      href={target}
      onNavigate={(event) => {
        onNavigate?.(event);
        startNavigationProgress(isHrefString(target) ? target : undefined);
      }}
      prefetch={false}
    />
  );
};

export default StoreLink;
