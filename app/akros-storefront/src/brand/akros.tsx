// AKROS brand (default, `STOREFRONT_BRAND=akros` or unset): based on Kai Uwe's Czech content.
import "server-only";
import StoreLink from "@/components/store-link";
import { akrosCopy } from "./akros-copy";
import { inCzech } from "./in-czech";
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

export const akros: Brand = {
  carousel: [
    {
      alt: inCzech(
        "Nejširší sortiment v České republice. Nerezový spojovací a hutní materiál skladem v Praze, Ostravě i Chomutově.",
      ),
      id: "assortment",
      src: "/akros/home/carousel/67500399600e5.jpg",
    },
    {
      alt: inCzech(
        "AKROS Partner. Výhody partnerského programu. Registrujte se do programu AKROS Partner.",
      ),
      href: "/partnersky-program",
      id: "partner-program",
      src: "/akros/home/carousel/68d136545eac8.jpg",
    },
    {
      alt: inCzech(
        "AKROS CZ. Od ledna třikrát výkonnější laser. Rychlejší, čistší a kvalitnější řez materiálů do 40 mm.",
      ),
      href: "https://www.akroscz.cz/",
      id: "laser",
      src: "/akros/home/carousel/692e9fb636f53.jpg",
    },
    {
      alt: inCzech(
        "Nerezový sortiment v černé barvě. Novinka v nabídce: nerezová odolnost A4 v novém designu. Prohlédnout si.",
      ),
      href: "/produkt/nerez-cerny-design-product-37766",
      id: "black-stainless-steel",
      src: "/akros/home/carousel/69dde68adb8d0.jpg",
    },
    {
      alt: inCzech(
        "Upevňovací systémy solárních panelů. Kompletní řešení pro všechny střechy, skladem na našich pobočkách.",
      ),
      href: "/kategorie/solar-system",
      id: "solar-panels",
      src: "/akros/home/carousel/635c34c853149.jpg",
    },
    {
      alt: inCzech(
        "Tři pobočky v České republice: Praha, Ostrava, Chomutov. Nerezavíme již 36 let, na trhu již od roku 1990.",
      ),
      href: "/kontakty",
      id: "branches",
      src: "/akros/home/carousel/6964ae6ccd0bf.jpg",
    },
  ],
  contact: {
    email: "akros@akros.cz",
    inquiryEmail: "poptavky@akros.cz",
    phone: { display: "737 591 849", href: "tel:+420737591849" },
  },
  copy: inCzech(akrosCopy),
  id: "akros",
  legalName: "AKROS, s.r.o.",
  logo: { footer: "/akros/logo-akros.svg", header: "/akros/logo-akros.svg" },
  metadata: {
    defaultTitle: inCzech("AKROS | Nerezový a spojovací materiál"),
    description: inCzech(
      "AKROS nabízí nerezový spojovací a hutní materiál. Vyberte si šrouby, matice, vruty, plechy, trubky a tyče pro svůj projekt.",
    ),
    icon: "/akros/icon.svg",
  },
  name: "AKROS",
  pages: {
    newsHero: "/storefront/content/news-hero.webp",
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
  production: {
    externalUrl: "https://www.akroscz.cz/",
    pages: inCzech({ page: productionCs, title: "AKROS CZ výroba" }),
  },
  // Czech Commercial Register, IČO 00536792, current extract 2026-12-31. The pickup address is separate.
  registration: {
    companyId: "00536792",
    office: "Chřibská 207/41, Ďáblice, 182 00 Praha 8",
    register: "Městský soud v Praze, sp. zn. C 168195",
    vatId: "CZ00536792",
  },
};
