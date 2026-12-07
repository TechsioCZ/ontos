"use client";

import StoreLink from "@/components/store-link";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import type { LinkButtonProps } from "@techsio/ui-kit/atoms/link-button";

export const AccountLink = (props: Omit<LinkButtonProps<typeof StoreLink>, "as">) => (
  <LinkButton as={StoreLink} {...props} />
);
