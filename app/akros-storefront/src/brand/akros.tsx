// AKROS brand (default, `STOREFRONT_BRAND=akros` or unset): Kai Uwe's original content (Czech, unchanged), with
// Slovak and English versions of the editorial pages.
import "server-only";
import StoreLink from "@/components/store-link";
import { akrosCopy } from "./akros-copy";
import type { Brand } from "./types";

const productionCs = (
  <>
    <header className="sf-content-page__heading">
      <h1>AKROS CZ výroba</h1>
      <p>Zakázková výroba a zpracování materiálu pro průmysl, stavebnictví a technické projekty.</p>
    </header>
    <section aria-labelledby="manufacturing-services-title" className="sf-content-panel">
      <h2 id="manufacturing-services-title">Výrobní služby</h2>
      <p>
        AKROS CZ nabízí zakázkovou výrobu, laserové řezání, svařování a tváření plechů. Součástí
        nabídky jsou také galvanické povrchové úpravy pro vybrané materiály.
      </p>
      <ul className="sf-service-list">
        <li>Zakázková výroba</li>
        <li>Laserové řezání</li>
        <li>Svařování</li>
        <li>Tváření plechů</li>
        <li>Galvanické povrchové úpravy</li>
      </ul>
    </section>
    <section aria-labelledby="manufacturing-contact-title" className="sf-content-panel">
      <h2 id="manufacturing-contact-title">Řešení pro váš projekt</h2>
      <p>
        Pro informace o možnostech zpracování materiálu a zakázkové výrobě přejděte na{" "}
        <StoreLink href="/kontakty">kontakty AKROS</StoreLink>.
      </p>
      <p>
        Hledáte hotový materiál? Prohlédněte si{" "}
        <StoreLink href="/kategorie/nerezovy-spojovaci-material">
          nerezový spojovací materiál
        </StoreLink>{" "}
        nebo{" "}
        <StoreLink href="/kategorie/nerezovy-hutni-material">nerezový hutní materiál</StoreLink>.
      </p>
    </section>
  </>
);

const productionSk = (
  <>
    <header className="sf-content-page__heading">
      <h1>AKROS CZ výroba</h1>
      <p>
        Zákazková výroba a spracovanie materiálu pre priemysel, stavebníctvo a technické projekty.
      </p>
    </header>
    <section aria-labelledby="manufacturing-services-title" className="sf-content-panel">
      <h2 id="manufacturing-services-title">Výrobné služby</h2>
      <p>
        AKROS CZ ponúka zákazkovú výrobu, laserové rezanie, zváranie a tvárnenie plechov. Súčasťou
        ponuky sú aj galvanické povrchové úpravy pre vybrané materiály.
      </p>
      <ul className="sf-service-list">
        <li>Zákazková výroba</li>
        <li>Laserové rezanie</li>
        <li>Zváranie</li>
        <li>Tvárnenie plechov</li>
        <li>Galvanické povrchové úpravy</li>
      </ul>
    </section>
    <section aria-labelledby="manufacturing-contact-title" className="sf-content-panel">
      <h2 id="manufacturing-contact-title">Riešenia pre váš projekt</h2>
      <p>
        Informácie o možnostiach spracovania materiálu a zákazkovej výroby nájdete na stránke{" "}
        <StoreLink href="/kontakty">kontakty AKROS</StoreLink>.
      </p>
      <p>
        Hľadáte hotový materiál? Pozrite si{" "}
        <StoreLink href="/kategorie/nerezovy-spojovaci-material">
          nerezový spojovací materiál
        </StoreLink>{" "}
        alebo{" "}
        <StoreLink href="/kategorie/nerezovy-hutni-material">nerezový hutnícky materiál</StoreLink>.
      </p>
    </section>
  </>
);

const productionEn = (
  <>
    <header className="sf-content-page__heading">
      <h1>AKROS CZ manufacturing</h1>
      <p>
        Custom manufacturing and material processing for industry, construction and technical
        projects.
      </p>
    </header>
    <section aria-labelledby="manufacturing-services-title" className="sf-content-panel">
      <h2 id="manufacturing-services-title">Manufacturing services</h2>
      <p>
        AKROS CZ offers custom manufacturing, laser cutting, welding and sheet forming.
        Electroplated surface finishes for selected materials are also available.
      </p>
      <ul className="sf-service-list">
        <li>Custom manufacturing</li>
        <li>Laser cutting</li>
        <li>Welding</li>
        <li>Sheet forming</li>
        <li>Electroplating</li>
      </ul>
    </section>
    <section aria-labelledby="manufacturing-contact-title" className="sf-content-panel">
      <h2 id="manufacturing-contact-title">Solutions for your project</h2>
      <p>
        For details of our material processing and custom manufacturing, go to{" "}
        <StoreLink href="/kontakty">AKROS contacts</StoreLink>.
      </p>
      <p>
        Looking for ready-made material? Browse{" "}
        <StoreLink href="/kategorie/nerezovy-spojovaci-material">stainless fasteners</StoreLink> or{" "}
        <StoreLink href="/kategorie/nerezovy-hutni-material">stainless steel products</StoreLink>.
      </p>
    </section>
  </>
);

