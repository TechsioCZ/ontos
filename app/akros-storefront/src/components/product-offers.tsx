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
  /** The prices were asked for again, because a read of this page's variants was refused. Once: see `refuseRead`. */
  reasked?: true;
  /** Absent until the page's request has answered; null when it failed. */
  sections?: OfferSections | null;
}
const Offers = createContext<Pick<Offer, "sections"> | undefined>(undefined);
const Refuse = createContext<((guest: ProductSections) => void) | undefined>(undefined);
const RefuseRead = createContext<((generation: number) => void) | undefined>(undefined);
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
  const { reasked } = offer;
  useEffect(() => {
    let active = true;
    const publish = (sections: OfferSections | null) => {
      if (active) {
        setOffer((current) => {
          if (current.load !== loadAction || current.reasked !== reasked) {
            return current;
          }
          const answered = { ...current, sections };
          const { generation } = current;
          if (sections === null || sections.sessionRefused === generation.asGuest) {
            return answered;
          }
          // Asked again after a refused read, the page may find a newer session: its variants are read for that one.
          return sections.sessionRefused
            ? asGuest(answered)
            : { ...answered, generation: { asGuest: false, id: generation.id + 1 } };
        });
      }
    };
    const stop = onCustomerDataReset(() => {
      active = false;
      setOffer(({ sections: _ended, ...current }) => asGuest(current));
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
  }, [loadAction, reasked]);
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
  /**
   * The variants are read long after the page's prices, and the session may end in between. Those prices go at once, also
   * when they are still on their way, and are asked for again with whatever session the browser has now. Refused once
   * more after that, the page stays without them instead of asking for ever.
   */
  const refuseRead = useCallback(
    (generation: number) =>
      setOffer((current) => {
        if (current.load !== loadAction || current.generation.id !== generation) {
          return current;
        }
        const ended = asGuest({ generation: current.generation, load: loadAction, reasked: true });
        return current.reasked === true ? { ...ended, sections: null } : ended;
      }),
    [loadAction],
  );
  return (
    <Generation.Provider value={offer.generation}>
      <Refuse.Provider value={refuse}>
        <RefuseRead.Provider value={loadAction && refuseRead}>
          <Offers.Provider value={offer}>{children}</Offers.Provider>
        </RefuseRead.Provider>
      </Refuse.Provider>
    </Generation.Provider>
  );
};

/** For whatever reads this page's prices by itself (the full variant table, the variant choosers). */
export const useOfferGeneration = () => useContext(Generation);

/** Takes the generation whose variant read was refused. Absent where no customer's prices are shown beside them. */
export const useRefusedRead = () => useContext(RefuseRead);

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
