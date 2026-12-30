// ŠroubShop's Slovak and English editorial page copy; the Czech one is in `src/content/pages.ts`.
import type { blogCopy, newsCopy, shippingCopy } from "@/content/pages";

export const shippingTranslations: Omit<typeof shippingCopy, "cs"> = {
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

export const newsTranslations: Omit<typeof newsCopy, "cs"> = {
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

export const blogTranslations: Omit<typeof blogCopy, "cs"> = {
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