export const akros: Brand = {
  contact: {
    email: "akros@akros.cz",
    inquiryEmail: "poptavky@akros.cz",
    phone: { display: "737 591 849", href: "tel:+420737591849" },
  },
  copy: akrosCopy,
  id: "akros",
  legalName: "AKROS, s.r.o.",
  logo: { footer: "/akros/logo-akros.svg", header: "/akros/logo-akros.svg" },
  metadata: {
    defaultTitle: {
      cs: "AKROS | Nerezový a spojovací materiál",
      en: "AKROS | Stainless steel and fasteners",
      sk: "AKROS | Nerezový a spojovací materiál",
    },
    description: {
      cs: "E-shop AKROS s nerezovým, hutním a spojovacím materiálem v prezentačním prostředí OntOS.",
      en: "AKROS online shop for stainless steel, steel products and fasteners in the OntOS demo environment.",
      sk: "E-shop AKROS s nerezovým, hutníckym a spojovacím materiálom v ukážkovom prostredí OntOS.",
    },
    icon: "/akros/icon.svg",
  },
  name: "AKROS",
  production: {
    externalUrl: "https://www.akroscz.cz/",
    pages: {
      cs: { page: productionCs, title: "AKROS CZ výroba" },
      en: { page: productionEn, title: "AKROS CZ manufacturing" },
      sk: { page: productionSk, title: "AKROS CZ výroba" },
    },
  },
  // Original banners and destinations from https://www.akros.cz/.
  carousel: [
    {
      alt: {
        cs: "Nejširší sortiment v České republice. Nerezový spojovací a hutní materiál skladem v Praze, Ostravě i Chomutově.",
        en: "The widest range in the Czech Republic. Stainless fasteners and steel products in stock in Prague, Ostrava and Chomutov.",
        sk: "Najširší sortiment v Českej republike. Nerezový spojovací a hutnícky materiál skladom v Prahe, Ostrave aj Chomutove.",
      },
      id: "assortment",
      src: "/akros/home/carousel/67500399600e5.jpg",
    },
    {
      alt: {
        cs: "AKROS Partner. Výhody partnerského programu. Registrujte se do programu AKROS Partner.",
        en: "AKROS Partner. Benefits of the partner programme. Register for the AKROS Partner programme.",
        sk: "AKROS Partner. Výhody partnerského programu. Zaregistrujte sa do programu AKROS Partner.",
      },
      href: "/partnersky-program",
      id: "partner-program",
      src: "/akros/home/carousel/68d136545eac8.jpg",
    },
    {
      alt: {
        cs: "AKROS CZ. Od ledna třikrát výkonnější laser. Rychlejší, čistší a kvalitnější řez materiálů do 40 mm.",
        en: "AKROS CZ. Since January, a laser that is three times more powerful. Faster, cleaner and better cuts in materials up to 40 mm.",
        sk: "AKROS CZ. Od januára trikrát výkonnejší laser. Rýchlejší, čistejší a kvalitnejší rez materiálov do 40 mm.",
      },
      href: "https://www.akroscz.cz/",
      id: "laser",
      src: "/akros/home/carousel/692e9fb636f53.jpg",
    },
    {
      alt: {
        cs: "Nerezový sortiment v černé barvě. Novinka v nabídce: nerezová odolnost A4 v novém designu. Prohlédnout si.",
        en: "Stainless steel range in black. New in our range: A4 stainless corrosion resistance in a new design. Take a look.",
        sk: "Nerezový sortiment v čiernej farbe. Novinka v ponuke: nerezová odolnosť A4 v novom dizajne. Pozrite si.",
      },
      href: "https://www.akros.cz/nerez-cerny-design-product-37766",
      id: "black-stainless-steel",
      src: "/akros/home/carousel/69dde68adb8d0.jpg",
    },
    {
      alt: {
        cs: "Upevňovací systémy solárních panelů. Kompletní řešení pro všechny střechy, skladem na našich pobočkách.",
        en: "Solar panel mounting systems. Complete solutions for all roofs, in stock at our branches.",
        sk: "Upevňovacie systémy solárnych panelov. Kompletné riešenia pre všetky strechy, skladom na našich pobočkách.",
      },
      href: "https://www.akros.cz/solar-system",
      id: "solar-panels",
      src: "/akros/home/carousel/635c34c853149.jpg",
    },
    {
      alt: {
        cs: "Tři pobočky v České republice: Praha, Ostrava, Chomutov. Nerezavíme již 36 let, na trhu již od roku 1990.",
        en: "Three branches in the Czech Republic: Prague, Ostrava and Chomutov. Not rusting for 36 years, on the market since 1990.",
        sk: "Tri pobočky v Českej republike: Praha, Ostrava, Chomutov. Nehrdzavieme už 36 rokov, na trhu od roku 1990.",
      },
      href: "/kontakty",
      id: "branches",
      src: "/akros/home/carousel/6964ae6ccd0bf.jpg",
    },
  ],
  pages: {
    newsHero: "/storefront/content/news-hero.png",
  },
  pickupLocations: [
    {
      city: "Praha 8 – Ďáblice",
      name: "Prodejní sklad Praha – Ďáblice",
      postalCode: "182 00",
      street: "Chřibská 207/41",
    },
    {
      city: "Ostrava – Vítkovice",
      name: "Prodejní sklad Ostrava",
      postalCode: "703 00",
      street: "Mírová 385/57",
    },
    {
      city: "Údlice",
      name: "Prodejní sklad Chomutov – Údlice",
      postalCode: "431 41",
      street: "Droužkovická 399",
    },
  ],
};
