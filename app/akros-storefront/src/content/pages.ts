// Editorial page copy per brand language (`cs`, `sk`, `en`). Functions take the brand name where the text names the shop.
import type { PerLocale } from "@/brand/types";

/** Doprava a platba (delivery and payment) page. */
export const shippingCopy: PerLocale<{
  /** Shown only while the card gateway is offered. */
  cardText: string;
  codFee: (fee: string) => string;
  freeFrom: (total: string, cod: boolean) => string;
  methodsHeading: string;
  noMethods: string;
  noPayment: string;
  paymentHeading: string;
  /** Before the shipping names a payment goes with, when it does not go with every one. */
  paymentWith: string;
}> = {
  cs: {
    cardText: "Platba kartou probíhá v platební bráně; platební údaje zadáte až tam.",
    codFee: (fee) => `Dobírka: ${fee}`,
    freeFrom: (total, cod) =>
      `${cod ? "Doprava i dobírka" : "Doprava"} zdarma při hodnotě zboží po slevách včetně DPH alespoň ${total}.`,
    methodsHeading: "Způsoby dopravy",
    noMethods: "Žádný způsob dopravy není dostupný.",
    noPayment: "Žádný způsob platby není dostupný.",
    paymentHeading: "Platba",
    paymentWith: "Jen s dopravou:",
  },
  en: {
    cardText: "Card payment takes place in the payment gateway; enter payment details there.",
    codFee: (fee) => `Cash on delivery: ${fee}`,
    freeFrom: (total, cod) =>
      `Free delivery${cod ? " and free cash on delivery" : ""} when the goods total at least ${total} after discounts, including VAT.`,
    methodsHeading: "Delivery methods",
    noMethods: "No delivery method is available.",
    noPayment: "No payment method is available.",
    paymentHeading: "Payment",
    paymentWith: "Only with:",
  },
  sk: {
    cardText: "Platba kartou prebieha v platobnej bráne; platobné údaje zadáte až tam.",
    codFee: (fee) => `Dobierka: ${fee}`,
    freeFrom: (total, cod) =>
      `${cod ? "Doprava aj dobierka" : "Doprava"} zdarma pri hodnote tovaru po zľavách vrátane DPH aspoň ${total}.`,
    methodsHeading: "Spôsoby dopravy",
    noMethods: "Žiadny spôsob dopravy nie je dostupný.",
    noPayment: "Žiadny spôsob platby nie je dostupný.",
    paymentHeading: "Platba",
    paymentWith: "Len s dopravou:",
  },
};

/** Novinky a akce (news and offers) page chrome; the products come from OntOS. */
export const newsCopy: PerLocale<{
  badge: string;
  heading: string;
  heroAction: string;
  heroAlt: string;
  intro: string;
  newAll: string;
  newHeading: string;
  saleAll: string;
  saleHeading: string;
  title: string;
}> = {
  cs: {
    badge: "NABÍDKA Z KATALOGU",
    heading: "Novinky a akce",
    heroAction: "Zobrazit akční nabídku",
    heroAlt: "Imbusové šrouby v automatizované výrobě",
    intro:
      "Prohlédněte si výběr novinek a produkty označené v katalogu jako akční. Zobrazené prodejní ceny vycházejí z katalogu OntOS.",
    newAll: "Zobrazit všechny novinky",
    newHeading: "Nové nerezové produkty v nabídce",
    saleAll: "Zobrazit celou akční nabídku",
    saleHeading: "Akční nabídky a výprodej",
    title: "Novinky a akce",
  },
  en: {
    badge: "FROM THE CATALOGUE",
    heading: "New products and offers",
    heroAction: "View special offers",
    heroAlt: "Hex socket screws in automated production",
    intro:
      "Browse our new products and the items marked as special offers in the catalogue. The selling prices shown come from the OntOS catalogue.",
    newAll: "View all new products",
    newHeading: "New stainless steel products",
    saleAll: "View all special offers",
    saleHeading: "Special offers and clearance",
    title: "New products and offers",
  },
  sk: {
    badge: "PONUKA Z KATALÓGU",
    heading: "Novinky a akcie",
    heroAction: "Zobraziť akciovú ponuku",
    heroAlt: "Imbusové skrutky v automatizovanej výrobe",
    intro:
      "Pozrite si výber noviniek a produkty označené v katalógu ako akciové. Zobrazené predajné ceny vychádzajú z katalógu OntOS.",
    newAll: "Zobraziť všetky novinky",
    newHeading: "Nové nerezové produkty v ponuke",
    saleAll: "Zobraziť celú akciovú ponuku",
    saleHeading: "Akciové ponuky a výpredaj",
    title: "Novinky a akcie",
  },
};

/** Blog chrome; the articles themselves are OntOS Content (`src/ontos/articles.ts`). */
export const blogCopy: PerLocale<{
  backToBlog: string;
  empty: string;
  intro: string;
  readMore: string;
  title: string;
}> = {
  cs: {
    backToBlog: "← Zpět na blog",
    empty: "Zatím zde nejsou žádné články.",
    intro: "Návody, rady a novinky ze světa spojovacího a nerezového materiálu.",
    readMore: "Více",
    title: "Blog",
  },
  en: {
    backToBlog: "← Back to the blog",
    empty: "There are no articles here yet.",
    intro: "Guides, advice and news about fasteners and stainless steel.",
    readMore: "More",
    title: "Blog",
  },
  sk: {
    backToBlog: "← Späť na blog",
    empty: "Zatiaľ tu nie sú žiadne články.",
    intro: "Návody, rady a novinky zo sveta spojovacieho a nerezového materiálu.",
    readMore: "Viac",
    title: "Blog",
  },
};
