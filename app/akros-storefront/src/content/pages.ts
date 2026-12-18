// Editorial page copy per brand language (`cs`, `sk`, `en`). Functions take the brand name where the text names the shop.
import type { PerLocale } from "@/brand/types";

export interface TextPage {
  lead: string;
  sections: readonly { paragraphs: readonly string[]; title: string }[];
  title: string;
}

/** Obchodní podmínky (terms) page. */
export const termsPage: PerLocale<(name: string) => TextPage> = {
  cs: (name) => ({
    lead: `Zkrácené informace pro prezentační e-shop ${name}.`,
    sections: [
      {
        paragraphs: [
          "DEMO objednávka se uloží do odděleného prezentačního prostředí. Nevzniká platební závazek, nic neplatíte a zboží nebude odesláno ani doručeno. Ceny a dostupnost přebíráme z OntOS.",
        ],
        title: "Objednávka a cena",
      },
      {
        paragraphs: [
          `Kontaktní formulář předává podnět týmu ${name} jako úkol v OntOS. Podnět k reklamaci není automaticky veden jako reklamační případ. Úplná pravidla pro objednávky, odstoupení a reklamace musí před produkčním provozem dodat provozovatel.`,
        ],
        title: "Odstoupení a reklamace",
      },
    ],
    title: "Obchodní podmínky",
  }),
  en: (name) => ({
    lead: `Summary terms for the ${name} demo shop.`,
    sections: [
      {
        paragraphs: [
          "A DEMO order is saved in a separate demo environment. No payment obligation arises, you pay nothing, and no goods are shipped or delivered. Prices and availability come from OntOS.",
        ],
        title: "Order and price",
      },
      {
        paragraphs: [
          `The contact form passes your request to the ${name} team as a task in OntOS. A complaint request is not automatically registered as a formal complaint. The operator must supply the full rules for orders, withdrawal and complaints before the shop goes live.`,
        ],
        title: "Withdrawal and complaints",
      },
    ],
    title: "Terms and conditions",
  }),
  sk: (name) => ({
    lead: `Skrátené informácie pre ukážkový e-shop ${name}.`,
    sections: [
      {
        paragraphs: [
          "DEMO objednávka sa uloží do oddeleného ukážkového prostredia. Nevzniká platobný záväzok, nič neplatíte a tovar nebude odoslaný ani doručený. Ceny a dostupnosť preberáme z OntOS.",
        ],
        title: "Objednávka a cena",
      },
      {
        paragraphs: [
          `Kontaktný formulár odovzdáva podnet tímu ${name} ako úlohu v OntOS. Podnet na reklamáciu sa automaticky nevedie ako reklamačný prípad. Úplné pravidlá pre objednávky, odstúpenie od zmluvy a reklamácie musí pred produkčnou prevádzkou dodať prevádzkovateľ.`,
        ],
        title: "Odstúpenie a reklamácie",
      },
    ],
    title: "Obchodné podmienky",
  }),
};

/** Ochrana osobních údajů (GDPR) page. */
export const privacyPage: PerLocale<(name: string) => TextPage> = {
  cs: (name) => ({
    lead: `Informace o zpracování údajů v prezentačním prostředí ${name}.`,
    sections: [
      {
        paragraphs: [
          `Kontaktní formulář odesílá jméno, e-mail a zprávu do OntOS, kde vzniká úkol pro tým ${name}. Podněty k reklamaci a dotazy na produkty zpracovává stejný tým. Oznámení o dotazu se zpracovává prostřednictvím e-mailové služby platformy. Košíky se ukládají v prohlížeči.`,
        ],
        title: "Jaká data zpracováváme",
      },
      {
        paragraphs: [
          "Odeslání dotazu není souhlas s marketingem a nepřihlašuje vás k newsletteru. Úplné právní informace včetně dob uchování a uplatnění práv musí dodat provozovatel před produkčním provozem. Do prezentačního prostředí nevkládejte citlivé údaje.",
        ],
        title: "Marketing a další informace",
      },
    ],
    title: "Ochrana osobních údajů",
  }),
  en: (name) => ({
    lead: `Information on how data is processed in the ${name} demo environment.`,
    sections: [
      {
        paragraphs: [
          `The contact form sends your name, e-mail and message to OntOS, where a task for the ${name} team is created. Complaint requests and product enquiries are handled by the same team. The notification about your enquiry is processed through the platform's e-mail service. Carts are stored in your browser.`,
        ],
        title: "What data we process",
      },
      {
        paragraphs: [
          "Sending an enquiry is not consent to marketing and does not subscribe you to our newsletter. The operator must provide the full legal information, including retention periods and how to exercise your rights, before the shop goes live. Do not enter sensitive data into this demo environment.",
        ],
        title: "Marketing and other information",
      },
    ],
    title: "Privacy policy",
  }),
  sk: (name) => ({
    lead: `Informácie o spracúvaní údajov v ukážkovom prostredí ${name}.`,
    sections: [
      {
        paragraphs: [
          `Kontaktný formulár odosiela meno, e-mail a správu do OntOS, kde vzniká úloha pre tím ${name}. Podnety na reklamáciu a otázky k produktom spracúva rovnaký tím. Oznámenie o otázke sa spracúva prostredníctvom e-mailovej služby platformy. Košíky sa ukladajú v prehliadači.`,
        ],
        title: "Aké údaje spracúvame",
      },
      {
        paragraphs: [
          "Odoslanie otázky nie je súhlasom s marketingom a neprihlasuje vás do newslettera. Úplné právne informácie vrátane dôb uchovávania a uplatnenia práv musí doplniť prevádzkovateľ pred produkčnou prevádzkou. Do ukážkového prostredia nevkladajte citlivé údaje.",
        ],
        title: "Marketing a ďalšie informácie",
      },
    ],
    title: "Ochrana osobných údajov",
  }),
};

