"use client";

import StoreLink from "@/components/store-link";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";

import type { ReactNode } from "react";

export const PrimaryLinkButton = ({
  children,
  href,
  size = "md",
  uppercase = true,
}: {
  children: ReactNode;
  href: string;
  size?: "sm" | "md" | "lg";
  uppercase?: boolean;
}) => (
  <LinkButton as={StoreLink} href={href} severity="primary" size={size} uppercase={uppercase}>
    {children}
  </LinkButton>
);
