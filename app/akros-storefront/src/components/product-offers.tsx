"use client";

import {
  Component,
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import type { ReactNode } from "react";
import { onCustomerDataReset } from "@/features/cart/reset-customer-data";

/** What the product itself is shown, bought and printed at. */
export interface ProductSections {
  buying: ReactNode;
  print: ReactNode;
  variants: ReactNode;
}
export interface OfferSections extends ProductSections {
  recommendations: ReactNode;
  /** The portal refused the session: these are a guest's prices, and so must be everything that comes later. */
  sessionRefused: boolean;
}
interface Offer {
  load: (() => Promise<OfferSections>) | undefined;
  refuse: (guest: ProductSections) => void;
  sections: OfferSections | null;
}
const Offers = createContext<Offer | undefined>(undefined);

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
  const [answer, setAnswer] = useState<Offer>();
  useEffect(() => {
    let active = true;
    const refuse = (guest: ProductSections) => {
      if (active) {
        setAnswer((current) => {
          if (current?.load !== loadAction || current?.sections?.sessionRefused !== false) {
            return current;
          }
          return {
            ...current,
            sections: { ...current.sections, ...guest, sessionRefused: true },
          };
        });
      }
    };
    const publish = (sections: OfferSections | null) => {
      if (active) {
        setAnswer({ load: loadAction, refuse, sections });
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
  const offer = answer?.load === loadAction ? answer : undefined;
  return <Offers.Provider value={offer}>{children}</Offers.Provider>;
};

/** Whether the prices on this page are a guest's because the portal refused its session. */
export const useOfferSessionRefused = () => useContext(Offers)?.sections?.sessionRefused === true;

/**
 * Arrives with cards whose session was refused after the product had been priced for it: the product's prices, its
 * purchase and its print become a guest's before these cards are painted.
 */
export const RefusedOffer = (guest: ProductSections) => {
  const refuse = useContext(Offers)?.refuse;
  const { buying, print, variants } = guest;
  useLayoutEffect(() => {
    refuse?.({ buying, print, variants });
  }, [buying, print, refuse, variants]);
  return null;
};

/** The cards stream behind the product: a connection that breaks under them takes away the cards alone. */
class OptionalOffer extends Component<{ children: ReactNode }, { failed: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

export const OfferSlot = ({
  children,
  failed,
  name,
}: {
  children?: ReactNode;
  failed?: string;
  name: keyof ProductSections | "recommendations";
}): ReactNode => {
  const sections = useContext(Offers)?.sections;
  if (sections === undefined) {
    return children;
  }
  if (sections === null) {
    return failed === undefined ? null : <p role="alert">{failed}</p>;
  }
  if (name === "recommendations") {
    return <OptionalOffer>{sections.recommendations}</OptionalOffer>;
  }
  // A refused session starts over: nothing chosen at the customer's price stays in the guest's purchase.
  return <Fragment key={sections.sessionRefused ? "guest" : "customer"}>{sections[name]}</Fragment>;
};