/** Partnerský program page. */
export const partnerPage: PerLocale<(name: string) => TextPage> = {
  cs: (name) => ({
    lead: "Výhody pro pravidelné odběratele a firemní zákazníky.",
    sections: [
      {
        paragraphs: [
          "Partnerský program v prototypu představuje budoucí přístup k individuálním cenám, historii objednávek a rychlejšímu nákupu.",
        ],
        title: "Individuální podmínky",
      },
      {
        paragraphs: [
          "Pro demonstraci použijte registrační formulář. Registrace se zpracuje pouze lokálně a nic neodesílá.",
        ],
        title: "Jak se zapojit",
      },
    ],
    title: `Partnerský program ${name}`,
  }),
  en: (name) => ({
    lead: "Benefits for regular and business customers.",
    sections: [
      {
        paragraphs: [
          "In this prototype, the partner programme previews future access to individual prices, order history and faster ordering.",
        ],
        title: "Individual terms",
      },
      {
        paragraphs: [
          "To try it, use the registration form. Registration is processed locally only and nothing is sent.",
        ],
        title: "How to join",
      },
    ],
    title: `${name} partner programme`,
  }),
  sk: (name) => ({
    lead: "Výhody pre pravidelných odberateľov a firemných zákazníkov.",
    sections: [
      {
        paragraphs: [
          "Partnerský program v prototype predstavuje budúci prístup k individuálnym cenám, histórii objednávok a rýchlejšiemu nákupu.",
        ],
        title: "Individuálne podmienky",
      },
      {
        paragraphs: [
          "Na ukážku použite registračný formulár. Registrácia sa spracuje iba lokálne a nič sa neodosiela.",
        ],
        title: "Ako sa zapojiť",
      },
    ],
    title: `Partnerský program ${name}`,
  }),
};

/** Reklamace (complaints) page: heading and intro, the form follows. */
export const claimsCopy: PerLocale<{ intro: (name: string) => string; title: string }> = {
  cs: {
    intro: (name) =>
      `Popište problém a uveďte číslo objednávky a kód produktu. Podnět uložíme jako úkol pro podporu ${name} v OntOS. Nejde o automatické založení reklamačního případu; další postup s vámi dohodne pracovník podpory.`,
    title: "Reklamace",
  },
  en: {
    intro: (name) =>
      `Describe the problem and give your order number and product code. We save your request as a task for the ${name} support team in OntOS. This does not open a complaint case automatically; a support agent will agree the next steps with you.`,
    title: "Complaints",
  },
  sk: {
    intro: (name) =>
      `Opíšte problém a uveďte číslo objednávky a kód produktu. Podnet uložíme ako úlohu pre podporu ${name} v OntOS. Nie je to automatické založenie reklamačného prípadu; ďalší postup s vami dohodne pracovník podpory.`,
    title: "Reklamácie",
  },
};

