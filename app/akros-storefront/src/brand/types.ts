import type { ReactNode } from "react";

/** Storefront brands one build can serve (`STOREFRONT_BRAND`). */
export const BRAND_IDS = ["akros", "sroubshop"] as const;
export type BrandId = (typeof BRAND_IDS)[number];

/** Chrome languages of ŠroubShop, in which any other market locale uses English. AKROS writes only Czech. */
export type BrandLocale = "cs" | "sk" | "en";

/** Brand content in each brand language (`brandLocale(market.locale)` picks the entry). */
export type PerLocale<T> = Readonly<Record<BrandLocale, T>>;

/** A paragraph with emphasized parts (`{ strong }`), as the home page renders it. */
interface RichParagraph {
  content: readonly (string | { strong: string })[];
  id: string;
}

/** Brand copy that differs per market language. */
export interface BrandCopy {
  /** Company introduction below the featured products. */
  companyIntro: { label: string; paragraphs: readonly RichParagraph[] };
  /** Visually hidden main heading of the home page. */
  companyTitle: string;
  /** Footer copyright line. */
  copyright: string;
  /** Labels of the brand's own manufacturing page (header) and external site (catalog sidebar). */
  production?: { headerLabel: string; sidebarLabel: string };
}

export interface CarouselSlide {
  alt: string;
  href?: string;
  id: string;
  src: string;
}

/** A home banner as the brand defines it; `alt` is per language, `CarouselSlide` is the resolved one. */
interface BrandCarouselSlide extends Omit<CarouselSlide, "alt"> {
  alt: PerLocale<string>;
}

/** One pickup point the brand lets a shopper collect an order at. */
export interface PickupLocation {
  city: string;
  name: string;
  postalCode: string;
  street: string;
}

/** One storefront brand: everything the shop shows that is not OntOS data or generic shop copy. */
export interface Brand {
  carousel: readonly BrandCarouselSlide[];
  /**
   * Newsletter consent text this brand shows instead of the OntOS notice, which is AKROS-worded demo text.
   * Unset keeps the OntOS wording; the stored consent still names OntOS's notice version.
   */
  consentWording?: string;
  contact: {
    email: string;
    /** Address for custom manufacturing inquiries (FAQ). */
    inquiryEmail: string;
    phone?: { display: string; href: string };
  };
  copy: Readonly<Record<BrandLocale, BrandCopy>>;
  id: BrandId;
  /** Registered company name (legal pages, about page). */
  legalName: string;
  /** Raster logo; without one the header and footer show the store name as a text wordmark. */
  logo: { footer: string; header: string } | null;
  metadata: {
    defaultTitle: PerLocale<string>;
    description: PerLocale<string>;
    icon: string;
  };
  /** Store name used in titles and running text (`AKROS`, `ŠroubShop`). */
  name: string;
  pages: {
    /** `/novinky-a-akce` hero image. */
    newsHero: string;
  };
  /** Stores the brand offers personal pickup at; absent means the shop names no pickup point. */
  pickupLocations?: readonly PickupLocation[];
  /** The brand's manufacturing page (`/kategorie/akroscz-vyroba`) and external site; null hides both. */
  production: {
    externalUrl: string;
    /** Page title and body per language. */
    pages: PerLocale<{ page: ReactNode; title: string }>;
  } | null;
  registration?: { companyId: string; office: string; register: string; vatId: string };
}

/** Serializable brand chrome for client components (header, footer, sidebar, forms). */
export interface ClientBrand {
  contact: { email: string; phone?: { display: string; href: string } };
  copyright: string;
  id: BrandId;
  logo: Brand["logo"];
  name: string;
  pickupLocations: readonly PickupLocation[];
  production: {
    externalUrl: string;
    headerLabel: string;
    path: string;
    sidebarLabel: string;
  } | null;
  registration?: Brand["registration"] & { legalName: string };
}
