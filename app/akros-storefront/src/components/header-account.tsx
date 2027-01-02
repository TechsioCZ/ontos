"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import StoreLink from "@/components/store-link";
import { publishHeaderSession, useHeaderSession } from "@/features/account/header-session";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import { useDictionary, useMarket, useStoreHref, useStorePathname } from "@/ontos/market-context";
import { returnFrom, withReturn } from "@/ontos/return-address";

export const HeaderAccount = ({ block = false }: { readonly block?: boolean }) => {
  const copy = useDictionary().header;
  const router = useRouter();
  const storeHref = useStoreHref();
  const session = useHeaderSession();
  const companyName = useMarket()?.companyName;
  const [fragment, setFragment] = useState("");
  const query = useSearchParams()?.toString() ?? "";
  const returnTo = returnFrom(useStorePathname(), query === "" ? "" : `?${query}`, fragment);
  // Only the browser knows the fragment, and a soft navigation changes it without an event: read as the link is used.
  const readFragment = () => {
    setFragment(window.location.hash);
  };
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  // The mobile menu lists full-width ghost entries; the utility bar a compact link with its lock icon.
  const look = block
    ? ({ appearance: "ghost", block: true, className: "justify-start" } as const)
    : ({ icon: "icon-[mdi--lock]", iconSize: "sm" } as const);
  if (session === null || session === "anonymous") {
    return (
      <LinkButton
        as={StoreLink}
        data-sf-header-login
        // Absent while it is not known who is here: only a known guest's cart is kept by a sign-in.
        data-sf-header-session={session ?? undefined}
        href={withReturn("/prihlaseni", returnTo)}
        onFocus={readFragment}
        onPointerDown={readFragment}
        severity="secondary"
        size="sm"
        {...look}
      >
        {copy.login}
      </LinkButton>
    );
  }

  const logout = async () => {
    setPending(true);
    setFailed(false);
    let signedOut: boolean;
    try {
      const response = await fetch("/api/ontos/account", {
        body: JSON.stringify({ operation: "logout" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      signedOut = response.ok;
    } catch {
      signedOut = false;
    }
    setPending(false);
    if (!signedOut) {
      setFailed(true);
      return;
    }
    // The next person on this device never sees this one's carts, checkout or order.
    resetCustomerData();
    publishHeaderSession("anonymous");
    router.replace(storeHref("/prihlaseni"));
    router.refresh();
  };

  return (
    <span className="sf-header__session" data-sf-header-session={session}>
      {companyName !== undefined && session === "authenticated" && (
        <span className="max-w-60 truncate text-sm" data-sf-header-company>
          {companyName}
        </span>
      )}
      <LinkButton
        as={StoreLink}
        href={session === "authenticated" ? "/muj-ucet" : "/dokonceni-registrace"}
        severity="secondary"
        size="sm"
        {...look}
      >
        {session === "authenticated" ? copy.account : copy.registration}
      </LinkButton>
      <Button
        appearance="ghost"
        block={block}
        disabled={pending}
        onClick={() => {
          void logout();
        }}
        severity="secondary"
        size="sm"
      >
        {pending ? copy.loggingOut : copy.logout}
      </Button>
      {failed && <span role="alert">{copy.logoutFailed}</span>}
    </span>
  );
};
