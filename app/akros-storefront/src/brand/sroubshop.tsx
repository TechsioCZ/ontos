// ŠroubShop (`STOREFRONT_BRAND=sroubshop`): the fictional screw seller Šroubárna Vysočina s.r.o. used for demos.
// No logo (text wordmark), demo-only contacts (no real company ID, phone or address), neutral images only.
import "server-only";
import { ContentGallery } from "@/components/content-gallery";
import StoreLink from "@/components/store-link";
import { blogArticles } from "@/content/editorial";
import type { Brand, GalleryImage } from "./types";

const FASTENER_WAREHOUSE = "/storefront/content/about-fastener-warehouse.png";
const STEEL_WAREHOUSE = "/storefront/content/about-steel-warehouse.png";
const RAILING = "/storefront/content/about-railing.png";

const NAME = "ŠroubShop";
const LEGAL_NAME = "Šroubárna Vysočina s.r.o.";
const EMAIL = "eshop@sroubarna.demo";

const warehouseGallery: readonly GalleryImage[] = [
  {
    alt: "Regály se spojovacím materiálem ve skladu",
    caption: "Sklad spojovacího materiálu",
    src: FASTENER_WAREHOUSE,
  },
  {
    alt: "Nerezové trubky a profily ve skladu",
    caption: "Nerezový materiál ve skladu",
    src: STEEL_WAREHOUSE,
  },
  {
    alt: "Instalované nerezové zábradlí",
    caption: "Nerez pro venkovní použití",
    src: RAILING,
  },
];

const warehouseGallerySk: readonly GalleryImage[] = [
  {
    alt: "Regály so spojovacím materiálom v sklade",
    caption: "Sklad spojovacieho materiálu",
    src: FASTENER_WAREHOUSE,
  },
  {
    alt: "Nerezové rúry a profily v sklade",
    caption: "Nerezový materiál na sklade",
    src: STEEL_WAREHOUSE,
  },
  {
    alt: "Nainštalované nerezové zábradlie",
    caption: "Nerez pre vonkajšie použitie",
    src: RAILING,
  },
];

const warehouseGalleryEn: readonly GalleryImage[] = [
  {
    alt: "Shelves of fasteners in the warehouse",
    caption: "Fastener warehouse",
    src: FASTENER_WAREHOUSE,
  },
  {
    alt: "Stainless tubes and profiles in the warehouse",
    caption: "Stainless steel in stock",
    src: STEEL_WAREHOUSE,
  },
  {
    alt: "Installed stainless steel railing",
    caption: "Stainless steel for outdoor use",
    src: RAILING,
  },
];

const aboutCs = (
  <>
    <header className="sf-content-page__heading">
      <h1>O nás</h1>
      <p>
        {NAME} je ukázkový e-shop se spojovacím a nerezovým materiálem. Slouží k předvedení
        platformy OntOS: sortiment, ceny i sklad jsou skutečná data z OntOS, firma a její kontakty
        jsou smyšlené.
      </p>
    </header>

    <section aria-labelledby="company-history-title" className="sf-content-panel">
      <h2 id="company-history-title">{LEGAL_NAME}</h2>
      <p>
        Šroubárna Vysočina s.r.o. je fiktivní firma vytvořená pro prezentace. Neexistuje, nemá
        sídlo, IČO ani telefon a nepřijímá skutečné objednávky.
      </p>
      <p>
        V ukázce prodává šrouby, matice, podložky, závitové tyče a další spojovací materiál z nerezi
        A2 a A4 i nerezový hutní materiál pro dílny, stavby a technické projekty.
      </p>
    </section>

    <section aria-labelledby="warehouse-title" className="sf-content-section">
      <h2 id="warehouse-title">Sklad a sortiment</h2>
      <p>Ilustrační fotografie skladu a výrobků.</p>
      <ContentGallery items={warehouseGallery} />
    </section>

    <section aria-labelledby="demo-contact-title" className="sf-content-panel">
      <h2 id="demo-contact-title">Kontakt (demo)</h2>
      <p>
        Dotazy z ukázkového e-shopu zpracovává tým {NAME} v OntOS. Napište nám přes{" "}
        <StoreLink href="/kontakty">kontaktní formulář</StoreLink> nebo na adresu {EMAIL} (pouze
        ukázková adresa).
      </p>
    </section>
  </>
);

