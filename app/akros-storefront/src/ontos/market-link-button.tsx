"use client";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";

/** A full-page market switch from a server-rendered page; LinkButton attaches a click handler, so it renders on the client. */
export const MarketLinkButton = ({ href, label }: { href: string; label: string }) => (
  <LinkButton appearance="outline" href={href} severity="primary" size="sm">
    {label}
  </LinkButton>
);