/** Doprava a platba (delivery and payment) page. */
export const shippingCopy: PerLocale<{
  /** Shown only while the card gateway is offered. */
  cardText: string;
  metadataTitle: string;
  methodNote: string;
  methodsHeading: string;
  noMethods: string;
  noPayment: string;
  paymentHeading: string;
  paymentText: string;
  /** Before the shipping names a payment goes with, when it does not go with every one. */
  paymentWith: string;
  title: string;
}> = {
  cs: {
    cardText:
      "Platba kartou otevře testovací platební bránu, kde se nezadávají skutečné platební údaje.",
    metadataTitle: "Doprava a platba",
    methodNote: "Aktuální ceník OntOS. Termín doručení ani rezervace dopravce nejsou dostupné.",
    methodsHeading: "Způsoby dopravy",
    noMethods: "Žádný způsob dopravy není dostupný.",
    noPayment: "Žádný způsob platby není dostupný.",
    paymentHeading: "Platba",
    paymentText:
      "Způsob platby vyberete v košíku. Bankovní převod, dobírka a platba v prodejně se evidují jako neuhrazené, dokud úhradu nepotvrdí náš účetní systém.",
    paymentWith: "Jen s dopravou:",
    title: "Informace o dopravě a možnostech platby",
  },
  en: {
    cardText:
      "Card payment opens a test payment gateway where no real payment details are entered.",
    metadataTitle: "Delivery and payment",
    methodNote:
      "Current price list from OntOS. Delivery dates and carrier bookings are not available.",
    methodsHeading: "Delivery methods",
    noMethods: "No delivery method is available.",
    noPayment: "No payment method is available.",
    paymentHeading: "Payment",
    paymentText:
      "Choose the payment method in the checkout. Bank transfer, cash on delivery and cash at the store are recorded as unpaid until our accounting system confirms the payment.",
    paymentWith: "Only with:",
    title: "Delivery and payment information",
  },
  sk: {
    cardText:
      "Platba kartou otvorí testovaciu platobnú bránu, kde sa nezadávajú skutočné platobné údaje.",
    metadataTitle: "Doprava a platba",
    methodNote:
      "Aktuálny cenník z OntOS. Termín doručenia ani rezervácia dopravcu nie sú dostupné.",
    methodsHeading: "Spôsoby dopravy",
    noMethods: "Žiadny spôsob dopravy nie je dostupný.",
    noPayment: "Žiadny spôsob platby nie je dostupný.",
    paymentHeading: "Platba",
    paymentText:
      "Spôsob platby vyberiete v košíku. Bankový prevod, dobierka a platba v predajni sa evidujú ako neuhradené, kým úhradu nepotvrdí náš účtovný systém.",
    paymentWith: "Len s dopravou:",
    title: "Informácie o doprave a možnostiach platby",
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

/** Blog page chrome and the featured story (the four article cards come from `blogArticles`). */
export const blogCopy: PerLocale<{
  badge: string;
  date: string;
  featuredAlt: string;
  featuredExcerpt: string;
  featuredTitle: string;
  latest: string;
  popularHeading: string;
  readFull: string;
  readingTime: string;
  readMore: string;
  searchHeading: string;
  searchLabel: string;
  searchPlaceholder: string;
  tags: readonly string[];
  title: string;
  toolsLabel: string;
}> = {
  cs: {
    badge: "NÁVODY A RADY",
    date: "12. února 2026",
    featuredAlt: "Nerezové šrouby třídy A2 a A4",
    featuredExcerpt:
      "Často se setkáváme s otázkou, který nerezový spojovací materiál zvolit. Je pro venkovní terasu lepší A2, nebo kyselinovzdorná A4? Podíváme se na odolnost vůči solím a praktické příklady z praxe.",
    featuredTitle: "Nerezová ocel A2 vs A4: Kompletní průvodce pro správnou volbu",
    latest: "Nejnovější příspěvky",
    popularHeading: "Populární témata",
    readFull: "Přečíst celý článek",
    readingTime: "Doba čtení: 6 min",
    readMore: "Číst více →",
    searchHeading: "Hledat v článcích",
    searchLabel: "Hledat v článcích",
    searchPlaceholder: "Zadejte hledané slovo…",
    tags: ["# nerez-a2-vs-a4", "# fotovoltaika-montaz", "# utahovaci-momenty", "# normy-din-iso"],
    title: "Blog",
    toolsLabel: "Nástroje blogu",
  },
  en: {
    badge: "GUIDES AND ADVICE",
    date: "12 February 2026",
    featuredAlt: "A2 and A4 stainless steel screws",
    featuredExcerpt:
      "We are often asked which stainless steel fasteners to choose. Which is better for an outdoor terrace: A2 or acid-resistant A4? We look at resistance to salt and at practical examples.",
    featuredTitle: "Stainless steel A2 vs A4: the complete guide to choosing the right one",
    latest: "Latest posts",
    popularHeading: "Popular topics",
    readFull: "Read the full article",
    readingTime: "Reading time: 6 min",
    readMore: "Read more →",
    searchHeading: "Search articles",
    searchLabel: "Search articles",
    searchPlaceholder: "Enter a search term…",
    tags: [
      "# stainless-a2-vs-a4",
      "# solar-mounting",
      "# tightening-torques",
      "# din-iso-standards",
    ],
    title: "Blog",
    toolsLabel: "Blog tools",
  },
  sk: {
    badge: "NÁVODY A RADY",
    date: "12. februára 2026",
    featuredAlt: "Nerezové skrutky triedy A2 a A4",
    featuredExcerpt:
      "Často sa stretávame s otázkou, aký nerezový spojovací materiál zvoliť. Je pre vonkajšiu terasu lepšia A2, alebo kyselinovzdorná A4? Pozrieme sa na odolnosť voči soliam a praktické príklady z praxe.",
    featuredTitle: "Nerezová oceľ A2 vs A4: kompletný sprievodca správnou voľbou",
    latest: "Najnovšie príspevky",
    popularHeading: "Populárne témy",
    readFull: "Prečítať celý článok",
    readingTime: "Čas čítania: 6 min",
    readMore: "Čítať viac →",
    searchHeading: "Hľadať v článkoch",
    searchLabel: "Hľadať v článkoch",
    searchPlaceholder: "Zadajte hľadané slovo…",
    tags: ["# nerez-a2-vs-a4", "# fotovoltaika-montaz", "# utahovacie-momenty", "# normy-din-iso"],
    title: "Blog",
    toolsLabel: "Nástroje blogu",
  },
};
