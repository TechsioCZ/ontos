"use client";

import {
  Component,
  createContext,
  Fragment,
  useCallback,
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
/** One session's prices on this page, and every read made for them. */
export interface OfferGeneration {
  /** The session of these prices has ended: a read asks without it. */
  readonly asGuest: boolean;
  /** Changes whenever what was read before may belong to another session. Drop it then, also what is on its way. */
  readonly id: number;
}
interface Offer {
  generation: OfferGeneration;
  load: (() => Promise<OfferSections>) | undefined;
  /** Absent until the page's request has answered; null when it failed. */
  sections?: OfferSections | null;
}
const Offers = createContext<Pick<Offer, "sections"> | undefined>(undefined);
const Refuse = createContext<((guest: ProductSections) => void) | undefined>(undefined);
const Generation = createContext<OfferGeneration>({ asGuest: false, id: 0 });

/** The next generation, without the session of the one before it. */
const asGuest = (offer: Offer): Offer => ({
  ...offer,
  generation: { asGuest: true, id: offer.generation.id + 1 },
});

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
  const [offer, setOffer] = useState<Offer>(() => ({
    generation: { asGuest: false, id: 0 },
    load: loadAction,
  }));
  // A page rendered anew speaks for the session of its own request.
  if (offer.load !== loadAction) {
    setOffer({
      generation: { asGuest: false, id: offer.generation.id + 1 },
      load: loadAction,
    });
  }
  useEffect(() => {
    let active = true;
    const publish = (sections: OfferSections | null) => {
      if (active) {
        setOffer((current) => {
          if (current.load !== loadAction) {
            return current;
          }
          const answered = { ...current, sections };
          return sections?.sessionRefused === true ? asGuest(answered) : answered;
        });
      }
    };
    const stop = onCustomerDataReset(() => {
      active = false;
      setOffer((current) => asGuest({ generation: current.generation, load: current.load }));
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
  // A refusal that comes after a sign-out, or for an earlier page, finds no sections of its own to replace.
  const refuse = useCallback(
    (guest: ProductSections) =>
      setOffer((current) =>
        current.load === loadAction && current.sections?.sessionRefused === false
          ? asGuest({
              ...current,
              sections: { ...current.sections, ...guest, sessionRefused: true },
            })
          : current,
      ),
    [loadAction],
  );
  return (
    <Generation.Provider value={offer.generation}>
      <Refuse.Provider value={refuse}>
        <Offers.Provider value={offer}>{children}</Offers.Provider>
      </Refuse.Provider>
    </Generation.Provider>
  );
};

/** For whatever reads this page's prices by itself (the full variant table, the variant choosers). */
export const useOfferGeneration = () => useContext(Generation);

/**
 * Arrives with cards whose session was refused after the product had been priced for it: the product's prices, its
 * purchase and its print become a guest's before these cards are painted.
 */
export const RefusedOffer = (guest: ProductSections) => {
  const refuse = useContext(Refuse);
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
