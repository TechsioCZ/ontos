"use client";

import { useEffect, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { publishHeaderSession } from "@/features/account/header-session";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import { cs } from "@/i18n/cs";
import { staffSessionId } from "@/lib/staff-session";

export interface ActingStaff {
  readonly customerName: string;
  readonly expiresAt: string;
  readonly staffName: string;
  readonly testOrders: boolean;
}

/** The tab leaves the customer: nothing of theirs stays in this browser, and the shop loads again as who is signed in. */
const leave = () => {
  resetCustomerData();
  publishHeaderSession("anonymous");
  window.location.assign("/cs");
};

const copy = cs.staffSession;

/**
 * All tabs share one session. A tab drawn for another staff session than the browser holds now (or for none) drops what
 * it shows at once and loads again as who is signed in, with that session's banner.
 */
export const StaffSessionWatch = ({ shown }: { readonly shown: string }) => {
  useEffect(() => {
    const check = () => {
      if (staffSessionId(document.cookie) !== shown) {
        leave();
      }
    };
    check();
    // The cookie event reaches a tab nobody touches; the others a browser without it, and a page kept for "back".
    const changes = "cookieStore" in window ? window.cookieStore : null;
    changes?.addEventListener("change", check);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      changes?.removeEventListener("change", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [shown]);
  return <span data-staff-session={shown} hidden />;
};

/** Leaves the customer by itself the moment the session's time is up. */
const LeaveAt = ({ expiresAt }: { readonly expiresAt: string }) => {
  useEffect(() => {
    const timer = setTimeout(leave, Math.max(0, Date.parse(expiresAt) - Date.now()));
    return () => {
      clearTimeout(timer);
    };
  }, [expiresAt]);
  return null;
};

/** Fixed above the page until the session ends: by "Ukončit", or by itself when its time is up. */
export const StaffSessionBanner = ({ acting }: { readonly acting?: ActingStaff }) => {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const end = async () => {
    setPending(true);
    setFailed(false);
    try {
      const response = await fetch("/api/ontos/account", {
        body: JSON.stringify({ operation: "logout" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (response.ok) {
        leave();
        return;
      }
    } catch {
      // Said below: the session may still be live.
    }
    setPending(false);
    setFailed(true);
  };

  return (
    <section aria-label={copy.label} className="sf-staff-session" role="alert">
      {acting !== undefined && <LeaveAt expiresAt={acting.expiresAt} />}
      <p>
        <strong>
          {acting === undefined
            ? copy.actingUnknown
            : copy.actingAs(acting.customerName, acting.staffName)}
        </strong>
        {acting?.testOrders === true && <span> {copy.testOrders}</span>}
        {failed && <span> {copy.endFailed}</span>}
      </p>
      <Button
        disabled={pending}
        onClick={() => {
          void end();
        }}
        severity="secondary"
        size="sm"
      >
        {pending ? copy.ending : copy.end}
      </Button>
    </section>
  );
};
