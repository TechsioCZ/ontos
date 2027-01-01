"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { onCustomerDataReset } from "@/features/cart/reset-customer-data";

export interface OfferSections {
  buying: ReactNode;
  print: ReactNode;
  recommendations: ReactNode;
  variants: ReactNode;
}
const Offers = createContext<OfferSections | null | undefined>(undefined);

/**
 * A single post-hydration request fills all price-bearing regions; the recommended cards stream in last. No prices in
 * browser storage.
 */
export const ProductOffers = ({
  children,
  loadAction,
}: {
  children: ReactNode;
  loadAction?: () => Promise<OfferSections>;
}) => {
  const [answer, setAnswer] = useState<{
    load: typeof loadAction;
    sections: OfferSections | null;
  }>();
  useEffect(() => {
    let active = true;
    const publish = (sections: OfferSections | null) => {
      if (active) {
        setAnswer({ load: loadAction, sections });
      }
    };
    const stop = onCustomerDataReset(() => {
      active = false;
      setAnswer(undefined);
    });
    const load = async () => {
      if (!loadAction) {
        return;
      }
      try {
        publish(await loadAction());
      } catch {
        publish(null);
      }
    };
    void load();
    return () => {
      active = false;
      stop();
    };
  }, [loadAction]);
  const sections = answer && answer.load === loadAction ? answer.sections : undefined;
  return <Offers.Provider value={sections}>{children}</Offers.Provider>;
};

export const OfferSlot = ({
  children,
  failed,
  name,
}: {
  children?: ReactNode;
  failed?: string;
  name: keyof OfferSections;
}): ReactNode => {
  const sections = useContext(Offers);
  if (sections === undefined) {
    return children;
  }
  if (sections === null) {
    return failed === undefined ? null : <p role="alert">{failed}</p>;
  }
  return sections[name];
};
