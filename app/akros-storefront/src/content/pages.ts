// Editorial page copy: Czech here, ŠroubShop's other languages in `src/sroubshop/page-copy.ts`.
import type { PerLocale } from "@/brand/types";
import { blogTranslations, newsTranslations, shippingTranslations } from "@/sroubshop/page-copy";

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
  ...shippingTranslations,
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
  ...newsTranslations,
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
  ...blogTranslations,
};
