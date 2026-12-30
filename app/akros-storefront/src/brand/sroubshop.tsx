// ŠroubShop (`STOREFRONT_BRAND=sroubshop`): the fictional screw seller Šroubárna Vysočina s.r.o. used for demos.
// No logo (text wordmark), demo-only contacts (no real company ID, phone or address), neutral images only.
import "server-only";

import type { Brand } from "./types";

const NAME = "ŠroubShop";
const LEGAL_NAME = "Šroubárna Vysočina s.r.o.";
const EMAIL = "eshop@sroubarna.demo";

export const sroubshop: Brand = {
  carousel: [
    {
      alt: {
        cs: "Nerezový spojovací materiál: šrouby, matice a podložky skladem. Ukázkový e-shop fiktivní firmy Šroubárna Vysočina s.r.o.",
        en: "Stainless fasteners: bolts, nuts and washers in stock. Demo shop of the fictional company Šroubárna Vysočina s.r.o.",
        sk: "Nerezový spojovací materiál: skrutky, matice a podložky na sklade. Ukážkový e-shop fiktívnej firmy Šroubárna Vysočina s.r.o.",
      },
      href: "/kategorie/nerezovy-spojovaci-material",
      id: "assortment",
      src: "/sroubshop/home/assortment.svg",
    },
    {
      alt: {
        cs: "Partnerský program: výhody pro firemní zákazníky, individuální ceny a rychlejší nákup. Pouze ukázka.",
        en: "Partner programme: benefits for business customers, individual prices and faster ordering. Demo only.",
        sk: "Partnerský program: výhody pre firemných zákazníkov, individuálne ceny a rýchlejší nákup. Iba ukážka.",
      },
      href: "/partnersky-program",
      id: "partner-program",
      src: "/sroubshop/home/partner-program.svg",
    },
    {
      alt: {
        cs: "Doprava a platba přehledně na jednom místě. Ukázkové objednávky se nedoručují.",
        en: "Delivery and payment clearly in one place. Demo orders are not delivered.",
        sk: "Doprava a platba prehľadne na jednom mieste. Ukážkové objednávky sa nedoručujú.",
      },
      href: "/doprava-a-platba",
      id: "delivery",
      src: "/sroubshop/home/delivery.svg",
    },
  ],
  consentWording: `Souhlasím se zasíláním novinek a obchodních nabídek ${NAME} (${LEGAL_NAME}) na svůj kontaktní e-mail. Souhlas je dobrovolný, není podmínkou nákupu a mohu jej kdykoli odvolat v části Můj účet. Odvolání neovlivní zákonnost předchozího zpracování.`,
  contact: { email: EMAIL, inquiryEmail: "poptavky@sroubarna.demo" },
  copy: {
    cs: {
      companyIntro: {
        label: `O e-shopu ${NAME}`,
        paragraphs: [
          {
            content: [
              `Vítejte v ukázkovém e-shopu ${NAME}, který provozuje fiktivní firma ${LEGAL_NAME} V kategorii `,
              { strong: "nerezových spojovacích materiálů" },
              " najdete šrouby, matice, podložky, vruty, kolíky, nýty, řetězy i nářadí. V kategorii ",
              { strong: "nerezový hutní materiál" },
              " nabízíme plechy, trubky, tyče, kolena, příruby a armatury.",
            ],
            id: "welcome",
          },
          {
            content: [
              "Sortiment, ceny i dostupnost přebíráme ",
              { strong: "přímo z OntOS" },
              ". Doporučujeme sledovat také Výprodej a Zboží v akci.",
            ],
            id: "assortment",
          },
          {
            content: [
              "Jde o prezentační prostředí: objednávky se neplatí ani nedoručují a uvedené kontakty jsou ",
              { strong: "pouze ukázkové" },
              ".",
            ],
            id: "contact",
          },
        ],
      },
      companyTitle: `${NAME} – spojovací a nerezový materiál`,
      copyright: `© 2026 ${LEGAL_NAME} – fiktivní ukázková firma`,
    },
    en: {
      companyIntro: {
        label: `About ${NAME}`,
        paragraphs: [
          {
            content: [
              `Welcome to ${NAME}, a demo shop run by the fictional company ${LEGAL_NAME} Our `,
              { strong: "stainless fasteners" },
              " include bolts, nuts, washers, screws, pins, rivets, chains and tools, and our ",
              { strong: "stainless steel products" },
              " include sheets, tubes, bars, elbows, flanges and fittings.",
            ],
            id: "welcome",
          },
          {
            content: [
              "Products, prices and availability come ",
              { strong: "straight from OntOS" },
              ". Keep an eye on our clearance and special offers too.",
            ],
            id: "assortment",
          },
          {
            content: [
              "This is a demo environment: orders are neither paid nor delivered, and the contacts shown are ",
              { strong: "demo placeholders only" },
              ". Product descriptions are provided in Czech.",
            ],
            id: "contact",
          },
        ],
      },
      companyTitle: `${NAME} – fasteners and stainless steel`,
      copyright: `© 2026 ${LEGAL_NAME} – fictional demo company`,
    },
    sk: {
      companyIntro: {
        label: `O e-shope ${NAME}`,
        paragraphs: [
          {
            content: [
              `Vitajte v ukážkovom e-shope ${NAME}, ktorý prevádzkuje fiktívna firma ${LEGAL_NAME} V kategórii `,
              { strong: "nerezových spojovacích materiálov" },
              " nájdete skrutky, matice, podložky, vruty, kolíky, nity, reťaze aj náradie. V kategórii ",
              { strong: "nerezový hutnícky materiál" },
              " ponúkame plechy, rúry, tyče, kolená, príruby a armatúry.",
            ],
            id: "welcome",
          },
          {
            content: [
              "Sortiment, ceny aj dostupnosť preberáme ",
              { strong: "priamo z OntOS" },
              ". Odporúčame sledovať aj výpredaj a akciový tovar.",
            ],
            id: "assortment",
          },
          {
            content: [
              "Ide o ukážkové prostredie: objednávky sa neplatia ani nedoručujú a uvedené kontakty sú ",
              { strong: "iba ukážkové" },
              ".",
            ],
            id: "contact",
          },
        ],
      },
      companyTitle: `${NAME} – spojovací a nerezový materiál`,
      copyright: `© 2026 ${LEGAL_NAME} – fiktívna ukážková firma`,
    },
  },
  id: "sroubshop",
  legalName: LEGAL_NAME,
  logo: null,
  metadata: {
    defaultTitle: {
      cs: `${NAME} | Spojovací a nerezový materiál`,
      en: `${NAME} | Fasteners and stainless steel`,
      sk: `${NAME} | Spojovací a nerezový materiál`,
    },
    description: {
      cs: `Ukázkový e-shop ${NAME} fiktivní firmy ${LEGAL_NAME} se spojovacím a nerezovým materiálem v prezentačním prostředí OntOS.`,
      en: `${NAME}, the demo shop of the fictional company ${LEGAL_NAME}, selling fasteners and stainless steel in the OntOS demo environment.`,
      sk: `Ukážkový e-shop ${NAME} fiktívnej firmy ${LEGAL_NAME} so spojovacím a nerezovým materiálom v ukážkovom prostredí OntOS.`,
    },
    icon: "/sroubshop/icon.svg",
  },
  name: NAME,
  pages: {
    newsHero: "/storefront/content/news-hero.webp",
  },
  production: null,
};