const aboutSk = (
  <>
    <header className="sf-content-page__heading">
      <h1>O nás</h1>
      <p>
        {NAME} je ukážkový e-shop so spojovacím a nerezovým materiálom. Slúži na predvedenie
        platformy OntOS: sortiment, ceny aj sklad sú skutočné dáta z OntOS, firma a jej kontakty sú
        vymyslené.
      </p>
    </header>

    <section aria-labelledby="company-history-title" className="sf-content-panel">
      <h2 id="company-history-title">{LEGAL_NAME}</h2>
      <p>
        Šroubárna Vysočina s.r.o. je fiktívna firma vytvorená pre prezentácie. Neexistuje, nemá
        sídlo, IČO ani telefón a neprijíma skutočné objednávky.
      </p>
      <p>
        V ukážke predáva skrutky, matice, podložky, závitové tyče a ďalší spojovací materiál z
        nerezu A2 a A4 aj nerezový hutnícky materiál pre dielne, stavby a technické projekty.
      </p>
    </section>

    <section aria-labelledby="warehouse-title" className="sf-content-section">
      <h2 id="warehouse-title">Sklad a sortiment</h2>
      <p>Ilustračné fotografie skladu a výrobkov.</p>
      <ContentGallery items={warehouseGallerySk} />
    </section>

    <section aria-labelledby="demo-contact-title" className="sf-content-panel">
      <h2 id="demo-contact-title">Kontakt (demo)</h2>
      <p>
        Otázky z ukážkového e-shopu spracúva tím {NAME} v OntOS. Napíšte nám cez{" "}
        <StoreLink href="/kontakty">kontaktný formulár</StoreLink> alebo na adresu {EMAIL} (iba
        ukážková adresa).
      </p>
    </section>
  </>
);

const aboutEn = (
  <>
    <header className="sf-content-page__heading">
      <h1>About us</h1>
      <p>
        {NAME} is a demo online shop for fasteners and stainless steel. It demonstrates the OntOS
        platform: the range, prices and stock are real OntOS data, while the company and its
        contacts are fictional.
      </p>
    </header>

    <section aria-labelledby="company-history-title" className="sf-content-panel">
      <h2 id="company-history-title">{LEGAL_NAME}</h2>
      <p>
        Šroubárna Vysočina s.r.o. is a fictional company created for presentations. It does not
        exist, has no registered office, company ID or telephone number, and does not accept real
        orders.
      </p>
      <p>
        In this demo it sells screws, nuts, washers, threaded rods and other fasteners in A2 and A4
        stainless steel, as well as stainless steel products for workshops, construction and
        technical projects.
      </p>
    </section>

    <section aria-labelledby="warehouse-title" className="sf-content-section">
      <h2 id="warehouse-title">Warehouse and range</h2>
      <p>Illustrative photos of the warehouse and products.</p>
      <ContentGallery items={warehouseGalleryEn} />
    </section>

    <section aria-labelledby="demo-contact-title" className="sf-content-panel">
      <h2 id="demo-contact-title">Contact (demo)</h2>
      <p>
        Enquiries from this demo shop are handled by the {NAME} team in OntOS. Write to us through
        the <StoreLink href="/kontakty">contact form</StoreLink> or at {EMAIL} (a sample address
        only).
      </p>
    </section>
  </>
);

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
    about: { cs: aboutCs, en: aboutEn, sk: aboutSk },
    blog: {
      articles: blogArticles([
        RAILING,
        "/storefront/content/blog-torque.png",
        "/storefront/content/blog-news.png",
        "/storefront/content/blog-photovoltaics.png",
      ]),
      featuredImage: "/storefront/content/blog-featured.png",
    },
    branches: [
      {
        address: {
          cs: "Fiktivní firma bez skutečné adresy (DEMO)",
          en: "Fictional company without a real address (DEMO)",
          sk: "Fiktívna firma bez skutočnej adresy (DEMO)",
        },
        city: "Vysočina",
        details: {
          cs: "Kontakty jsou smyšlené a slouží pouze pro ukázku.",
          en: "The contact details are fictional and for demonstration only.",
          sk: "Kontakty sú vymyslené a slúžia iba na ukážku.",
        },
        email: EMAIL,
        id: "vysocina",
        title: {
          cs: `${LEGAL_NAME} – ukázková provozovna`,
          en: `${LEGAL_NAME} – demo branch`,
          sk: `${LEGAL_NAME} – ukážková prevádzka`,
        },
      },
    ],
    newsHero: "/storefront/content/news-hero.png",
  },
  production: null,
};
