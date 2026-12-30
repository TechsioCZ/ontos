import { headers } from "next/headers";
import { Suspense } from "react";
import type { ReactNode } from "react";
import { portalCookie } from "@/ontos/account";

/** Guest cards are part of the document. Never put public cards in a personal price placeholder. */
export const CustomerPriceSection = async ({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) => {
  const requestHeaders = await headers();
  if (portalCookie(requestHeaders.get("cookie")) === "") {
    return await children;
  }
  return (
    <Suspense
      fallback={
        <output aria-busy="true" className="block min-h-96">
          {label}
        </output>
      }
    >
      {children}
    </Suspense>
  );
};
